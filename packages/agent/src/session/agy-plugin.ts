import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { selfCommand } from "../self-command";

export const AGY_BRIDGE_PLUGIN_NAME = "claudedock-bridge";

export const AGY_HOOK_EVENTS = [
  "SessionStart",
  "PreInvocation",
  "PreToolUse",
  "PostToolUse",
  "PostInvocation",
  "Stop",
] as const;

export type AgyHookEvent = (typeof AGY_HOOK_EVENTS)[number];

export function agyBridgePluginDir(userHome = homedir()): string {
  return join(userHome, ".gemini", "config", "plugins", AGY_BRIDGE_PLUGIN_NAME);
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function writeIfChanged(filePath: string, content: string, mode?: number): void {
  try {
    if (existsSync(filePath) && readFileSync(filePath, "utf8") === content) return;
  } catch { /* rewrite */ }
  writeFileSync(filePath, content, "utf8");
  if (mode !== undefined && process.platform !== "win32") {
    try { chmodSync(filePath, mode); } catch { /* ignore */ }
  }
}

export function buildAgyHooksJson(platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const runner = (event: AgyHookEvent) => (platform === "win32" ? `hook.cmd ${event}` : `./hook.sh ${event}`);
  return {
    [AGY_BRIDGE_PLUGIN_NAME]: {
      SessionStart: [{ type: "command", command: runner("SessionStart"), timeout: 10 }],
      PreInvocation: [{ type: "command", command: runner("PreInvocation"), timeout: 10 }],
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: runner("PreToolUse"), timeout: 10 }] }],
      PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: runner("PostToolUse"), timeout: 10 }] }],
      PostInvocation: [{ type: "command", command: runner("PostInvocation"), timeout: 10 }],
      Stop: [{ type: "command", command: runner("Stop"), timeout: 10 }],
    },
  };
}

export function buildAgyHookScriptSh(selfCmd: string[]): string {
  const fallback = selfCmd.map(shQuote).join(" ");
  return [
    "#!/usr/bin/env bash",
    'EVENT="${1:-}"',
    'if [ -z "${CLAUDEDOCK_HOOK_URL:-}" ]; then',
    '  if [ "$EVENT" = "PreToolUse" ]; then',
    '    echo \'{"decision":"ask"}\'',
    "  else",
    '    echo "{}"',
    "  fi",
    "  exit 0",
    "fi",
    'if [ -n "${CLAUDEDOCK_BIN:-}" ]; then',
    '  exec "$CLAUDEDOCK_BIN" hook-forward --engine agy --event "$EVENT" --url "${CLAUDEDOCK_HOOK_URL}/${EVENT}"',
    "fi",
    `exec ${fallback} hook-forward --engine agy --event "$EVENT" --url "\${CLAUDEDOCK_HOOK_URL}/\${EVENT}"`,
    "",
  ].join("\n");
}

export function buildAgyHookScriptCmd(selfCmd: string[]): string {
  const fallback = selfCmd.map((p) => `"${p.replace(/"/g, '\\"')}"`).join(" ");
  return [
    "@echo off",
    "set EVENT=%~1",
    'if "%CLAUDEDOCK_HOOK_URL%"=="" (',
    '  if "%EVENT%"=="PreToolUse" (',
    '    echo {"decision":"ask"}',
    "  ) else (",
    "    echo {}",
    "  )",
    "  exit /b 0",
    ")",
    'if not "%CLAUDEDOCK_BIN%"=="" (',
    '  "%CLAUDEDOCK_BIN%" hook-forward --engine agy --event "%EVENT%" --url "%CLAUDEDOCK_HOOK_URL%/%EVENT%"',
    "  exit /b %ERRORLEVEL%",
    ")",
    `${fallback} hook-forward --engine agy --event "%EVENT%" --url "%CLAUDEDOCK_HOOK_URL%/%EVENT%"`,
    "",
  ].join("\r\n");
}

export function buildAgyMcpConfig(selfCmd: string[]): Record<string, unknown> {
  return {
    mcpServers: {
      claudedock: {
        command: selfCmd[0]!,
        args: [...selfCmd.slice(1), "mcp-bridge", "--from-env"],
      },
    },
  };
}

export interface AgyBridgePlugin {
  dir: string;
  pluginJsonPath: string;
  hooksJsonPath: string;
  mcpConfigPath: string;
}

/**
 * 安装或刷新全局 Antigravity CLI 桥接插件（~/.gemini/config/plugins/claudedock-bridge/）。
 * 非 claude-dock 启动的普通 agy 会话因缺少 CLAUDEDOCK_HOOK_URL / CLAUDEDOCK_SESSION_ID 环境变量，
 * 钩子直接返回 {}、MCP 返回空工具列表，对日常 agy 使用零干扰。
 */
export function ensureAgyBridgePlugin(opts: {
  selfCmd?: string[];
  userHome?: string;
  platform?: NodeJS.Platform;
} = {}): AgyBridgePlugin {
  const platform = opts.platform ?? process.platform;
  const cmd = opts.selfCmd ?? selfCommand();
  const dir = agyBridgePluginDir(opts.userHome);
  mkdirSync(dir, { recursive: true });

  const pluginJsonPath = join(dir, "plugin.json");
  const hooksJsonPath = join(dir, "hooks.json");
  const mcpConfigPath = join(dir, "mcp_config.json");

  writeIfChanged(pluginJsonPath, JSON.stringify({ name: AGY_BRIDGE_PLUGIN_NAME }, null, 2) + "\n");
  writeIfChanged(hooksJsonPath, JSON.stringify(buildAgyHooksJson(platform), null, 2) + "\n");
  writeIfChanged(mcpConfigPath, JSON.stringify(buildAgyMcpConfig(cmd), null, 2) + "\n");

  if (platform === "win32") {
    writeIfChanged(join(dir, "hook.cmd"), buildAgyHookScriptCmd(cmd));
  } else {
    writeIfChanged(join(dir, "hook.sh"), buildAgyHookScriptSh(cmd), 0o755);
  }

  return { dir, pluginJsonPath, hooksJsonPath, mcpConfigPath };
}
