import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

/** 解析顺序：CLAUDEDOCK_AGY_CMD > config.agyPath > PATH（agy）> ~/.local/bin/agy 等常见路径 */
export function resolveAgy(deps: AgyPathDeps = {}): { cmd: string[]; version?: string } {
  const platform = deps.platform ?? process.platform;
  const where = deps.where ?? ((n: string) => defaultWhere(n, platform));
  const exists = deps.exists ?? existsSync;
  const runVersion = deps.runVersion ?? defaultRunVersion;
  const envCmd = deps.agyCmd ?? getEnv().agyCmd;
  if (envCmd && envCmd.length > 0) return withVersion([...envCmd], runVersion);
  if (deps.configAgyPath && deps.configAgyPath.trim()) return withVersion([deps.configAgyPath.trim()], runVersion);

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
    if (hits[0]) return withVersion([hits[0]], runVersion);
  }
  const profile = deps.userProfile ?? process.env.USERPROFILE ?? "";
  if (profile) {
    for (const c of [join(profile, ".local", "bin", "agy.exe"), join(profile, ".local", "bin", "agy.cmd")]) {
      if (exists(c)) return withVersion([c], runVersion);
    }
  }
  throw new AgyNotFoundError();
}
