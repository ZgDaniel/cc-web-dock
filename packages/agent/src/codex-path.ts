import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { wrapWinBatchCmd } from "./agy-path";
import { getEnv } from "./env";
import { runHidden } from "./proc";

export const CODEX_INSTALL_HINT = "npm i -g @openai/codex";

export class CodexNotFoundError extends Error {
  readonly code = "codex_not_found";
  readonly installHint = CODEX_INSTALL_HINT;
  constructor() {
    super(`codex_not_found: OpenAI Codex CLI (codex) not found. Install: ${CODEX_INSTALL_HINT}`);
    this.name = "CodexNotFoundError";
  }
}

export interface CodexPathDeps {
  codexCmd?: string[];
  configCodexPath?: string;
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

function joinForBase(base: string, platform: NodeJS.Platform, ...parts: string[]): string {
  if (platform === "win32" && (/^[A-Za-z]:[\\/]/.test(base) || base.includes("\\"))) {
    return win32Path.join(base, ...parts);
  }
  return join(base, ...parts);
}

/** 从 where("codex") 多条候选中优先选 .exe，其次 .cmd/.bat，避免误选 npm 生成的无后缀 bash shim */
function pickWindowsWhereHit(hits: string[]): string | undefined {
  if (!hits.length) return undefined;
  const exe = hits.find((h) => /\.exe$/i.test(h));
  if (exe) return exe;
  const batch = hits.find((h) => /\.(cmd|bat)$/i.test(h));
  if (batch) return batch;
  return hits[0];
}

/** 解析顺序：CLAUDEDOCK_CODEX_CMD > config.codexPath > PATH（codex）> 平台常见安装目录 */
export function resolveCodex(deps: CodexPathDeps = {}): { cmd: string[]; version?: string } {
  const platform = deps.platform ?? process.platform;
  const where = deps.where ?? ((n: string) => defaultWhere(n, platform));
  const exists = deps.exists ?? existsSync;
  const runVersion = deps.runVersion ?? defaultRunVersion;
  const envCmd = deps.codexCmd ?? getEnv().codexCmd;
  if (envCmd && envCmd.length > 0) return withVersion([...envCmd], runVersion);
  if (deps.configCodexPath && deps.configCodexPath.trim()) {
    return withVersion(wrapWinBatchCmd(deps.configCodexPath.trim(), platform), runVersion);
  }

  if (platform !== "win32") {
    const hits = where("codex");
    if (hits[0]) return withVersion([hits[0]], runVersion);
    const home = deps.userProfile ?? process.env.HOME ?? homedir();
    const candidates = [
      ...(home ? [join(home, ".local", "bin", "codex"), join(home, ".npm-global", "bin", "codex")] : []),
      "/usr/local/bin/codex",
      "/usr/bin/codex",
    ];
    for (const c of candidates) if (exists(c)) return withVersion([c], runVersion);
    throw new CodexNotFoundError();
  }

  for (const name of ["codex.exe", "codex.cmd"]) {
    const hits = where(name);
    if (hits[0]) return withVersion(wrapWinBatchCmd(hits[0], platform), runVersion);
  }
  const genericHit = pickWindowsWhereHit(where("codex"));
  if (genericHit) return withVersion(wrapWinBatchCmd(genericHit, platform), runVersion);

  const profile = deps.userProfile ?? process.env.USERPROFILE ?? "";
  const localAppData = deps.localAppData ?? process.env.LOCALAPPDATA ?? (profile ? joinForBase(profile, platform, "AppData", "Local") : "");
  const appData = deps.appData ?? process.env.APPDATA ?? (profile ? joinForBase(profile, platform, "AppData", "Roaming") : "");

  const candidates: string[] = [];
  if (localAppData) {
    candidates.push(
      joinForBase(localAppData, platform, "codex", "bin", "codex.exe"),
      joinForBase(localAppData, platform, "codex", "bin", "codex.cmd"),
      joinForBase(localAppData, platform, "Programs", "codex", "codex.exe"),
    );
  }
  if (profile) {
    candidates.push(
      joinForBase(profile, platform, ".local", "bin", "codex.exe"),
      joinForBase(profile, platform, ".local", "bin", "codex.cmd"),
    );
  }
  if (appData) {
    candidates.push(joinForBase(appData, platform, "npm", "codex.cmd"));
  }
  for (const c of candidates) {
    if (exists(c)) return withVersion(wrapWinBatchCmd(c, platform), runVersion);
  }
  throw new CodexNotFoundError();
}
