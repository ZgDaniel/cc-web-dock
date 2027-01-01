/**
 * Antigravity CLI (agy) Hook 协议适配器：
 * 将 agy 的 camelCase Hook 载荷（SessionStart / PreInvocation / PreToolUse / PostToolUse / PostInvocation / Stop）
 * 转换为 BlockEngine 统一的内部事件格式。
 */

import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { unwrapAgyArgs } from "./tool-format";

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/**
 * 统一优先使用同目录下的 transcript_full.jsonl（与 resume-check 保持一致）：
 * - 避免 compact transcript.jsonl 截断长助手回复（truncated_fields: ["content"]）；
 * - 避免唤醒冷会话时已绑定 transcript_full.jsonl，随后首个 hook 传入 transcript.jsonl
 *   导致 JsonlReader 被重建并从 offset=0 重复回放全部历史。
 */
export function resolveAgyTranscriptPath(rawPath: string | undefined): string | undefined {
  if (!rawPath) return undefined;
  if (basename(rawPath) === "transcript.jsonl") {
    const full = join(dirname(rawPath), "transcript_full.jsonl");
    if (existsSync(full)) return full;
  }
  return rawPath;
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
  /** 网页端提交 /clear 立即清屏后登记，待下一轮新对话 SessionStart 到达时平顺衔接，不重复清屏也不误判为 resume */
  private clearedPendingSessionStart = false;

  constructor(opts: { continueLast?: boolean; initialRootConvId?: string } = {}) {
    this.continueLast = Boolean(opts.continueLast);
    if (opts.initialRootConvId) this.lastRootConvId = opts.initialRootConvId;
  }

  /** 网页端提交 /clear 后登记：重置去重状态，使下一轮新对话的 SessionStart 按普通 startup 接入 */
  noteLocalClear(): void {
    this.clearedPendingSessionStart = true;
    this.lastRawUserInput = "";
  }

  translate(event: string, rawBody: Record<string, unknown>): TranslatedHookEvent[] {
    const convId = str(rawBody.conversationId);
    const rootConvId = str(rawBody.rootConversationId) ?? convId;
    const isSubagent = Boolean(convId && rootConvId && convId !== rootConvId);
    const resolvedTranscript = !isSubagent ? resolveAgyTranscriptPath(str(rawBody.transcriptPath)) : undefined;
    const common: Record<string, unknown> = {
      ...(rootConvId ? { session_id: rootConvId } : {}),
      // 严禁把子代理自己的 transcriptPath / model 透传给主会话，否则会劫持主会话 JsonlReader 导致子代理对话混入主时间线
      ...(resolvedTranscript ? { transcript_path: resolvedTranscript } : {}),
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
        if (this.clearedPendingSessionStart) {
          source = "startup";
          this.clearedPendingSessionStart = false;
          this.lastRawUserInput = "";
        } else if (rootConvId && this.lastRootConvId && rootConvId !== this.lastRootConvId) {
          source = "clear";
          this.lastRawUserInput = "";
        } else if (!this.started) {
          source = this.continueLast ? "resume" : "startup";
        } else {
          source = "startup";
        }
        this.started = true;
        if (rootConvId) this.lastRootConvId = rootConvId;
        return [{ event: "SessionStart", body: { ...common, source } }];
      }

      case "PreInvocation": {
        if (isSubagent) return [];
        const rawInput = str(rawBody.lastUserInput);
        if (rootConvId && !this.lastRootConvId) this.lastRootConvId = rootConvId;
        if (rawInput && rawInput !== this.lastRawUserInput) {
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

/** 构造 agy hook-forward 需写回 stdout 的合法响应 JSON（PreToolUse 缺省用 allow 透传，交由 agy 自身权限策略处理，不强制弹窗） */
export function agyHookStdoutResponse(event: string, serverResponseText: string): string {
  const trimmed = serverResponseText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (event === "PreToolUse") {
        if (typeof parsed.decision === "string" && parsed.decision) return JSON.stringify(parsed);
        return JSON.stringify({ decision: "allow" });
      }
      if (event === "Stop") {
        if (typeof parsed.decision === "string" && parsed.decision) return JSON.stringify(parsed);
        return JSON.stringify({ decision: "stop" });
      }
      return JSON.stringify(parsed);
    } catch { /* fall through */ }
  }
  if (event === "PreToolUse") return JSON.stringify({ decision: "allow" });
  if (event === "Stop") return JSON.stringify({ decision: "stop" });
  return "{}";
}
