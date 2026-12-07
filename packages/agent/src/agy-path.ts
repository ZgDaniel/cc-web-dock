import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { getEnv } from "./env";
import { runHidden } from "./proc";

export const AGY_INSTALL_HINT = "npm i -g @google-antigravity/cli";

export class AgyNotFoundError extends Error {
  readonly code = "agy_not_found";
  readonly installHint = AGY_INSTALL_HINT;
  constructor() {
    super(`agy_not_found: Antigravity CLI (agy) not found. Install: ${AGY_INSTALL_HINT}`);
    this.name = "AgyNotFoundError";
  }
}

export interface AgyPathDeps {
  agyCmd?: string[];
  configAgyPath?: string;
  where?: (name: string) => string[];
  exists?: (p: string) => boolean;
  userProfile?: string;
  localAppData?: string;
  appData?: string;
  platform?: NodeJS.Platform;
  runVersion?: (cmd: string[]) => string | undefined;
}

function defaultWhere(name: string, platform: NodeJS.Platform = process.platform): string[] {
  try {
    const r = runHidden(platform === "win32" ? ["where.exe", name] : ["which", name]);
    if (r.exitCode !== 0) return [];
    return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}

function defaultRunVersion(cmd: string[]): string | undefined {
  try {
    const r = runHidden([...cmd, "--version"], 10_000);
    if (r.exitCode !== 0) return undefined;
    const out = r.stdout.trim();
    return out || undefined;
  } catch { return undefined; }
}

function withVersion(cmd: string[], runVersion: (c: string[]) => string | undefined): { cmd: string[]; version?: string } {
  const version = runVersion(cmd);
  return version ? { cmd, version } : { cmd };
}

/**
 * Windows 下 ConPTY 直接调用 CreateProcessW，无法直接执行 .cmd / .bat 批处理脚本（会触发 Win32 错误 193），
 * 必须包装为 ["cmd.exe", "/d", "/s", "/c", hit]。
 */
export function wrapWinBatchCmd(hit: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(hit.trim())) {
    return ["cmd.exe", "/d", "/s", "/c", hit];
  }
  return [hit];
}

function joinForBase(base: string, platform: NodeJS.Platform, ...parts: string[]): string {
  if (platform === "win32" && (/^[A-Za-z]:[\\/]/.test(base) || base.includes("\\"))) {
    return win32Path.join(base, ...parts);
  }
  return join(base, ...parts);
}

/** 从 where("agy") 多条候选中优先选 .exe，其次 .cmd/.bat，避免误选 npm 生成的无后缀 bash shim */
function pickWindowsWhereHit(hits: string[]): string | undefined {
  if (!hits.length) return undefined;
  const exe = hits.find((h) => /\.exe$/i.test(h));
  if (exe) return exe;
  const batch = hits.find((h) => /\.(cmd|bat)$/i.test(h));
  if (batch) return batch;
  return hits[0];
}

/** 解析顺序：CLAUDEDOCK_AGY_CMD > config.agyPath > PATH（agy）> 平台常见安装目录 */
export function resolveAgy(deps: AgyPathDeps = {}): { cmd: string[]; version?: string } {
  const platform = deps.platform ?? process.platform;
  const where = deps.where ?? ((n: string) => defaultWhere(n, platform));
  const exists = deps.exists ?? existsSync;
  const runVersion = deps.runVersion ?? defaultRunVersion;
  const envCmd = deps.agyCmd ?? getEnv().agyCmd;
  if (envCmd && envCmd.length > 0) return withVersion([...envCmd], runVersion);
  if (deps.configAgyPath && deps.configAgyPath.trim()) {
    return withVersion(wrapWinBatchCmd(deps.configAgyPath.trim(), platform), runVersion);
  }

  if (platform !== "win32") {
    const hits = where("agy");
    if (hits[0]) return withVersion([hits[0]], runVersion);
    const home = deps.userProfile ?? process.env.HOME ?? homedir();
    const candidates = [
      ...(home ? [join(home, ".local", "bin", "agy"), join(home, ".npm-global", "bin", "agy")] : []),
      "/usr/local/bin/agy",
      "/usr/bin/agy",
    ];
    for (const c of candidates) if (exists(c)) return withVersion([c], runVersion);
    throw new AgyNotFoundError();
  }

  for (const name of ["agy.exe", "agy.cmd"]) {
    const hits = where(name);
    if (hits[0]) return withVersion(wrapWinBatchCmd(hits[0], platform), runVersion);
  }
  const genericHit = pickWindowsWhereHit(where("agy"));
  if (genericHit) return withVersion(wrapWinBatchCmd(genericHit, platform), runVersion);

  const profile = deps.userProfile ?? process.env.USERPROFILE ?? "";
  const localAppData = deps.localAppData ?? process.env.LOCALAPPDATA ?? (profile ? joinForBase(profile, platform, "AppData", "Local") : "");
  const appData = deps.appData ?? process.env.APPDATA ?? (profile ? joinForBase(profile, platform, "AppData", "Roaming") : "");

  const candidates: string[] = [];
  if (localAppData) {
    candidates.push(
      joinForBase(localAppData, platform, "agy", "bin", "agy.exe"),
      joinForBase(localAppData, platform, "agy", "bin", "agy.cmd"),
      joinForBase(localAppData, platform, "Programs", "agy", "agy.exe"),
    );
  }
  if (profile) {
    candidates.push(
      joinForBase(profile, platform, ".local", "bin", "agy.exe"),
      joinForBase(profile, platform, ".local", "bin", "agy.cmd"),
    );
  }
  if (appData) {
    candidates.push(joinForBase(appData, platform, "npm", "agy.cmd"));
  }
  for (const c of candidates) {
    if (exists(c)) return withVersion(wrapWinBatchCmd(c, platform), runVersion);
  }
  throw new AgyNotFoundError();
}
