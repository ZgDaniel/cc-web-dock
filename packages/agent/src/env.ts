import type { LogLevel } from "./log";

export interface DockEnv {
  home?: string;
  claudeCmd?: string[];
  agyCmd?: string[];
  codexCmd?: string[];
  launcher?: string;
  startupDir?: string;
  logLevel: LogLevel;
}
function parseCmdJson(raw: string | undefined): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const p: unknown = JSON.parse(raw);
    if (Array.isArray(p) && p.every((x) => typeof x === "string") && p.length > 0) return p as string[];
  } catch { /* ignore */ }
  return undefined;
}
export function getEnv(source: Record<string, string | undefined> = process.env): DockEnv {
  const claudeCmd = parseCmdJson(source.CLAUDEDOCK_CLAUDE_CMD);
  const agyCmd = parseCmdJson(source.CLAUDEDOCK_AGY_CMD);
  const codexCmd = parseCmdJson(source.CLAUDEDOCK_CODEX_CMD);
  const lvl = source.CLAUDEDOCK_LOG_LEVEL;
  const logLevel: LogLevel = lvl === "debug" || lvl === "warn" || lvl === "error" ? lvl : "info";
  return {
    home: source.CLAUDEDOCK_HOME || undefined,
    claudeCmd,
    agyCmd,
    codexCmd,
    launcher: source.CLAUDEDOCK_LAUNCHER || undefined,
    startupDir: source.CLAUDEDOCK_STARTUP_DIR || undefined,
    logLevel,
  };
}
export function claudeCmdOverride(source: Record<string, string | undefined> = process.env): string[] | undefined {
  return getEnv(source).claudeCmd;
}
export function agyCmdOverride(source: Record<string, string | undefined> = process.env): string[] | undefined {
  return getEnv(source).agyCmd;
}
export function codexCmdOverride(source: Record<string, string | undefined> = process.env): string[] | undefined {
  return getEnv(source).codexCmd;
}

/** 按大小写不敏感方式删除环境变量（兼容 Windows 环境变量键名大小写不敏感特性） */
export function deleteEnvCaseInsensitive(env: Record<string, string | undefined>, names: readonly string[]): void {
  const targets = new Set(names.map((n) => n.toUpperCase()));
  for (const k of Object.keys(env)) {
    if (targets.has(k.toUpperCase())) delete env[k];
  }
}
