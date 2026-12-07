/**
 * 双轨自更新与安全护栏：
 * - 核心引擎与可选产品配件分仓库独立检查、独立更新；
 * - 直接请求公开 GitHub Release 固定直链 /releases/latest/download/latest.json（或经已配 Hub 的 /updates/ 中转），免登录、无 API 限流；
 * - 强制校验 SHA-256；POSIX 下执行「写同目录临时文件 → --version 冒烟预检 → 旧版自动备份 → 原子 rename → 重启健康探测 → 失败自动回滚」；
 * - 从运行中的 daemon 触发自更新时，通过 detached 恢复子进程（__finish-update）完成停旧/启新/健康探测与失败回滚，避免自杀陷阱；
 * - 严格保护用户配置（profiles/*.cfg、data/config.json、data/state/、launcher.config.ini、core/terminal/）永不覆盖。
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { compareSemver, DEFAULT_UPDATE_REPO, isNewerVersion } from "@claudedock/shared";
import { unzipSync } from "fflate";
import { renameWithRetrySync } from "./atomic-write";
import { isHubConfigured, loadConfig, type DockConfig } from "./config";
import { autostartStatus } from "./daemon/autostart";
import { spawnDetachedCommand, stopDaemon } from "./daemon/daemon";
import { probeDaemon } from "./daemon/local-server";
import { log } from "./log";
import { APP_VERSION } from "./main-shared";
import { runHidden } from "./proc";
import { loadProduct, type LoadedProduct } from "./product";

export const DEFAULT_CORE_REPO = DEFAULT_UPDATE_REPO;
const CHECK_CACHE_TTL_MS = 60_000;
const SMOKE_TIMEOUT_MS = 5_000;
const DEFAULT_RESTART_PROBE_TIMEOUT_MS = 12_000;
const DEFAULT_RESTART_PROBE_INTERVAL_MS = 450;

export type UpdateProgressStage = "downloading" | "verifying" | "installing" | "restarting";

export interface ReleaseAssetInfo {
  name: string;
  file?: string;
  url: string;
  size?: number;
  sha256: string;
}

export type AssetEntry = ReleaseAssetInfo;

export interface ReleaseManifest {
  schema: 1;
  kind: "core" | "product";
  version: string;
  tag?: string;
  publishedAt?: string;
  releaseUrl?: string;
  notes?: string;
  coreRepo?: string;
  /** 标记本次发布为重要强制更新（方案 A：启动时免确认自动升级） */
  required?: boolean;
  /** 最低要求版本号：当前版本低于该值时自动触发强制升级 */
  minVersion?: string;
  assets: {
    core?: ReleaseAssetInfo;
    agentLinux?: ReleaseAssetInfo;
    hub?: ReleaseAssetInfo;
    web?: AssetEntry;
    config?: ReleaseAssetInfo;
    standard?: ReleaseAssetInfo;
    wt?: ReleaseAssetInfo;
  };
}

export interface TrackCheck {
  repo: string;
  current: string;
  latest?: string;
  hasUpdate: boolean;
  /** 是否触发免确认强制升级（manifest.required 或 current < manifest.minVersion） */
  required?: boolean;
  via?: "hub" | "mirror" | "github";
  notes?: string;
  releaseUrl?: string;
  publishedAt?: string;
  asset?: ReleaseAssetInfo;
  error?: string;
}

export interface UpdateCheckResult {
  core: TrackCheck;
  product?: TrackCheck;
  checkedAt: number;
}

export interface SmokeCheckResult {
  ok: boolean;
  output?: string;
  exitCode?: number | null;
  error?: string;
}

export interface FinishUpdateSpawnArgs {
  helperExecPath: string;
  target: string;
  backup: string;
  home: string;
  oldPid: number;
  serviceManaged: boolean;
  platform?: NodeJS.Platform;
  coreDir?: string;
  backupDir?: string;
  files?: string[];
}

export interface ApplyCoreUpdateResult {
  updatedFiles: string[];
  backupDir: string;
  backupPath?: string;
  handoffSpawned?: boolean;
}

export class UpdateApplyError extends Error {
  readonly rolledBack: boolean;
  constructor(message: string, opts?: { rolledBack?: boolean; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "UpdateApplyError";
    this.rolledBack = opts?.rolledBack === true;
  }
}

export interface UpdateDeps {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  mirror?: string;
  proxy?: string;
  platform?: NodeJS.Platform;
  /** 跳过 60s 内存缓存强制重新请求 */
  force?: boolean;
  /** 测试用时钟注入 */
  now?: () => number;
  /** 覆盖待替换的目标二进制路径（测试或特殊部署用） */
  targetBinaryPath?: string;
  /** 测试用：覆盖 process.execPath 以验证单文件二进制路径推导 */
  execPath?: string;
  /** 测试用：注入 rename 实现以模拟中途替换失败 */
  renameSyncFn?: (src: string, dest: string) => void;
  /** 指示当前正在运行中的 daemon 进程内部执行（启用 detached __finish-update 交接） */
  inDaemon?: boolean;
  /** inDaemon 模式下推送 restarting 后等待 E2EE 帧刷出的延迟（默认 150ms） */
  handoffFlushMs?: number;
  /** 冒烟预检注入（默认执行 <tmpPath> --version，5s 超时） */
  smokeTestFn?: (binPath: string, timeoutMs: number) => Promise<SmokeCheckResult> | SmokeCheckResult;
  /** 测试用：替换 probeDaemon */
  probeDaemonFn?: (home: string, timeoutMs?: number) => Promise<boolean>;
  /** 测试用：替换 autostartStatus().enabled */
  isAutostartEnabledFn?: () => boolean;
  /** 测试用：替换 detached __finish-update 子进程启动 */
  spawnFinishUpdateFn?: (args: FinishUpdateSpawnArgs) => void;
  /** 重启后等待健康探测的总超时（默认 12000ms）与轮询间隔（默认 450ms） */
  restartProbeTimeoutMs?: number;
  restartProbeIntervalMs?: number;
  stopDaemonFn?: (home: string) => Promise<unknown>;
  startDaemonFn?: (home: string) => Promise<unknown>;
  onProgress?: (stage: UpdateProgressStage, msg: string) => void;
}

/** 判定当前进程是否为编译后的独立单文件二进制（开发源码运行态返回 false） */
export function canSelfUpdateBinary(execPath: string = process.execPath): boolean {
  const base = (execPath.split(/[\\/]/).pop() ?? "").trim().toLowerCase();
  if (!base) return false;
  return base !== "bun" && base !== "bun.exe" && base !== "bunx" && base !== "bunx.exe" && base !== "node" && base !== "node.exe";
}

/** 规范化版本号并比较：委托标准 SemVer 实现（支持 prerelease 与多段数字） */
export function compareVersions(a: string, b: string): number {
  return compareSemver(a, b);
}

export function applyMirror(url: string, mirror?: string): string {
  const m = (mirror ?? "").trim();
  if (!m) return url;
  const prefix = m.endsWith("/") ? m : `${m}/`;
  return `${prefix}${url}`;
}

function cleanRepoSlug(repo: string): string {
  return repo.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/^\/+|\/+$/g, "");
}

export function latestManifestUrl(repo: string, mirror?: string): string {
  const clean = cleanRepoSlug(repo);
  return applyMirror(`https://github.com/${clean}/releases/latest/download/latest.json`, mirror);
}

function defaultReleaseUrl(repo: string, version: string, tag?: string): string {
  const clean = cleanRepoSlug(repo);
  const resolvedTag = tag?.trim() || (version.startsWith("v") ? version : `v${version}`);
  return `https://github.com/${clean}/releases/tag/${resolvedTag}`;
}

/** 从已配置的 hubUrl（wss://host/agent）推导出 Hub 的 HTTPS 基址与设备令牌；未配置返回 null */
export function hubRelayFromConfig(cfg: Pick<DockConfig, "hubUrl" | "deviceToken">): { baseUrl: string; token: string } | null {
  if (!isHubConfigured(cfg) || !cfg.deviceToken?.trim()) return null;
  try {
    const u = new URL(cfg.hubUrl.trim());
    const proto = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
    if (proto !== "https:" && proto !== "http:") return null;
    return { baseUrl: `${proto}//${u.host}`, token: cfg.deviceToken.trim() };
  } catch {
    return null;
  }
}

export function hubManifestUrl(hubBaseUrl: string, repo: string): string {
  const clean = cleanRepoSlug(repo);
  return `${hubBaseUrl.replace(/\/+$/, "")}/updates/${clean}/latest.json`;
}

/** 将 GitHub Release 下载直链转为 Hub /updates/ 中转地址；非标准 GitHub 下载链返回 null */
export function hubAssetUrlFromGitHub(hubBaseUrl: string, assetUrl: string): string | null {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/?#]+)$/i.exec(assetUrl.trim());
  if (!m) return null;
  return `${hubBaseUrl.replace(/\/+$/, "")}/updates/${m[1]}/download/${m[2]}/${m[3]}`;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 受保护的用户文件与目录：产品配置更新时绝对不覆盖 */
export function isProtectedUserPath(relRaw: string): boolean {
  const rel = relRaw.replace(/\\/g, "/").replace(/^\/+/, "");
  const low = rel.toLowerCase();
  if (!low || low.includes("..") || /^[a-z]:/i.test(low)) return true;
  if (low === "launcher.config.ini") return true;
  if (low === "data/config.json") return true;
  if (low.startsWith("data/state/") || low === "data/state") return true;
  if (low.startsWith("core/") || low === "core") return true;
  if (low.startsWith("temp/") || low === "temp") return true;
  if (low.startsWith("history/") || low === "history") return true;
  if (low.startsWith("release/") || low === "release") return true;
  if (low.startsWith("profiles/") && low.endsWith(".cfg")) return true;
  return false;
}

/** 解析 Windows 注册表 Internet Settings 的 ProxyServer 字符串，返回可供 fetch 使用的代理 URL */
export function parseWindowsProxyServer(raw: string): string | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  let picked = s;
  if (s.includes("=")) {
    const map = new Map<string, string>();
    for (const part of s.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) map.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim());
    }
    picked = map.get("https") || map.get("http") || map.get("socks") || "";
    if (!picked) return undefined;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(picked)) return picked;
  return `http://${picked}`;
}

/** 解析更新请求应使用的代理：优先环境变量，其次 Windows 系统代理（WinINET 注册表） */
export function resolveUpdateProxy(): { url?: string; fromWinReg: boolean } {
  const envProxy = (
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy || ""
  ).trim();
  if (envProxy) return { url: envProxy, fromWinReg: false };
  if (process.platform !== "win32") return { fromWinReg: false };
  try {
    const r = runHidden(["reg", "query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"]);
    if (r.exitCode !== 0) return { fromWinReg: false };
    const out = r.stdout;
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
    if (!enabled || Number.parseInt(enabled[1]!, 16) === 0) return { fromWinReg: false };
    const server = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(out);
    const parsed = server ? parseWindowsProxyServer(server[1]!) : undefined;
    return parsed ? { url: parsed, fromWinReg: true } : { fromWinReg: false };
  } catch {
    return { fromWinReg: false };
  }
}

async function fetchWithProxyAndTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  headers: Record<string, string>,
  proxyOpt?: { url?: string; fromWinReg: boolean },
): Promise<Response> {
  const attempt = async (proxyUrl?: string): Promise<Response> => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const init: Record<string, unknown> = { redirect: "follow", headers, signal: ctl.signal };
      if (proxyUrl) init.proxy = proxyUrl;
      const r = await fetchFn(url, init as RequestInit);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r;
    } catch (e) {
      if (ctl.signal.aborted) {
        throw new Error("请求超时（请检查网络/代理，或按 h 设置国内更新镜像）");
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };
  if (proxyOpt?.url) {
    try {
      return await attempt(proxyOpt.url);
    } catch (e) {
      // 若注册表残留已关闭的本地代理（秒拒连接），自动回退直连再试一次
      if (proxyOpt.fromWinReg && !String((e as Error).message ?? e).includes("请求超时")) {
        return await attempt(undefined);
      }
      throw e;
    }
  }
  return await attempt(undefined);
}

async function fetchJsonWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  proxyOpt?: { url?: string; fromWinReg: boolean },
  extraHeaders?: Record<string, string>,
): Promise<unknown> {
  const r = await fetchWithProxyAndTimeout(
    url,
    fetchFn,
    timeoutMs,
    { "user-agent": `claudedock/${APP_VERSION}`, accept: "application/json", ...(extraHeaders ?? {}) },
    proxyOpt,
  );
  return await r.json();
}

async function fetchBytesWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  proxyOpt?: { url?: string; fromWinReg: boolean },
  extraHeaders?: Record<string, string>,
): Promise<Uint8Array> {
  const r = await fetchWithProxyAndTimeout(
    url,
    fetchFn,
    timeoutMs,
    { "user-agent": `claudedock/${APP_VERSION}`, ...(extraHeaders ?? {}) },
    proxyOpt,
  );
  return new Uint8Array(await r.arrayBuffer());
}

function parseManifest(raw: unknown): ReleaseManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("manifest 不是有效对象");
  const o = raw as Record<string, unknown>;
  if (o.schema !== 1 || (o.kind !== "core" && o.kind !== "product") || typeof o.version !== "string" || !o.version.trim()) {
    throw new Error("manifest 字段不合法");
  }
  const assets = (o.assets && typeof o.assets === "object" ? o.assets : {}) as ReleaseManifest["assets"];
  return {
    schema: 1,
    kind: o.kind,
    version: o.version.trim(),
    ...(typeof o.tag === "string" ? { tag: o.tag } : {}),
    ...(typeof o.publishedAt === "string" ? { publishedAt: o.publishedAt } : {}),
    ...(typeof o.releaseUrl === "string" && o.releaseUrl.trim() ? { releaseUrl: o.releaseUrl.trim() } : {}),
    ...(typeof o.notes === "string" ? { notes: o.notes } : {}),
    ...(typeof o.coreRepo === "string" ? { coreRepo: o.coreRepo } : {}),
    ...(o.required === true ? { required: true } : {}),
    ...(typeof o.minVersion === "string" && o.minVersion.trim() ? { minVersion: o.minVersion.trim() } : {}),
    assets,
  };
}

export function resolveUpdateRepos(home: string): {
  lp: LoadedProduct | null;
  coreRepo: string;
  productRepo: string;
  productVersion: string;
  mirror: string;
  hubRelay: { baseUrl: string; token: string } | null;
} {
  let lp: LoadedProduct | null = null;
  try { lp = loadProduct(home); } catch { lp = null; }
  let cfgMirror = "";
  let hubRelay: { baseUrl: string; token: string } | null = null;
  try {
    const cfg = loadConfig(home);
    cfgMirror = cfg.updateMirror ?? "";
    hubRelay = hubRelayFromConfig(cfg);
  } catch { /* ignore */ }
  const u = lp?.product.update;
  return {
    lp,
    coreRepo: u?.coreRepo?.trim() || DEFAULT_CORE_REPO,
    productRepo: u?.productRepo?.trim() || "",
    productVersion: lp?.product.version?.trim() || APP_VERSION,
    mirror: cfgMirror.trim() || u?.mirror?.trim() || "",
    hubRelay,
  };
}

/** 解析当前核心更新仓库名（默认 ZgDaniel/cc-web-dock） */
export function resolveCoreUpdateRepo(home: string): string {
  return resolveUpdateRepos(home).coreRepo;
}

const checkCache = new Map<string, { result: UpdateCheckResult; expiresAt: number }>();
const inFlightChecks = new Map<string, Promise<UpdateCheckResult>>();
const fetchFnIds = new WeakMap<object, number>();
let nextFetchFnId = 1;

function getFetchFnId(fn: typeof fetch): number {
  const existing = fetchFnIds.get(fn);
  if (existing !== undefined) return existing;
  const id = nextFetchFnId++;
  fetchFnIds.set(fn, id);
  return id;
}

/** 清除 checkForUpdates 的内存缓存（测试或配置变更后使用） */
export function clearUpdateCheckCache(): void {
  checkCache.clear();
  inFlightChecks.clear();
}

/** 并发检查核心与（若在产品模式）产品配置的最新版本（带 60s 内存缓存与 in-flight 并发合并，force=true 跳过缓存） */
export async function checkForUpdates(home: string, deps: UpdateDeps = {}): Promise<UpdateCheckResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const now = deps.now ?? (() => Date.now());
  const info = resolveUpdateRepos(home);
  const mirror = deps.mirror !== undefined ? deps.mirror : info.mirror;
  const platform = deps.platform ?? process.platform;
  const cacheKey = `${getFetchFnId(fetchFn)}|${resolve(home)}|${platform}|${info.coreRepo}|${info.productRepo}|${mirror}|${info.hubRelay?.baseUrl ?? ""}`;

  if (!deps.force) {
    const cached = checkCache.get(cacheKey);
    if (cached && cached.expiresAt > now()) {
      return cached.result;
    }
    const pending = inFlightChecks.get(cacheKey);
    if (pending) return pending;
  }

  const proxyOpt = deps.fetchFn
    ? (deps.proxy ? { url: deps.proxy, fromWinReg: false } : undefined)
    : (deps.proxy ? { url: deps.proxy, fromWinReg: false } : resolveUpdateProxy());

  const checkOne = async (
    repo: string,
    current: string,
    pickAsset: (m: ReleaseManifest) => ReleaseAssetInfo | undefined,
  ): Promise<TrackCheck> => {
    try {
      let raw: unknown;
      let via: "hub" | "mirror" | "github" = mirror ? "mirror" : "github";
      if (!mirror && info.hubRelay) {
        try {
          raw = await fetchJsonWithTimeout(
            hubManifestUrl(info.hubRelay.baseUrl, repo),
            fetchFn,
            timeoutMs,
            undefined,
            { authorization: `Bearer ${info.hubRelay.token}` },
          );
          via = "hub";
        } catch {
          // 旧版 Hub 未开启 /updates/ 或仓库不在白名单时，自动回退直连 GitHub
          raw = await fetchJsonWithTimeout(latestManifestUrl(repo, ""), fetchFn, timeoutMs, proxyOpt);
          via = "github";
        }
      } else {
        raw = await fetchJsonWithTimeout(latestManifestUrl(repo, mirror), fetchFn, timeoutMs, proxyOpt);
      }
      const m = parseManifest(raw);
      const asset = pickAsset(m);
      const hasUpdate = isNewerVersion(m.version, current) && Boolean(asset?.url && asset?.sha256);
      const required = hasUpdate && (m.required === true || (Boolean(m.minVersion) && isNewerVersion(m.minVersion!, current)));
      const releaseUrl = m.releaseUrl || defaultReleaseUrl(repo, m.version, m.tag);
      return {
        repo,
        current,
        latest: m.version,
        hasUpdate,
        ...(required ? { required: true } : {}),
        via,
        releaseUrl,
        ...(m.publishedAt ? { publishedAt: m.publishedAt } : {}),
        ...(m.notes ? { notes: m.notes } : {}),
        ...(asset ? { asset } : {}),
      };
    } catch (e) {
      return { repo, current, hasUpdate: false, error: String((e as Error).message ?? e).slice(0, 120) };
    }
  };

  const task = (async (): Promise<UpdateCheckResult> => {
    const corePromise = checkOne(
      info.coreRepo,
      APP_VERSION,
      (m) => (platform === "linux" ? (m.assets.agentLinux ?? m.assets.core) : (m.assets.core ?? m.assets.standard)),
    );
    const productPromise = info.productRepo
      ? checkOne(info.productRepo, info.productVersion, (m) => m.assets.config)
      : Promise.resolve(undefined);

    const [core, product] = await Promise.all([corePromise, productPromise]);
    const checkedAt = now();
    const result: UpdateCheckResult = { core, ...(product ? { product } : {}), checkedAt };
    if (!core.error) {
      if (checkCache.size >= 32) checkCache.clear();
      checkCache.set(cacheKey, { result, expiresAt: checkedAt + CHECK_CACHE_TTL_MS });
    }
    return result;
  })();

  inFlightChecks.set(cacheKey, task);
  try {
    return await task;
  } finally {
    if (inFlightChecks.get(cacheKey) === task) {
      inFlightChecks.delete(cacheKey);
    }
  }
}

function buildCoreVersionFile(productId: string, version: string, files: Array<{ name: string; sha256: string }>): string {
  return [`product ${productId}`, `core ${version}`, `built ${new Date().toISOString()}`, "", ...files.map((f) => `${f.sha256}  ${f.name}`), ""].join("\r\n");
}

/** 清理超过 24 小时且不再被占用的旧内核热替换备份（Windows 备份目录） */
export function cleanupOldCoreBackups(baseDir: string): void {
  if (!existsSync(baseDir)) return;
  const cutoff = Date.now() - 24 * 3600 * 1000;
  let entries: string[] = [];
  try { entries = readdirSync(baseDir); } catch { return; }
  for (const name of entries) {
    if (!name.startsWith("old-core-")) continue;
    const full = join(baseDir, name);
    try {
      if (statSync(full).mtimeMs < cutoff) rmSync(full, { recursive: true, force: true });
    } catch { /* 仍被旧会话窗口占用时静默跳过 */ }
  }
}

/** 清理同目录下超过 24 小时的旧 POSIX `.bak-*` 备份文件，同时始终保留最新一份备份 */
export function cleanupOldPosixBackups(dir: string, exeName: string, nowMs = Date.now()): void {
  if (!existsSync(dir)) return;
  const prefix = `.${exeName}.bak-`;
  let entries: string[] = [];
  try { entries = readdirSync(dir); } catch { return; }
  const backups: Array<{ full: string; mtimeMs: number }> = [];
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isFile()) backups.push({ full, mtimeMs: st.mtimeMs });
    } catch { /* ignore */ }
  }
  if (backups.length <= 1) return;
  backups.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cutoff = nowMs - 24 * 3600 * 1000;
  for (const item of backups.slice(1)) {
    if (item.mtimeMs < cutoff) {
      try { rmSync(item.full, { force: true }); } catch { /* ignore */ }
    }
  }
}

/** 默认 POSIX 新二进制冒烟预检：经 runHidden 执行 `<binPath> --version`（5s 超时），验证退出码为 0 且输出非空 */
export function defaultSmokeTest(binPath: string, timeoutMs = SMOKE_TIMEOUT_MS): SmokeCheckResult {
  try {
    const r = runHidden([binPath, "--version"], timeoutMs);
    const out = r.stdout.trim();
    if (r.exitCode === 0 && out.length > 0) {
      return { ok: true, output: out, exitCode: 0 };
    }
    return {
      ok: false,
      output: out,
      exitCode: r.exitCode,
      error: r.exitCode === 0 ? "输出为空" : `exitCode=${String(r.exitCode)}`,
    };
  } catch (e) {
    return { ok: false, error: String((e as Error).message ?? e).slice(0, 160) };
  }
}

function sameWindowsVolume(a: string, b: string): boolean {
  const ma = /^([a-z]:)[\\/]/i.exec(resolve(a));
  const mb = /^([a-z]:)[\\/]/i.exec(resolve(b));
  if (!ma || !mb) return true;
  return ma[1]!.toLowerCase() === mb[1]!.toLowerCase();
}

/** 清理超过 1 小时的残留 Windows 更新暂存目录（.update-stage-*） */
export function cleanupStaleStageDirs(coreDir: string, nowMs = Date.now()): void {
  if (!existsSync(coreDir)) return;
  const cutoff = nowMs - 3600 * 1000;
  let entries: string[] = [];
  try { entries = readdirSync(coreDir); } catch { return; }
  for (const name of entries) {
    if (!name.startsWith(".update-stage-")) continue;
    const full = join(coreDir, name);
    try {
      if (statSync(full).mtimeMs < cutoff) rmSync(full, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

/**
 * Windows 多文件全量回滚：
 * 先将 coreDir 中已落盘/运行中的新版文件同卷移出到 backupDir/failed-<ts>/（兼容运行中 exe/dll），
 * 再将 backupDir 中的旧版文件全部还原回 coreDir，最后尽力清理 failed-<ts>/。
 */
export function rollbackWindowsFiles(
  coreDir: string,
  backupDir: string,
  files: string[],
  ts: string = Date.now().toString(36),
  renameFn: (src: string, dest: string) => unknown = (s, d) => renameWithRetrySync(s, d),
): boolean {
  if (!existsSync(backupDir)) return false;
  const targetNames = files.length > 0
    ? [...new Set(files)]
    : (() => {
        try {
          return readdirSync(backupDir).filter((n) => !n.startsWith("failed-"));
        } catch {
          return [];
        }
      })();
  if (targetNames.length === 0) return false;
  const failedDir = join(backupDir, `failed-${ts}`);
  let failedDirReady = false;
  let restoredAny = false;
  let allOk = true;

  for (const name of targetNames) {
    if (!name || name.includes("/") || name.includes("\\") || name === "." || name === "..") continue;
    const dest = join(coreDir, name);
    const bak = join(backupDir, name);
    try {
      if (existsSync(dest)) {
        if (!failedDirReady) {
          mkdirSync(failedDir, { recursive: true });
          failedDirReady = true;
        }
        renameFn(dest, join(failedDir, name));
      }
      if (existsSync(bak)) {
        renameFn(bak, dest);
        restoredAny = true;
      }
    } catch (e) {
      allOk = false;
      log("error", "updater", "windows rollback file failed", {
        file: name,
        error: String((e as Error).message ?? e).slice(0, 160),
      });
    }
  }
  if (failedDirReady) {
    try { rmSync(failedDir, { recursive: true, force: true }); } catch { /* 仍被进程句柄占用时由 24h 清理回收 */ }
  }
  return allOk && restoredAny;
}

function spawnDaemonAtPath(binaryPath: string, home: string): void {
  spawnDetachedCommand(binaryPath, ["daemon"], home);
}

function defaultSpawnFinishUpdate(args: FinishUpdateSpawnArgs): void {
  const cliArgs = [
    "__finish-update",
    "--target", args.target,
    "--home", args.home,
    "--old-pid", String(args.oldPid),
    ...(args.backup ? ["--backup", args.backup] : []),
    ...(args.platform ? ["--platform", args.platform] : []),
    ...(args.coreDir ? ["--core-dir", args.coreDir] : []),
    ...(args.backupDir ? ["--backup-dir", args.backupDir] : []),
    ...(args.files && args.files.length > 0 ? ["--files", args.files.join(",")] : []),
    ...(args.serviceManaged ? ["--service-managed"] : []),
  ];
  spawnDetachedCommand(args.helperExecPath, cliArgs, args.home);
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as { code?: string }).code;
    return code === "EPERM";
  }
}

async function pollDaemonHealthy(
  home: string,
  probeFn: (home: string, timeoutMs?: number) => Promise<boolean>,
  timeoutMs: number,
  intervalMs: number,
  sleepFn: (ms: number) => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    if (await probeFn(home, 800)) return true;
    if (Date.now() >= deadline) return false;
    await sleepFn(intervalMs);
  }
}

export interface FinishUpdateOptions {
  target: string;
  backup?: string;
  home: string;
  oldPid?: number;
  serviceManaged?: boolean;
  platform?: NodeJS.Platform;
  coreDir?: string;
  backupDir?: string;
  files?: string[];
  probeTimeoutMs?: number;
  probeIntervalMs?: number;
  stopDaemonFn?: (home: string) => Promise<unknown>;
  probeDaemonFn?: (home: string, timeoutMs?: number) => Promise<boolean>;
  startDaemonFn?: (home: string) => Promise<unknown>;
  isPidAliveFn?: (pid: number) => boolean;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface FinishUpdateResult {
  ok: boolean;
  rolledBack: boolean;
}

/**
 * 独立恢复子命令（`claudedock __finish-update`）核心逻辑：
 * 在 daemon 触发自更新完成二进制原子替换后以 detached 子进程运行，避免 daemon 停机自杀导致无法探测与回滚。
 * 流程：请求旧 daemon 退出 → 等待旧进程退场 → 等待 systemd 或本地拉起新版并执行健康探测（~12s）→
 * 若探测失败则自动原子 rename 将 backup 还原至 target 并重新拉起旧版守护进程。
 */
export async function runFinishUpdate(opts: FinishUpdateOptions): Promise<FinishUpdateResult> {
  const stopFn = opts.stopDaemonFn ?? stopDaemon;
  const probeFn = opts.probeDaemonFn ?? probeDaemon;
  const startFn = opts.startDaemonFn ?? (async (h: string) => {
    spawnDaemonAtPath(opts.target, h);
  });
  const isPidAlive = opts.isPidAliveFn ?? defaultIsPidAlive;
  const sleepFn = opts.sleepFn ?? ((ms: number) => Bun.sleep(ms));
  const probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_RESTART_PROBE_TIMEOUT_MS;
  const probeIntervalMs = opts.probeIntervalMs ?? DEFAULT_RESTART_PROBE_INTERVAL_MS;

  // 1. 请求旧 daemon 退出
  try {
    await stopFn(opts.home);
  } catch { /* ignore */ }

  // 2. 确保旧 PID 已真正退场，避免将尚未退出的旧进程误判为新版本健康
  if (opts.oldPid && opts.oldPid > 1 && opts.oldPid !== process.pid) {
    const waitDeadline = Date.now() + 4000;
    while (isPidAlive(opts.oldPid) && Date.now() < waitDeadline) {
      await sleepFn(150);
    }
    if (isPidAlive(opts.oldPid)) {
      try { process.kill(opts.oldPid, "SIGTERM"); } catch { /* ignore */ }
      const termDeadline = Date.now() + 2000;
      while (isPidAlive(opts.oldPid) && Date.now() < termDeadline) {
        await sleepFn(150);
      }
    }
  }

  // 3. 等待 systemd 拉起新版，或手动拉起新版并做健康探测（Windows 自启为登录快捷方式，不具备守护拉起能力，直接启动新版）
  const isWin = opts.platform === "win32";
  const effectiveServiceManaged = !isWin && Boolean(opts.serviceManaged);
  let healthy = false;
  if (effectiveServiceManaged) {
    const systemdWait = Math.min(6000, Math.max(probeIntervalMs * 2, Math.floor(probeTimeoutMs / 2)));
    healthy = await pollDaemonHealthy(opts.home, probeFn, systemdWait, probeIntervalMs, sleepFn);
    if (!healthy) {
      try { await startFn(opts.home); } catch { /* ignore */ }
      const remain = Math.max(probeIntervalMs, probeTimeoutMs - systemdWait);
      healthy = await pollDaemonHealthy(opts.home, probeFn, remain, probeIntervalMs, sleepFn);
    }
  } else {
    try { await startFn(opts.home); } catch { /* ignore */ }
    healthy = await pollDaemonHealthy(opts.home, probeFn, probeTimeoutMs, probeIntervalMs, sleepFn);
  }

  if (healthy) {
    log("info", "updater", "finish-update healthy", { target: opts.target });
    return { ok: true, rolledBack: false };
  }

  // 4. 新版健康探测失败：自动回滚并重启旧版守护进程
  log("warn", "updater", "new daemon unhealthy, rolling back", {
    target: opts.target,
    backup: opts.backup ?? "",
    backupDir: opts.backupDir ?? "",
  });
  if ((isWin || opts.backupDir) && opts.backupDir && existsSync(opts.backupDir)) {
    const rollCoreDir = opts.coreDir || dirname(opts.target);
    const rolled = rollbackWindowsFiles(rollCoreDir, opts.backupDir, opts.files ?? []);
    if (!rolled) {
      return { ok: false, rolledBack: false };
    }
    try { await startFn(opts.home); } catch { /* ignore */ }
    return { ok: false, rolledBack: true };
  }
  if (opts.backup && existsSync(opts.backup)) {
    try {
      renameSync(opts.backup, opts.target);
      try { chmodSync(opts.target, 0o755); } catch { /* ignore */ }
    } catch (e) {
      log("error", "updater", "rollback rename failed", { error: String((e as Error).message ?? e).slice(0, 160) });
      return { ok: false, rolledBack: false };
    }
    if (effectiveServiceManaged) {
      const recovered = await pollDaemonHealthy(opts.home, probeFn, Math.min(6000, probeTimeoutMs), probeIntervalMs, sleepFn);
      if (!recovered) {
        try { await startFn(opts.home); } catch { /* ignore */ }
      }
    } else {
      try { await startFn(opts.home); } catch { /* ignore */ }
    }
    return { ok: false, rolledBack: true };
  }

  return { ok: false, rolledBack: false };
}

async function downloadAssetBytes(
  assetUrl: string,
  info: { mirror: string; hubRelay: { baseUrl: string; token: string } | null },
  mirror: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  proxyOpt?: { url?: string; fromWinReg: boolean },
): Promise<Uint8Array> {
  if (!mirror && info.hubRelay) {
    const relayUrl = hubAssetUrlFromGitHub(info.hubRelay.baseUrl, assetUrl);
    if (relayUrl) {
      try {
        return await fetchBytesWithTimeout(relayUrl, fetchFn, timeoutMs, undefined, {
          authorization: `Bearer ${info.hubRelay.token}`,
        });
      } catch {
        // 中转不可用时静默回退直连 GitHub
      }
    }
  }
  return await fetchBytesWithTimeout(applyMirror(assetUrl, mirror), fetchFn, timeoutMs, proxyOpt);
}

/** 下载并热替换核心引擎（claudedock / claudedock.exe + ConPTY），不触碰任何用户配置 */
export async function applyCoreUpdate(
  home: string,
  targetVersion: string,
  asset: ReleaseAssetInfo,
  deps: UpdateDeps = {},
): Promise<ApplyCoreUpdateResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const info = resolveUpdateRepos(home);
  const mirror = deps.mirror !== undefined ? deps.mirror : info.mirror;
  const proxyOpt = deps.fetchFn
    ? (deps.proxy ? { url: deps.proxy, fromWinReg: false } : undefined)
    : (deps.proxy ? { url: deps.proxy, fromWinReg: false } : resolveUpdateProxy());

  deps.onProgress?.("downloading", `正在下载核心 ${targetVersion}（${asset.name}）…`);
  const zipBytes = await downloadAssetBytes(asset.url, info, mirror, fetchFn, deps.timeoutMs ?? 180_000, proxyOpt);

  deps.onProgress?.("verifying", "正在校验 SHA-256 并解压更新包…");
  const actualSha = sha256Hex(zipBytes);
  if (actualSha.toLowerCase() !== asset.sha256.trim().toLowerCase()) {
    throw new UpdateApplyError(`核心包 SHA-256 校验失败（期望 ${asset.sha256.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）`, { rolledBack: false });
  }

  const entries = unzipSync(zipBytes);
  const findEntry = (suffix: string): Uint8Array | null => {
    const low = suffix.toLowerCase();
    for (const [k, v] of Object.entries(entries)) {
      if (k.endsWith("/")) continue;
      const norm = k.replace(/\\/g, "/").toLowerCase();
      if (norm === low || norm.endsWith(`/${low}`)) return v;
    }
    return null;
  };

  const isPosix = (deps.platform ?? process.platform) !== "win32";
  const execPath = deps.execPath ?? process.execPath;
  const selfBin = canSelfUpdateBinary(execPath);
  let coreDir: string;
  let exeName: string;
  if (deps.targetBinaryPath) {
    const resolvedTarget = resolve(deps.targetBinaryPath);
    coreDir = dirname(resolvedTarget);
    exeName = basename(resolvedTarget);
  } else if (info.lp) {
    coreDir = join(info.lp.root, "core");
    exeName = isPosix
      ? (selfBin ? basename(execPath) : "claudedock")
      : (info.lp.product.exeName || "claudedock.exe");
  } else {
    coreDir = selfBin ? dirname(execPath) : home;
    exeName = selfBin
      ? basename(execPath)
      : (isPosix ? "claudedock" : "claudedock.exe");
  }

  const exeBytes = isPosix
    ? (findEntry(exeName) ?? findEntry("claudedock") ?? findEntry("claudedock-agent"))
    : (findEntry(exeName) ?? findEntry("claudedock.exe"));
  if (!exeBytes) throw new UpdateApplyError("核心更新包中缺少主程序可执行文件", { rolledBack: false });
  const conptyBytes = isPosix ? null : findEntry("conpty.dll");
  const openConsoleBytes = isPosix ? null : findEntry("OpenConsole.exe");
  const noticeBytes = findEntry("THIRD_PARTY_NOTICES.txt");

  let backupBase = info.lp ? join(info.lp.root, "temp") : join(home, "state", "temp");
  if (!isPosix && !sameWindowsVolume(coreDir, backupBase)) {
    backupBase = join(coreDir, ".update-backups");
  }
  cleanupOldCoreBackups(backupBase);
  const ts = now().toString(36);
  const backupDir = join(backupBase, `old-core-${targetVersion}-${ts}`);
  mkdirSync(coreDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true });

  const toSwap: Array<{ name: string; data: Uint8Array }> = [{ name: exeName, data: exeBytes }];
  if (conptyBytes) toSwap.push({ name: "conpty.dll", data: conptyBytes });
  if (openConsoleBytes) toSwap.push({ name: "OpenConsole.exe", data: openConsoleBytes });
  if (noticeBytes) toSwap.push({ name: "THIRD_PARTY_NOTICES.txt", data: noticeBytes });

  const updatedFiles: string[] = [];
  const versionHashes: Array<{ name: string; sha256: string }> = [];

  if (isPosix) {
    const targetExe = join(coreDir, exeName);
    const tmpExe = join(coreDir, `.${exeName}.new-${ts}`);

    // 1. 写入同目录临时文件并赋予可执行权限
    writeFileSync(tmpExe, exeBytes);
    try { chmodSync(tmpExe, 0o755); } catch { /* ignore */ }

    // 2. 冒烟预检（--version，5s 超时）：不通过立即删除临时文件并中止，绝不触碰旧二进制
    deps.onProgress?.("verifying", "正在对新版本执行冒烟预检（--version）…");
    const smokeFn = deps.smokeTestFn ?? defaultSmokeTest;
    const smoke = await smokeFn(tmpExe, SMOKE_TIMEOUT_MS);
    if (!smoke.ok) {
      try { rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
      throw new UpdateApplyError(
        `新版本冒烟预检失败（--version 异常）：${smoke.error || `exitCode=${String(smoke.exitCode)}`}`,
        { rolledBack: false },
      );
    }

    // 3. 备份旧版二进制并原子 rename 替换
    deps.onProgress?.("installing", "正在备份旧版并原子替换核心程序…");
    let backupPath = "";
    if (existsSync(targetExe)) {
      const oldVer = APP_VERSION.replace(/[^0-9A-Za-z._-]/g, "_");
      backupPath = join(coreDir, `.${exeName}.bak-${oldVer}-${ts}`);
      try {
        const oldMode = statSync(targetExe).mode & 0o777;
        copyFileSync(targetExe, backupPath);
        try { chmodSync(backupPath, oldMode || 0o755); } catch { /* ignore */ }
      } catch (e) {
        try { rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
        throw new UpdateApplyError(`备份旧版本失败：${String((e as Error).message ?? e)}`, { rolledBack: false, cause: e });
      }
    }

    try {
      renameSync(tmpExe, targetExe);
    } catch (e) {
      try { rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
      throw new UpdateApplyError(`原子替换新版本失败：${String((e as Error).message ?? e)}`, { rolledBack: false, cause: e });
    }
    updatedFiles.push(exeName);
    versionHashes.push({ name: exeName, sha256: sha256Hex(exeBytes) });

    // 清理超过 24 小时的旧 .bak-* 备份（保留最新一份）
    cleanupOldPosixBackups(coreDir, exeName, now());

    // 替换其余随包文件（如 THIRD_PARTY_NOTICES.txt）
    for (const item of toSwap) {
      if (item.name === exeName) continue;
      const dest = join(coreDir, item.name);
      const tmpOther = join(coreDir, `.${item.name}.new-${ts}`);
      writeFileSync(tmpOther, item.data);
      renameSync(tmpOther, dest);
      updatedFiles.push(item.name);
      versionHashes.push({ name: item.name, sha256: sha256Hex(item.data) });
    }
    if (info.lp) {
      writeFileSync(join(coreDir, "CORE_VERSION.txt"), buildCoreVersionFile(info.lp.product.id, targetVersion, versionHashes), "utf8");
      updatedFiles.push("CORE_VERSION.txt");
    }

    const serviceManaged = (deps.isAutostartEnabledFn ?? (() => autostartStatus().enabled))();

    // 4A. daemon 内部触发：推送 restarting 并交接至独立 detached __finish-update 恢复子进程
    if (deps.inDaemon) {
      deps.onProgress?.("restarting", "正在重启守护进程并验证新版本健康状态…");
      const flushMs = deps.handoffFlushMs ?? 150;
      if (flushMs > 0) await Bun.sleep(flushMs);
      const spawnHelper = deps.spawnFinishUpdateFn ?? defaultSpawnFinishUpdate;
      spawnHelper({
        helperExecPath: targetExe,
        target: targetExe,
        backup: backupPath,
        home,
        oldPid: process.pid,
        serviceManaged,
      });
      return {
        updatedFiles,
        backupDir,
        ...(backupPath ? { backupPath } : {}),
        handoffSpawned: true,
      };
    }

    // 4B. 非 daemon（CLI 直接执行）：停旧 → 启新/健康探测 → 失败立即原子回滚
    deps.onProgress?.("restarting", "正在重启守护进程并验证健康状态…");
    await (deps.stopDaemonFn ?? stopDaemon)(home);

    const probeFn = deps.probeDaemonFn ?? probeDaemon;
    const probeTimeoutMs = deps.restartProbeTimeoutMs ?? DEFAULT_RESTART_PROBE_TIMEOUT_MS;
    const probeIntervalMs = deps.restartProbeIntervalMs ?? DEFAULT_RESTART_PROBE_INTERVAL_MS;
    const sleepFn = (ms: number) => Bun.sleep(ms);
    let healthy = false;

    if (deps.startDaemonFn) {
      try {
        const res = await deps.startDaemonFn(home);
        if (res === false) {
          healthy = false;
        } else if (deps.probeDaemonFn) {
          healthy = await pollDaemonHealthy(home, probeFn, probeTimeoutMs, probeIntervalMs, sleepFn);
        } else {
          healthy = true;
        }
      } catch {
        healthy = false;
      }
    } else if (serviceManaged) {
      const systemdWait = Math.min(6000, Math.max(probeIntervalMs * 2, Math.floor(probeTimeoutMs / 2)));
      healthy = await pollDaemonHealthy(home, probeFn, systemdWait, probeIntervalMs, sleepFn);
      if (!healthy) {
        try { spawnDaemonAtPath(targetExe, home); } catch { /* ignore */ }
        const remain = Math.max(probeIntervalMs, probeTimeoutMs - systemdWait);
        healthy = await pollDaemonHealthy(home, probeFn, remain, probeIntervalMs, sleepFn);
      }
    } else {
      try { spawnDaemonAtPath(targetExe, home); } catch { /* ignore */ }
      healthy = await pollDaemonHealthy(home, probeFn, probeTimeoutMs, probeIntervalMs, sleepFn);
    }

    if (!healthy) {
      if (backupPath && existsSync(backupPath)) {
        renameSync(backupPath, targetExe);
        try { chmodSync(targetExe, 0o755); } catch { /* ignore */ }
        if (deps.startDaemonFn) {
          try { await deps.startDaemonFn(home); } catch { /* ignore */ }
        } else if (serviceManaged) {
          const recovered = await pollDaemonHealthy(home, probeFn, Math.min(6000, probeTimeoutMs), probeIntervalMs, sleepFn);
          if (!recovered) {
            try { spawnDaemonAtPath(targetExe, home); } catch { /* ignore */ }
          }
        } else {
          try { spawnDaemonAtPath(targetExe, home); } catch { /* ignore */ }
        }
        throw new UpdateApplyError("新版守护进程启动或健康探测失败，已自动回滚到旧版本", { rolledBack: true });
      }
      throw new UpdateApplyError("新版守护进程启动或健康探测失败", { rolledBack: false });
    }

    return {
      updatedFiles,
      backupDir,
      ...(backupPath ? { backupPath } : {}),
    };
  }

  // Windows 安全热替换路径：同卷暂存 → --version 冒烟预检 → 多文件事务替换与中途失败回滚 →
  // inDaemon 走 detached __finish-update 防自杀交接 / CLI 走停旧启新健康探测 + 全量回滚
  const targetExe = join(coreDir, exeName);
  const stageDir = join(coreDir, `.update-stage-${ts}`);
  cleanupStaleStageDirs(coreDir, now());
  mkdirSync(stageDir, { recursive: true });

  try {
    for (const item of toSwap) {
      writeFileSync(join(stageDir, item.name), item.data);
    }
  } catch (e) {
    try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw new UpdateApplyError(`写入更新暂存目录失败：${String((e as Error).message ?? e)}`, { rolledBack: false, cause: e });
  }

  // 1. 冒烟预检（--version，5s 超时）：未通过直接删除暂存目录中止，绝不触碰现网文件与运行中守护进程
  deps.onProgress?.("verifying", "正在对新版本执行冒烟预检（--version）…");
  const smokeFn = deps.smokeTestFn ?? defaultSmokeTest;
  const smoke = await smokeFn(join(stageDir, exeName), SMOKE_TIMEOUT_MS);
  if (!smoke.ok) {
    try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw new UpdateApplyError(
      `新版本冒烟预检失败（--version 异常）：${smoke.error || `exitCode=${String(smoke.exitCode)}`}`,
      { rolledBack: false },
    );
  }

  // 2. 非 daemon 模式先请求停旧；inDaemon 模式严禁在进程内停自己，保持存活直至移交 __finish-update
  if (deps.inDaemon) {
    deps.onProgress?.("installing", "正在备份旧版并事务替换核心文件…");
  } else {
    deps.onProgress?.("installing", "正在停止后台守护进程并热替换核心…");
    await (deps.stopDaemonFn ?? stopDaemon)(home);
  }

  const doRename = deps.renameSyncFn
    ? (src: string, dest: string) => renameWithRetrySync(src, dest, { renameFn: deps.renameSyncFn! })
    : (src: string, dest: string) => renameWithRetrySync(src, dest);

  const movedToBackup: string[] = [];
  const placedNew: string[] = [];
  try {
    // Windows 下允许把正在运行的 exe / dll 同卷重命名移到备份目录，不破坏已打开的会话窗口
    for (const item of toSwap) {
      const target = join(coreDir, item.name);
      if (existsSync(target)) {
        doRename(target, join(backupDir, item.name));
        movedToBackup.push(item.name);
      }
    }
    for (const item of toSwap) {
      const staged = join(stageDir, item.name);
      const target = join(coreDir, item.name);
      doRename(staged, target);
      placedNew.push(item.name);
      updatedFiles.push(item.name);
      versionHashes.push({ name: item.name, sha256: sha256Hex(item.data) });
    }
  } catch (e) {
    const rollbackNames = [...new Set([...placedNew, ...movedToBackup])];
    const rolled = rollbackWindowsFiles(coreDir, backupDir, rollbackNames, ts, doRename);
    try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw new UpdateApplyError(
      rolled
        ? `热替换核心文件失败，已自动回滚到旧版本：${String((e as Error).message ?? e)}`
        : `热替换核心文件失败：${String((e as Error).message ?? e)}`,
      { rolledBack: rolled, cause: e },
    );
  }
  try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }

  if (info.lp) {
    const verDest = join(coreDir, "CORE_VERSION.txt");
    if (existsSync(verDest)) {
      try { copyFileSync(verDest, join(backupDir, "CORE_VERSION.txt")); } catch { /* ignore */ }
    }
    writeFileSync(verDest, buildCoreVersionFile(info.lp.product.id, targetVersion, versionHashes), "utf8");
    updatedFiles.push("CORE_VERSION.txt");
  }

  const swappedFiles = [...updatedFiles];
  const backupExePath = existsSync(join(backupDir, exeName)) ? join(backupDir, exeName) : "";

  // 3A. daemon 内部触发：推送 restarting 并交接至独立 detached __finish-update 恢复子进程
  if (deps.inDaemon) {
    deps.onProgress?.("restarting", "正在重启守护进程并验证新版本健康状态…");
    const flushMs = deps.handoffFlushMs ?? 150;
    if (flushMs > 0) await Bun.sleep(flushMs);
    const spawnHelper = deps.spawnFinishUpdateFn ?? defaultSpawnFinishUpdate;
    spawnHelper({
      helperExecPath: targetExe,
      target: targetExe,
      backup: backupExePath,
      backupDir,
      coreDir,
      files: swappedFiles,
      platform: "win32",
      home,
      oldPid: process.pid,
      serviceManaged: false,
    });
    return {
      updatedFiles,
      backupDir,
      ...(backupExePath ? { backupPath: backupExePath } : {}),
      handoffSpawned: true,
    };
  }

  // 3B. 非 daemon（CLI / 菜单直接执行）：拉起新版并执行健康探测，失败立即全量回滚多文件并重拉旧版
  deps.onProgress?.("restarting", "正在启动新版后台守护进程并验证健康状态…");
  const probeFn = deps.probeDaemonFn ?? probeDaemon;
  const probeTimeoutMs = deps.restartProbeTimeoutMs ?? DEFAULT_RESTART_PROBE_TIMEOUT_MS;
  const probeIntervalMs = deps.restartProbeIntervalMs ?? DEFAULT_RESTART_PROBE_INTERVAL_MS;
  const sleepFn = (ms: number) => Bun.sleep(ms);
  let healthy = false;

  if (deps.startDaemonFn) {
    try {
      const res = await deps.startDaemonFn(home);
      if (res === false) {
        healthy = false;
      } else if (deps.probeDaemonFn) {
        healthy = await pollDaemonHealthy(home, probeFn, probeTimeoutMs, probeIntervalMs, sleepFn);
      } else {
        healthy = true;
      }
    } catch {
      healthy = false;
    }
  } else {
    try { spawnDaemonAtPath(targetExe, home); } catch { /* ignore */ }
    healthy = await pollDaemonHealthy(home, probeFn, probeTimeoutMs, probeIntervalMs, sleepFn);
  }

  if (!healthy) {
    const rolled = rollbackWindowsFiles(coreDir, backupDir, swappedFiles, ts, doRename);
    if (rolled) {
      if (deps.startDaemonFn) {
        try { await deps.startDaemonFn(home); } catch { /* ignore */ }
      } else {
        try { spawnDaemonAtPath(targetExe, home); } catch { /* ignore */ }
      }
      throw new UpdateApplyError("新版守护进程启动或健康探测失败，已自动回滚到旧版本", { rolledBack: true });
    }
    throw new UpdateApplyError("新版守护进程启动或健康探测失败", { rolledBack: false });
  }

  return {
    updatedFiles,
    backupDir,
    ...(backupExePath ? { backupPath: backupExePath } : {}),
  };
}

/** 下载并更新产品配置层（模板、product.json、文档、*.example），严格跳过所有用户实际配置文件 */
export async function applyProductUpdate(
  home: string,
  targetVersion: string,
  asset: ReleaseAssetInfo,
  deps: UpdateDeps = {},
): Promise<{ updatedFiles: string[]; skippedProtected: string[] }> {
  const info = resolveUpdateRepos(home);
  if (!info.lp) throw new Error("当前不是产品模式，无法更新产品配置包");
  const fetchFn = deps.fetchFn ?? fetch;
  const mirror = deps.mirror !== undefined ? deps.mirror : info.mirror;
  const proxyOpt = deps.fetchFn
    ? (deps.proxy ? { url: deps.proxy, fromWinReg: false } : undefined)
    : (deps.proxy ? { url: deps.proxy, fromWinReg: false } : resolveUpdateProxy());

  deps.onProgress?.("downloading", `正在下载产品配置 ${targetVersion}（${asset.name}）…`);
  const zipBytes = await downloadAssetBytes(asset.url, info, mirror, fetchFn, deps.timeoutMs ?? 90_000, proxyOpt);
  deps.onProgress?.("verifying", "正在校验产品配置包 SHA-256…");
  const actualSha = sha256Hex(zipBytes);
  if (actualSha.toLowerCase() !== asset.sha256.trim().toLowerCase()) {
    throw new Error(`产品包 SHA-256 校验失败（期望 ${asset.sha256.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）`);
  }

  deps.onProgress?.("installing", "正在更新产品配置文件…");
  const entries = unzipSync(zipBytes);
  const rootReal = resolve(info.lp.root);
  const updatedFiles: string[] = [];
  const skippedProtected: string[] = [];

  for (const [rawName, data] of Object.entries(entries)) {
    if (rawName.endsWith("/")) continue;
    const rel = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    if (isProtectedUserPath(rel)) {
      skippedProtected.push(rel);
      continue;
    }
    const dest = resolve(rootReal, ...rel.split("/"));
    if (!dest.toLowerCase().startsWith(rootReal.toLowerCase())) {
      skippedProtected.push(rel);
      continue;
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
    updatedFiles.push(rel);
  }
  return { updatedFiles, skippedProtected };
}

/** 判断检查结果中是否包含需要免确认强制升级的更新（方案 A） */
export function hasRequiredUpdate(res: UpdateCheckResult | null): boolean {
  if (!res) return false;
  const needCore = Boolean(res.core.hasUpdate && res.core.required && res.core.asset && res.core.latest);
  const needProd = Boolean(res.product?.hasUpdate && res.product.required && res.product.asset && res.product.latest);
  return needCore || needProd;
}

/** 格式化顶部状态栏的一行更新提示（无更新返回空字符串） */
export function formatUpdateBanner(res: UpdateCheckResult | null): string {
  if (!res) return "";
  const parts: string[] = [];
  if (res.core.hasUpdate && res.core.latest) parts.push(`核心 ${res.core.latest}`);
  if (res.product?.hasUpdate && res.product.latest) parts.push(`配置 ${res.product.latest}`);
  if (parts.length === 0) return "";
  return `发现新版本（${parts.join(" / ")}），按 [u] 更新`;
}

export function shortAssetLabel(asset?: ReleaseAssetInfo): string {
  if (!asset) return "";
  const mb = typeof asset.size === "number" && asset.size > 0 ? ` · ${(asset.size / 1048576).toFixed(1)} MB` : "";
  return `${basename(asset.name)}${mb}`;
}
