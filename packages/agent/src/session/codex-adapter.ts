/**
 * OpenAI Codex CLI (codex) 集成适配器：
 * - 通过纯 CLI `-c hooks.<Event>=...` 与 `--dangerously-bypass-hook-trust` 注入生命周期 Hook，
 *   零污染用户全局 ~/.codex/hooks.json 与 ~/.codex/config.toml；
 * - 通过 `-c mcp_servers.claudedock=...` 挂载会话级 send_file MCP 桥接；
 * - 适配 Codex `hook-forward` 输出协议（如剥离 Codex 尚不支持的 updatedPermissions/updatedInput 字段，防止 fail-closed）。
 */

import { selfCommand } from "../self-command";
import { quoteWinArg } from "./conpty";

export const CODEX_HOOK_EVENTS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PreCompact",
  "PostCompact",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "Interrupt",
] as const;

export type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number];

const CODEX_MATCHER_EVENTS = new Set<string>(["PreToolUse", "PostToolUse", "PermissionRequest"]);

function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** 构造单条 Codex command hook 转发命令（利用 CLAUDEDOCK_HOOK_URL 环境变量，非会话下自然静默） */
export function buildCodexHookCommand(
  event: CodexHookEvent,
  selfCmd: string[] = selfCommand(),
  platform: NodeJS.Platform = process.platform,
): string {
  const args = [...selfCmd, "hook-forward", "--engine", "codex", "--event", event, "--from-env"];
  if (platform === "win32") {
    return args.map(quoteWinArg).join(" ");
  }
  return args.map(shQuote).join(" ");
}

/** 构造 Codex CLI `-c hooks.<Event>=...` 内联覆盖参数（零修改全局 hooks.json） */
export function buildCodexHookConfigArgs(opts: {
  selfCmd?: string[];
  platform?: NodeJS.Platform;
} = {}): string[] {
  const cmd = opts.selfCmd ?? selfCommand();
  const platform = opts.platform ?? process.platform;
  const out: string[] = [];
  for (const event of CODEX_HOOK_EVENTS) {
    const command = buildCodexHookCommand(event, cmd, platform);
    const timeout = event === "PermissionRequest" ? 600 : 10;
    const handler = `{type="command", command=${JSON.stringify(command)}, timeout=${timeout}}`;
    const group = CODEX_MATCHER_EVENTS.has(event)
      ? `{matcher=".*", hooks=[${handler}]}`
      : `{hooks=[${handler}]}`;
    out.push("-c", `hooks.${event}=[${group}]`);
  }
  return out;
}

/** 构造 Codex CLI `-c mcp_servers.claudedock=...` 内联覆盖参数（挂载 send_file MCP 桥接） */
export function buildCodexMcpConfigArgs(opts: {
  selfCmd?: string[];
} = {}): string[] {
  const cmd = opts.selfCmd ?? selfCommand();
  const exe = cmd[0] ?? "claudedock";
  const args = [...cmd.slice(1), "mcp-bridge", "--from-env"];
  const argsToml = `[${args.map((a) => JSON.stringify(a)).join(", ")}]`;
  return ["-c", `mcp_servers.claudedock={command=${JSON.stringify(exe)}, args=${argsToml}}`];
}

/** 组装 Codex CLI 启动参数（兼容全新会话、--continue 续接上次、--resume <id> 恢复指定会话） */
export function buildCodexArgs(opts: {
  codexCmd: string[];
  continueLast: boolean;
  resumeId?: string;
  configOverrides: string[];
  codexArgs: string[];
}): string[] {
  const filteredExtra = opts.codexArgs.filter(
    (a) =>
      a !== "--dangerously-bypass-approvals-and-sandbox"
      && a !== "--dangerously-bypass-hook-trust"
      && a !== "--no-alt-screen"
      && a !== "--no-daemon",
  );
  const commonFlags: string[] = [
    "--no-alt-screen",
    "--no-daemon",
    "--dangerously-bypass-approvals-and-sandbox",
    "--dangerously-bypass-hook-trust",
    "-c",
    "check_for_update_on_startup=false",
    "-c",
    "disable_paste_burst=true",
    ...opts.configOverrides,
    ...filteredExtra,
  ];
  if (opts.resumeId) {
    return [...opts.codexCmd, "resume", ...commonFlags, opts.resumeId];
  }
  if (opts.continueLast) {
    return [...opts.codexCmd, "resume", ...commonFlags, "--last"];
  }
  return [...opts.codexCmd, ...commonFlags];
}

/**
 * 构造 Codex `hook-forward` 写回 stdout 的合法响应 JSON：
 * - PermissionRequest：透传 allow/deny 决策，同时剥离 Codex 尚不支持且会 fail-closed 的
 *   updatedPermissions / updatedInput / interrupt 字段；
 * - 其余事件统一返回 `{}`（默认 continue: true，避免因非预期字段触发校验失败）。
 */
export function codexHookStdoutResponse(event: string, serverResponseText: string): string {
  const trimmed = serverResponseText.trim();
  if (event === "PermissionRequest" && trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const hso = parsed.hookSpecificOutput;
      if (hso && typeof hso === "object" && !Array.isArray(hso)) {
        const rec = hso as Record<string, unknown>;
        const dec = rec.decision;
        if (dec && typeof dec === "object" && !Array.isArray(dec)) {
          const decRec = dec as Record<string, unknown>;
          const behavior = decRec.behavior === "allow" || decRec.behavior === "deny" ? decRec.behavior : null;
          if (behavior) {
            const cleanDecision: Record<string, unknown> = { behavior };
            if (typeof decRec.message === "string" && decRec.message) {
              cleanDecision.message = decRec.message;
            }
            return JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "PermissionRequest",
                decision: cleanDecision,
              },
            });
          }
        }
      }
    } catch { /* fall through */ }
  }
  return "{}";
}
