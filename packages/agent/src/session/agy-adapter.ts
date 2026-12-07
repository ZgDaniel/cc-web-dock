/**
 * Antigravity CLI (agy) Hook 协议适配器：
 * 将 agy 的 camelCase Hook 载荷（SessionStart / PreInvocation / PreToolUse / PostToolUse / PostInvocation / Stop）
 * 转换为 BlockEngine 统一的内部事件格式。
 */

import { unwrapAgyArgs } from "./tool-format";

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** 剥离 agy transcript/hook 中包裹用户提问的 <USER_REQUEST> 与附加元信息标签 */
export function extractAgyUserText(raw: string): string {
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (m && m[1] !== undefined) return m[1].trim();
  return raw.trim();
}

export interface TranslatedHookEvent {
  event: string;
  body: Record<string, unknown>;
}

export class AgyHookAdapter {
  private continueLast: boolean;
  private started = false;
  private lastRootConvId = "";
  /** 记录上一轮原始 lastUserInput（含 agy 时间戳元数据），防止子代理/后台任务唤醒主会话时重复生成用户气泡 */
  private lastRawUserInput = "";

  constructor(opts: { continueLast?: boolean } = {}) {
    this.continueLast = Boolean(opts.continueLast);
  }

  translate(event: string, rawBody: Record<string, unknown>): TranslatedHookEvent[] {
    const convId = str(rawBody.conversationId);
    const rootConvId = str(rawBody.rootConversationId) ?? convId;
    const isSubagent = Boolean(convId && rootConvId && convId !== rootConvId);
    const common: Record<string, unknown> = {
      ...(rootConvId ? { session_id: rootConvId } : {}),
      // 严禁把子代理自己的 transcriptPath / model 透传给主会话，否则会劫持主会话 JsonlReader 导致子代理对话混入主时间线
      ...(!isSubagent && str(rawBody.transcriptPath) ? { transcript_path: str(rawBody.transcriptPath) } : {}),
      ...(!isSubagent && str(rawBody.modelName) ? { model: str(rawBody.modelName) } : {}),
      ...(str(rawBody.cwd) ? { cwd: str(rawBody.cwd) } : {}),
      ...(isSubagent && convId ? { agent_id: convId } : {}),
    };

    switch (event) {
      case "SessionStart": {
        if (isSubagent) {
          return [{ event: "SubagentStart", body: { ...common, agent_id: convId } }];
        }
        let source: "startup" | "resume" | "clear";
        if (!this.started) {
          source = this.continueLast ? "resume" : "startup";
        } else if (rootConvId && this.lastRootConvId && rootConvId !== this.lastRootConvId) {
          source = "clear";
        } else {
          source = "startup";
        }
        this.started = true;
        if (rootConvId) this.lastRootConvId = rootConvId;
        return [{ event: "SessionStart", body: { ...common, source } }];
      }

      case "PreInvocation": {
        if (isSubagent) return [];
        const invocationNum = typeof rawBody.invocationNum === "number" ? rawBody.invocationNum : 0;
        const rawInput = str(rawBody.lastUserInput);
        if (invocationNum === 0 && rawInput && rawInput !== this.lastRawUserInput) {
          this.lastRawUserInput = rawInput;
          const prompt = extractAgyUserText(rawInput);
          if (prompt) {
            return [{ event: "UserPromptSubmit", body: { ...common, prompt } }];
          }
        }
        return [];
      }

      case "PreToolUse": {
        const tc = isRec(rawBody.toolCall) ? rawBody.toolCall : {};
        const toolName = str(tc.name) ?? "unknown";
        const toolUseId = str(tc.id) ?? (typeof rawBody.stepIdx === "number" ? `step-${rawBody.stepIdx}` : undefined);
        const toolInput = unwrapAgyArgs(tc.args);
        return [{
          event: "PreToolUse",
          body: {
            ...common,
            ...(toolUseId ? { tool_use_id: toolUseId } : {}),
            tool_name: toolName,
            tool_input: toolInput,
          },
        }];
      }

      case "PostToolUse": {
        const tc = isRec(rawBody.toolCall) ? rawBody.toolCall : {};
        const toolName = str(tc.name) ?? "unknown";
        const toolUseId = str(tc.id) ?? (typeof rawBody.stepIdx === "number" ? `step-${rawBody.stepIdx}` : undefined);
        const toolInput = unwrapAgyArgs(tc.args);
        const err = str(rawBody.error);
        if (err) {
          return [{
            event: "PostToolUseFailure",
            body: {
              ...common,
              ...(toolUseId ? { tool_use_id: toolUseId } : {}),
              tool_name: toolName,
              tool_input: toolInput,
              error: err,
            },
          }];
        }
        return [{
          event: "PostToolUse",
          body: {
            ...common,
            ...(toolUseId ? { tool_use_id: toolUseId } : {}),
            tool_name: toolName,
            tool_input: toolInput,
            tool_response: rawBody.result ?? "",
          },
        }];
      }

      case "PostInvocation": {
        // 触发一次空事件后的 JSONL 补读（由 host 侧调用 readJsonlNow）
        return [];
      }

      case "Stop": {
        if (isSubagent) {
          return [{ event: "SubagentStop", body: { ...common, agent_id: convId } }];
        }
        const reason = str(rawBody.terminationReason);
        const err = str(rawBody.error);
        if (reason === "ERROR" && err) {
          return [{ event: "StopFailure", body: { ...common, error: err } }];
        }
        return [{ event: "Stop", body: { ...common, last_assistant_message: "" } }];
      }

      default:
        return [];
    }
  }
}

/** 构造 agy hook-forward 需写回 stdout 的合法响应 JSON（PreToolUse 缺省用 ask 遵循 CLI 自身权限策略，不误拦） */
export function agyHookStdoutResponse(event: string, serverResponseText: string): string {
  const trimmed = serverResponseText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (event === "PreToolUse") {
        if (typeof parsed.decision === "string" && parsed.decision) return JSON.stringify(parsed);
        return JSON.stringify({ decision: "ask" });
      }
      if (event === "Stop") {
        if (typeof parsed.decision === "string" && parsed.decision) return JSON.stringify(parsed);
        return JSON.stringify({ decision: "stop" });
      }
      return JSON.stringify(parsed);
    } catch { /* fall through */ }
  }
  if (event === "PreToolUse") return JSON.stringify({ decision: "ask" });
  if (event === "Stop") return JSON.stringify({ decision: "stop" });
  return "{}";
}
