/**
 * 开发者凭据配置（Cloudflare / GitHub / SSH，100% 兼容 cc-web 的 config/dev.json 格式）。
 * 所有敏感字段（apiToken / token / password）仅在服务端读写与合并，下发给浏览器的视图严格脱敏。
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { DevConfigSave, DevConfigView, SecretAction } from "@claudedock/shared";
import { atomicWriteFileSync } from "./atomic-write";
import { maskApiKey } from "./profiles-store";

export interface RawDevConfig {
  github: {
    token: string;
    repos: Array<{ id: string; name: string; url: string; branch: string; notes: string }>;
  };
  ssh: {
    hosts: Array<{
      id: string;
      name: string;
      host: string;
      port: number;
      user: string;
      authType: "key" | "password";
      identityFile: string;
      password: string;
      description: string;
    }>;
  };
  cloudflare: {
    apiToken: string;
    zones: Array<{ id: string; name: string; notes: string }>;
  };
  [extra: string]: unknown;
}

function emptyRaw(): RawDevConfig {
  return {
    github: { token: "", repos: [] },
    ssh: { hosts: [] },
    cloudflare: { apiToken: "", zones: [] },
  };
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function genId(prefix: "r_" | "h_" | "z_"): string {
  return `${prefix}${randomBytes(4).toString("hex")}`;
}

function maskSecret(secret: string): string {
  const t = secret.trim();
  if (!t) return "";
  return maskApiKey(t);
}

function isInsideDir(target: string, baseDir: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const t = norm(resolve(target));
  const b = norm(resolve(baseDir));
  const prefix = b.endsWith(sep) ? b : b + sep;
  return t === b || t.startsWith(prefix);
}

/** 校验 dev.json 路径：仅允许读写位于用户主目录或工作区内的 dev.json，严禁越权或触碰 .claudedock 凭据目录 */
export function validateDevConfigPath(
  rawPath: string | undefined,
  opts: { dockHome: string; workDirs?: string[]; userHome?: string },
): { ok: true; path: string } | { ok: false; code: string; message: string } {
  const userHome = opts.userHome ?? homedir();
  const envDefault = process.env.CLAUDEDOCK_DEV_CONFIG_PATH?.trim();
  const target = rawPath?.trim() || envDefault || join(userHome, ".config", "cc-web-dock", "dev.json");
  if (!isAbsolute(target)) {
    return { ok: false, code: "bad_path", message: "配置文件路径必须是绝对路径" };
  }
  const resolved = resolve(target);
  if (basename(resolved).toLowerCase() !== "dev.json") {
    return { ok: false, code: "bad_path", message: "出于安全限制，仅允许读写名为 dev.json 的配置文件" };
  }
  if (isInsideDir(resolved, opts.dockHome)) {
    return { ok: false, code: "bad_path", message: "禁止读写 claude-dock 内部目录" };
  }
  const allowedBases = [userHome, ...(opts.workDirs ?? [])].filter(Boolean);
  if (!allowedBases.some((b) => isInsideDir(resolved, b))) {
    return { ok: false, code: "bad_path", message: "配置文件路径超出允许目录范围" };
  }
  return { ok: true, path: resolved };
}

function readRawDevConfig(filePath: string): { exists: boolean; raw: RawDevConfig; extraTop: Record<string, unknown> } {
  if (!existsSync(filePath)) {
    return { exists: false, raw: emptyRaw(), extraTop: {} };
  }
  const text = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const parsed = JSON.parse(text) as unknown;
  if (!isRec(parsed)) return { exists: true, raw: emptyRaw(), extraTop: {} };

  const extraTop: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (k !== "github" && k !== "ssh" && k !== "cloudflare") extraTop[k] = v;
  }

  const gh = isRec(parsed.github) ? parsed.github : {};
  const ssh = isRec(parsed.ssh) ? parsed.ssh : {};
  const cf = isRec(parsed.cloudflare) ? parsed.cloudflare : {};

  const repos = Array.isArray(gh.repos)
    ? gh.repos.filter(isRec).map((r) => ({
        id: str(r.id) || genId("r_"),
        name: str(r.name),
        url: str(r.url),
        branch: str(r.branch) || "main",
        notes: str(r.notes),
      })).filter((r) => r.name && r.url)
    : [];

  const hosts = Array.isArray(ssh.hosts)
    ? ssh.hosts.filter(isRec).map((h) => {
        const authType: "key" | "password" = h.authType === "password" ? "password" : "key";
        const portNum = Number(h.port);
        const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 22;
        return {
          id: str(h.id) || genId("h_"),
          name: str(h.name),
          host: str(h.host),
          port,
          user: str(h.user),
          authType,
          identityFile: authType === "key" ? str(h.identityFile) : "",
          password: authType === "password" ? (typeof h.password === "string" ? h.password : "") : "",
          description: str(h.description),
        };
      }).filter((h) => h.name && h.host)
    : [];

  const zones = Array.isArray(cf.zones)
    ? cf.zones.filter(isRec).map((z) => ({
        id: str(z.id) || genId("z_"),
        name: str(z.name),
        notes: str(z.notes),
      })).filter((z) => z.name)
    : [];

  return {
    exists: true,
    raw: {
      github: { token: str(gh.token), repos },
      ssh: { hosts },
      cloudflare: { apiToken: str(cf.apiToken), zones },
    },
    extraTop,
  };
}

function toView(raw: RawDevConfig): DevConfigView {
  return {
    cloudflare: {
      hasToken: Boolean(raw.cloudflare.apiToken),
      tokenHint: maskSecret(raw.cloudflare.apiToken),
      zones: raw.cloudflare.zones.map((z) => ({ id: z.id, name: z.name, notes: z.notes })),
    },
    github: {
      hasToken: Boolean(raw.github.token),
      tokenHint: maskSecret(raw.github.token),
      repos: raw.github.repos.map((r) => ({ id: r.id, name: r.name, url: r.url, branch: r.branch, notes: r.notes })),
    },
    ssh: {
      hosts: raw.ssh.hosts.map((h) => ({
        id: h.id,
        name: h.name,
        host: h.host,
        port: h.port,
        user: h.user,
        authType: h.authType,
        identityFile: h.identityFile,
        hasPassword: Boolean(h.password),
        passwordHint: maskSecret(h.password),
        description: h.description,
      })),
    },
  };
}

function resolveSecret(prev: string, action: SecretAction, nextValue?: string): string {
  if (action === "clear") return "";
  if (action === "set") return (nextValue ?? "").trim();
  return prev;
}

/** 读取 dev.json 并返回严格脱敏视图 */
export function loadDevConfigView(filePath: string): { ok: true; exists: boolean; config: DevConfigView } | { ok: false; code: string; message: string } {
  try {
    const { exists, raw } = readRawDevConfig(filePath);
    return { ok: true, exists, config: toView(raw) };
  } catch (e) {
    return { ok: false, code: "read_failed", message: `读取配置文件失败：${String((e as Error)?.message ?? e).slice(0, 120)}` };
  }
}

/** 合并密钥并原子保存 dev.json（0600 权限，100% 兼容 cc-web 结构） */
export function saveDevConfig(
  filePath: string,
  payload: DevConfigSave,
): { ok: true; config: DevConfigView } | { ok: false; code: string; message: string } {
  try {
    const prev = existsSync(filePath)
      ? readRawDevConfig(filePath)
      : { exists: false, raw: emptyRaw(), extraTop: {} };

    const nextCfToken = resolveSecret(
      prev.raw.cloudflare.apiToken,
      payload.cloudflare.tokenAction ?? "keep",
      payload.cloudflare.apiToken,
    );
    const nextGhToken = resolveSecret(
      prev.raw.github.token,
      payload.github.tokenAction ?? "keep",
      payload.github.token,
    );

    const nextZones = payload.cloudflare.zones
      .map((z) => ({
        id: z.id?.trim() || genId("z_"),
        name: z.name.trim(),
        notes: (z.notes ?? "").trim(),
      }))
      .filter((z) => z.name);

    const nextRepos = payload.github.repos
      .map((r) => ({
        id: r.id?.trim() || genId("r_"),
        name: r.name.trim(),
        url: r.url.trim(),
        branch: (r.branch ?? "").trim() || "main",
        notes: (r.notes ?? "").trim(),
      }))
      .filter((r) => r.name && r.url);

    const nextHosts = payload.ssh.hosts
      .map((h) => {
        const authType: "key" | "password" = h.authType === "password" ? "password" : "key";
        const id = h.id?.trim() || genId("h_");
        const name = h.name.trim();
        const prevHost = prev.raw.ssh.hosts.find((oh) => (h.id && oh.id === h.id) || oh.name === name);
        const port = Number.isInteger(h.port) && h.port >= 1 && h.port <= 65535 ? h.port : 22;
        const password = authType === "password"
          ? resolveSecret(prevHost?.password ?? "", h.passwordAction ?? "keep", h.password)
          : "";
        return {
          id,
          name,
          host: h.host.trim(),
          port,
          user: (h.user ?? "").trim(),
          authType,
          identityFile: authType === "key" ? (h.identityFile ?? "").trim() : "",
          password,
          description: (h.description ?? "").trim(),
        };
      })
      .filter((h) => h.name && h.host);

    const nextRaw: RawDevConfig = {
      ...prev.extraTop,
      github: { token: nextGhToken, repos: nextRepos },
      ssh: { hosts: nextHosts },
      cloudflare: { apiToken: nextCfToken, zones: nextZones },
    };

    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(filePath, `${JSON.stringify(nextRaw, null, 2)}\n`);
    try { chmodSync(filePath, 0o600); } catch { /* ignore */ }

    return { ok: true, config: toView(nextRaw) };
  } catch (e) {
    return { ok: false, code: "save_failed", message: `保存配置文件失败：${String((e as Error)?.message ?? e).slice(0, 120)}` };
  }
}
