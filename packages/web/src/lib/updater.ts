import {
  APP_VERSION,
  DEFAULT_UPDATE_REPO,
  compareSemver,
  isNewerVersion,
  parseSemver,
} from "@claudedock/shared";

declare const __APP_BUILD_ID__: string | undefined;
declare const __APP_BUILT_AT__: string | undefined;

export const UPDATE_AUTO_CHECK_KEY = "ccd.update.lastAutoCheck";
export const DAILY_AUTO_CHECK_MS = 24 * 60 * 60 * 1000;

const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;

/** 获取当前前端构建标识（开发模式下为 "dev"） */
export function getCurrentBuildId(): string {
  return typeof __APP_BUILD_ID__ === "string" && __APP_BUILD_ID__.trim() ? __APP_BUILD_ID__.trim() : "dev";
}

/** 获取当前前端构建时间（开发模式下为 "dev"） */
export function getCurrentBuiltAt(): string {
  return typeof __APP_BUILT_AT__ === "string" && __APP_BUILT_AT__.trim() ? __APP_BUILT_AT__.trim() : "dev";
}

/** 规范化 GitHub 仓库名（owner/repo），不合法返回 null */
export function normalizeUpdateRepo(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^\/+|\/+$/g, "");
  return REPO_RE.test(cleaned) ? cleaned : null;
}

/** 获取默认更新仓库：优先 VITE_UPDATE_REPO，否则回退 DEFAULT_UPDATE_REPO */
export function getDefaultUpdateRepo(envRepo?: string): string {
  const fromArg = normalizeUpdateRepo(envRepo);
  if (fromArg) return fromArg;
  let fromEnv: string | undefined;
  try {
    fromEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_UPDATE_REPO;
  } catch {
    fromEnv = undefined;
  }
  return normalizeUpdateRepo(fromEnv) ?? DEFAULT_UPDATE_REPO;
}

/** 校验外链协议，仅放行 http/https，防止恶意协议注入 */
export function isSafeHttpUrl(raw?: string | null): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** 判断 current 版本是否已达到或高于 target（任一非法返回 false） */
export function isVersionAtLeast(current?: string | null, target?: string | null): boolean {
  if (!current || !target) return false;
  if (!parseSemver(current) || !parseSemver(target)) return false;
  return compareSemver(current, target) >= 0;
}

function cleanVersionString(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^v/i, "");
  return trimmed && parseSemver(trimmed) ? trimmed : null;
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: true; res: Response } | { ok: false; timedOut: boolean; error: string }> {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  try {
    const res = await fetchFn(url, { ...init, signal: ctl.signal });
    return { ok: true, res };
  } catch (e) {
    return {
      ok: false,
      timedOut: timedOut || isAbortLikeError(e),
      error: String((e as Error)?.message ?? e),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface DeployedWebUpdateResult {
  webReloadAvailable: boolean;
  deployedVersion?: string;
  deployedBuildId?: string;
  deployedBuiltAt?: string;
}

export interface CheckDeployedWebOptions {
  currentVersion?: string;
  currentBuildId?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  triggerSwUpdate?: boolean;
}

/**
 * 检查当前站点是否已部署新版前端静态包（同源 /version.json）。
 * 开发态或 404 时静默返回 { webReloadAvailable: false } 不报错。
 */
export async function checkDeployedWebUpdate(opts?: CheckDeployedWebOptions): Promise<DeployedWebUpdateResult> {
  const currentVersion = opts?.currentVersion ?? APP_VERSION;
  const currentBuildId = opts?.currentBuildId ?? getCurrentBuildId();
  const fetchFn = opts?.fetchFn ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? 6000;
  const now = opts?.now ?? (() => Date.now());

  if (opts?.triggerSwUpdate !== false) {
    try {
      const sw = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;
      void sw?.getRegistration?.()?.then((reg) => reg?.update()).catch(() => undefined);
    } catch { /* 忽略非浏览器或受限环境异常 */ }
  }

  if (currentBuildId === "dev") {
    return { webReloadAvailable: false };
  }

  const fetched = await fetchWithTimeout(
    fetchFn,
    `/version.json?t=${now()}`,
    { cache: "no-store", headers: { Accept: "application/json" } },
    timeoutMs,
  );
  if (!fetched.ok || !fetched.res.ok) {
    return { webReloadAvailable: false };
  }

  let data: { version?: unknown; buildId?: unknown; builtAt?: unknown };
  try {
    data = (await fetched.res.json()) as { version?: unknown; buildId?: unknown; builtAt?: unknown };
  } catch {
    return { webReloadAvailable: false };
  }

  const deployedVersion = typeof data.version === "string" && data.version.trim()
    ? data.version.trim().replace(/^v/i, "")
    : undefined;
  const deployedBuildId = typeof data.buildId === "string" && data.buildId.trim()
    ? data.buildId.trim()
    : undefined;
  const deployedBuiltAt = typeof data.builtAt === "string" && data.builtAt.trim()
    ? data.builtAt.trim()
    : undefined;

  if (!deployedBuildId && !deployedVersion) {
    return { webReloadAvailable: false };
  }

  const buildChanged = Boolean(deployedBuildId && deployedBuildId !== currentBuildId);
  const versionNewer = Boolean(deployedVersion && isNewerVersion(deployedVersion, currentVersion));

  return {
    webReloadAvailable: buildChanged || versionNewer,
    ...(deployedVersion ? { deployedVersion } : {}),
    ...(deployedBuildId ? { deployedBuildId } : {}),
    ...(deployedBuiltAt ? { deployedBuiltAt } : {}),
  };
}

/** 兜底请求同源 /healthz 获取 Hub 版本号（兼容尚未透传 authed.hubVersion 的旧版 Hub） */
export async function fetchHubVersion(opts?: { fetchFn?: typeof fetch; timeoutMs?: number }): Promise<string | null> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? 5000;
  const fetched = await fetchWithTimeout(
    fetchFn,
    "/healthz",
    { cache: "no-store", headers: { Accept: "application/json" } },
    timeoutMs,
  );
  if (!fetched.ok || !fetched.res.ok) return null;
  try {
    const data = (await fetched.res.json()) as { version?: unknown };
    return typeof data.version === "string" && data.version.trim() ? data.version.trim().replace(/^v/i, "") : null;
  } catch {
    return null;
  }
}

export interface RemoteReleaseResult {
  ok: boolean;
  repo: string;
  source?: "hub" | "github-manifest" | "github-api";
  latestVersion?: string;
  required?: boolean;
  releaseUrl?: string;
  publishedAt?: string;
  notes?: string;
  checkedAt: number;
  error?: string;
}

export interface RemoteReleaseFallbackOptions {
  repo?: string;
  accessToken?: string | null;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

function parseManifestJson(
  raw: unknown,
  repo: string,
  source: "hub" | "github-manifest",
  checkedAt: number,
): RemoteReleaseResult | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const latestVersion = cleanVersionString(obj.version);
  if (!latestVersion) return null;
  const defaultReleaseUrl = `https://github.com/${repo}/releases/tag/v${latestVersion}`;
  const rawReleaseUrl = typeof obj.releaseUrl === "string" ? obj.releaseUrl.trim() : "";
  const releaseUrl = isSafeHttpUrl(rawReleaseUrl) ? rawReleaseUrl : defaultReleaseUrl;
  const publishedAt = typeof obj.publishedAt === "string" && obj.publishedAt.trim() ? obj.publishedAt.trim() : undefined;
  const notes = typeof obj.notes === "string" && obj.notes.trim() ? obj.notes.trim() : undefined;
  return {
    ok: true,
    repo,
    source,
    latestVersion,
    required: obj.required === true,
    releaseUrl,
    ...(publishedAt ? { publishedAt } : {}),
    ...(notes ? { notes } : {}),
    checkedAt,
  };
}

function parseGitHubReleaseApi(raw: unknown, repo: string, checkedAt: number): RemoteReleaseResult | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const latestVersion = cleanVersionString(obj.tag_name) ?? cleanVersionString(obj.name);
  if (!latestVersion) return null;
  const defaultReleaseUrl = `https://github.com/${repo}/releases/tag/v${latestVersion}`;
  const rawHtmlUrl = typeof obj.html_url === "string" ? obj.html_url.trim() : "";
  const releaseUrl = isSafeHttpUrl(rawHtmlUrl) ? rawHtmlUrl : defaultReleaseUrl;
  const publishedAt = typeof obj.published_at === "string" && obj.published_at.trim() ? obj.published_at.trim() : undefined;
  const notes = typeof obj.body === "string" && obj.body.trim() ? obj.body.trim() : undefined;
  return {
    ok: true,
    repo,
    source: "github-api",
    latestVersion,
    required: false,
    releaseUrl,
    ...(publishedAt ? { publishedAt } : {}),
    ...(notes ? { notes } : {}),
    checkedAt,
  };
}

/**
 * 远端版本检查三级优雅降级（供 Agent 离线或旧版 Agent 未响应 update.check 时调用）：
 * 1. 若有 accessToken，优先请求同源 Hub /updates/<repo>/latest.json（6s 超时）；
 * 2. 回退直连 https://github.com/<repo>/releases/latest/download/latest.json（8s 超时）；
 * 3. 若前两者 404（或直连受阻），再回退 https://api.github.com/repos/<repo>/releases/latest；
 * 4. 全部 404 返回结构化友好提示，超时返回明确网络提示。
 */
export async function checkRemoteReleaseFallback(opts: RemoteReleaseFallbackOptions): Promise<RemoteReleaseResult> {
  const repo = normalizeUpdateRepo(opts.repo) ?? getDefaultUpdateRepo();
  const fetchFn = opts.fetchFn ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const hubTimeout = opts.timeoutMs ?? 6000;
  const githubTimeout = opts.timeoutMs ?? 8000;

  let anyTimedOut = false;
  let all404 = true;
  let attempted = 0;

  // 1. 同源 Hub /updates/<repo>/latest.json（需有效 accessToken）
  const token = typeof opts.accessToken === "string" ? opts.accessToken.trim() : "";
  if (token) {
    attempted += 1;
    const hubRes = await fetchWithTimeout(
      fetchFn,
      `/updates/${repo}/latest.json`,
      {
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      },
      hubTimeout,
    );
    if (hubRes.ok && hubRes.res.ok) {
      try {
        const parsed = parseManifestJson(await hubRes.res.json(), repo, "hub", now());
        if (parsed) return parsed;
      } catch { /* 非 JSON 响应继续降级 */ }
      all404 = false;
    } else if (hubRes.ok) {
      if (hubRes.res.status !== 404) all404 = false;
    } else {
      if (hubRes.timedOut) anyTimedOut = true;
      all404 = false;
    }
  }

  // 2. 直连 GitHub Release latest.json
  attempted += 1;
  const manifestRes = await fetchWithTimeout(
    fetchFn,
    `https://github.com/${repo}/releases/latest/download/latest.json`,
    { cache: "no-store", headers: { Accept: "application/json" } },
    githubTimeout,
  );
  if (manifestRes.ok && manifestRes.res.ok) {
    try {
      const parsed = parseManifestJson(await manifestRes.res.json(), repo, "github-manifest", now());
      if (parsed) return parsed;
    } catch { /* 非 JSON 响应继续降级 */ }
    all404 = false;
  } else if (manifestRes.ok) {
    if (manifestRes.res.status !== 404) all404 = false;
  } else {
    if (manifestRes.timedOut) {
      return {
        ok: false,
        repo,
        checkedAt: now(),
        error: "检查超时，请检查网络连接",
      };
    }
    all404 = false;
  }

  // 3. 回退 GitHub Releases API
  attempted += 1;
  const apiRes = await fetchWithTimeout(
    fetchFn,
    `https://api.github.com/repos/${repo}/releases/latest`,
    {
      cache: "no-store",
      headers: { Accept: "application/vnd.github+json" },
    },
    githubTimeout,
  );
  if (apiRes.ok && apiRes.res.ok) {
    try {
      const parsed = parseGitHubReleaseApi(await apiRes.res.json(), repo, now());
      if (parsed) return parsed;
    } catch { /* 解析失败归入错误 */ }
    all404 = false;
  } else if (apiRes.ok) {
    if (apiRes.res.status === 404) {
      return {
        ok: false,
        repo,
        checkedAt: now(),
        error: "仓库暂未发布正式版本",
      };
    }
    if (apiRes.res.status === 403) {
      return {
        ok: false,
        repo,
        checkedAt: now(),
        error: "GitHub 接口访问受限，请稍后重试",
      };
    }
    all404 = false;
  } else {
    if (apiRes.timedOut) anyTimedOut = true;
    all404 = false;
  }

  if (attempted > 0 && all404) {
    return {
      ok: false,
      repo,
      checkedAt: now(),
      error: "仓库暂未发布正式版本",
    };
  }
  if (anyTimedOut) {
    return {
      ok: false,
      repo,
      checkedAt: now(),
      error: "检查超时，请检查网络连接",
    };
  }
  return {
    ok: false,
    repo,
    checkedAt: now(),
    error: "检查更新失败，请检查网络连接后重试",
  };
}

/** 激活等待中的新版 Service Worker 并刷新页面生效 */
export async function applyWebReload(): Promise<void> {
  if (typeof window === "undefined") return;
  let reloaded = false;
  const doReload = () => {
    if (reloaded) return;
    reloaded = true;
    window.location.reload();
  };
  try {
    if ("serviceWorker" in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg?.waiting) {
        navigator.serviceWorker.addEventListener("controllerchange", doReload, { once: true });
        reg.waiting.postMessage({ type: "SKIP_WAITING" });
        setTimeout(doReload, 600);
        return;
      }
    }
  } catch { /* SW 操作失败直接刷新页面 */ }
  doReload();
}

/** 判断距离上次每日自动静默检查是否已满 24 小时 */
export function shouldRunDailyAutoCheck(
  now = Date.now(),
  storage: Pick<Storage, "getItem"> | null | undefined = typeof localStorage !== "undefined" ? localStorage : undefined,
): boolean {
  try {
    const raw = storage?.getItem(UPDATE_AUTO_CHECK_KEY);
    if (!raw) return true;
    const last = Number(raw);
    if (!Number.isFinite(last) || last <= 0) return true;
    return now - last >= DAILY_AUTO_CHECK_MS;
  } catch {
    return true;
  }
}

/** 记录每日自动静默检查完成时间 */
export function markAutoCheckDone(
  now = Date.now(),
  storage: Pick<Storage, "setItem"> | null | undefined = typeof localStorage !== "undefined" ? localStorage : undefined,
): void {
  try {
    storage?.setItem(UPDATE_AUTO_CHECK_KEY, String(now));
  } catch { /* 存储不可用时忽略 */ }
}

/** 生成服务端（Hub + Web 静态前端）一键更新命令 */
export function buildServerUpdateCommand(repo?: string | null): string {
  const cleanRepo = normalizeUpdateRepo(repo) ?? getDefaultUpdateRepo();
  return `curl -fsSL https://raw.githubusercontent.com/${cleanRepo}/main/deploy/update-hub.sh | bash`;
}

export interface UpdateSummaryInput {
  webVersion: string;
  hubVersion?: string | null;
  agentVersion?: string | null;
  latestVersion?: string | null;
  webReloadAvailable?: boolean;
}

export interface UpdateSummary {
  hasWebUpdate: boolean;
  hasHubUpdate: boolean;
  hasAgentUpdate: boolean;
  hasAnyRemoteUpdate: boolean;
  hasAnyUpdate: boolean;
  updatableComponents: Array<"web" | "hub" | "agent">;
}

/**
 * 汇总 Web / Hub / Agent 三端与 latestVersion 的语义化比对结论：
 * - 任一端版本未知、开发态非法值或已大于等于 latestVersion 时绝不误报；
 * - 仅当 isNewerVersion(latest, current) 严格为真时标记可更新。
 */
export function computeUpdateSummary(input: UpdateSummaryInput): UpdateSummary {
  const latest = typeof input.latestVersion === "string" && parseSemver(input.latestVersion)
    ? input.latestVersion.trim()
    : null;

  const hasWebUpdate = Boolean(latest && isNewerVersion(latest, input.webVersion));
  const hasHubUpdate = Boolean(latest && input.hubVersion && isNewerVersion(latest, input.hubVersion));
  const hasAgentUpdate = Boolean(latest && input.agentVersion && isNewerVersion(latest, input.agentVersion));
  const updatableComponents: Array<"web" | "hub" | "agent"> = [];
  if (hasWebUpdate) updatableComponents.push("web");
  if (hasHubUpdate) updatableComponents.push("hub");
  if (hasAgentUpdate) updatableComponents.push("agent");

  const hasAnyRemoteUpdate = hasWebUpdate || hasHubUpdate || hasAgentUpdate;
  const hasAnyUpdate = Boolean(input.webReloadAvailable) || hasAnyRemoteUpdate;

  return {
    hasWebUpdate,
    hasHubUpdate,
    hasAgentUpdate,
    hasAnyRemoteUpdate,
    hasAnyUpdate,
    updatableComponents,
  };
}
