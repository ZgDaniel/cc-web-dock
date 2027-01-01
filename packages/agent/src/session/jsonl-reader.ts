import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { extractAgyUserText } from "./agy-adapter";

export interface AssistantText { messageId: string; text: string }
export interface CommandRecord { name: string; args?: string; output?: string }
/** 思考摘要（thinking 内容块；key 区分同一消息中的多段） */
export interface ThinkingText { key: string; messageId: string; text: string }
/** order：文字与思考摘要按文件中的先后（索引分别指向 assistantTexts / thinking），用于正确排序 */
export interface JsonlReadResult { assistantTexts: AssistantText[]; commands: CommandRecord[]; thinking: ThinkingText[]; order: Array<{ kind: "text" | "thinking"; index: number }> }
export interface HistoryItem { kind: "user" | "assistant"; text: string; messageId?: string }

function isRec(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }

export function parseCommandContent(content: string): CommandRecord | null {
  const nameM = content.match(/<command-name>([^<]*)<\/command-name>/);
  if (!nameM) return null;
  const argsM = content.match(/<command-args>([\s\S]*?)<\/command-args>/);
  const outM = content.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
  return { name: nameM[1]!.trim(), ...(argsM && argsM[1]!.trim() ? { args: argsM[1]!.trim() } : {}), ...(outM ? { output: outM[1]! } : {}) };
}

export class JsonlReader {
  readonly path: string;
  private offset = 0;
  /** 不完整的最后一行，以字节保存 */
  private partial: Buffer = Buffer.alloc(0);
  parseErrors = 0;
  /** 最近一次读取的字节数（只读新增部分，P17-S4） */
  lastReadBytes = 0;
  /** Claude 原生写入的会话摘要/自定义标题（与 /resume 显示一致） */
  sessionSummary: string | undefined;
  /** 最近一步读取到的上下文已用 token 数（input + cache_read + cache_creation） */
  lastContextTokens: number | undefined;
  /** 最近一步读取到的模型上下文窗口上限（如 Codex rollout 中的 model_context_window） */
  lastContextWindow: number | undefined;
  /** 最近一步读取到的模型名 */
  lastModel: string | undefined;
  private emittedThinking = new Set<string>();
  private emitted = new Map<string, string>();
  private commandCount = 0;
  private agyFallbackSeq = 0;
  private codexMsgSeq = 0;
  private codexReasonSeq = 0;
  private lastCodexAssistantText = "";
  constructor(path: string) { this.path = path; }
  get currentOffset(): number { return this.offset; }
  reset(): void {
    this.offset = 0; this.partial = Buffer.alloc(0); this.emitted.clear();
    this.agyFallbackSeq = 0; this.codexMsgSeq = 0; this.codexReasonSeq = 0; this.lastCodexAssistantText = "";
  }
  /** 同对话从 compact transcript.jsonl 升级到 transcript_full.jsonl 时继承已去重状态，避免重复回放历史块 */
  carryOverFrom(prev: JsonlReader): void {
    for (const k of prev.emittedThinking) this.emittedThinking.add(k);
    for (const [k, v] of prev.emitted) this.emitted.set(k, v);
    if (!this.sessionSummary && prev.sessionSummary) this.sessionSummary = prev.sessionSummary;
    if (this.lastContextTokens === undefined && prev.lastContextTokens !== undefined) this.lastContextTokens = prev.lastContextTokens;
    if (this.lastContextWindow === undefined && prev.lastContextWindow !== undefined) this.lastContextWindow = prev.lastContextWindow;
    if (!this.lastModel && prev.lastModel) this.lastModel = prev.lastModel;
  }

  readNew(): JsonlReadResult {
    const out: JsonlReadResult = { assistantTexts: [], commands: [], thinking: [], order: [] };
    this.lastReadBytes = 0;
    if (!this.path || !existsSync(this.path)) return out;
    let chunk: Buffer;
    let fd: number;
    try { fd = openSync(this.path, "r"); } catch { return out; }
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) { this.offset = 0; this.partial = Buffer.alloc(0); this.emitted.clear(); }
      if (size === this.offset) return out;
      // 只读新增字节（P17-S4）
      const len = size - this.offset;
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const n = readSync(fd, buf, got, len - got, this.offset + got);
        if (n <= 0) break;
        got += n;
      }
      this.offset += got;
      this.lastReadBytes = got;
      chunk = this.partial.length ? Buffer.concat([this.partial, buf.subarray(0, got)]) : buf.subarray(0, got);
    } catch { return out; } finally { try { closeSync(fd); } catch { /* ignore */ } }
    // 按换行字节切分；最后一段不完整时以字节形式留到下次，避免多字节字符被截断
    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0x0a) { lines.push(chunk.subarray(start, i).toString("utf8")); start = i + 1; }
    }
    this.partial = Buffer.from(chunk.subarray(start));
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      let obj: unknown;
      try { obj = JSON.parse(t); } catch { this.parseErrors++; continue; }
      if (!isRec(obj)) continue;
      if ((obj.type === "summary" || obj.type === "SUMMARY") && typeof obj.summary === "string" && obj.summary.trim()) {
        this.sessionSummary = obj.summary.trim();
        continue;
      }
      if ((obj.type === "custom-title" || obj.type === "CONVERSATION_TITLE") && typeof (obj.customTitle ?? obj.title) === "string" && String(obj.customTitle ?? obj.title).trim()) {
        this.sessionSummary = String(obj.customTitle ?? obj.title).trim();
        continue;
      }
      if (obj.isSidechain === true) continue;
      if (obj.type === "assistant") {
        const msg = isRec(obj.message) ? obj.message : null;
        if (!msg) continue;
        if (typeof msg.model === "string" && msg.model.trim()) this.lastModel = msg.model.trim();
        const usage = isRec(msg.usage) ? msg.usage : null;
        if (usage) {
          const inp = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
          const cc = typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0;
          const cr = typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
          const total = inp + cc + cr;
          if (total > 0) this.lastContextTokens = total;
        }
        const mid = typeof msg.id === "string" && msg.id ? msg.id : (typeof obj.uuid === "string" ? obj.uuid : "");
        if (!mid) continue;
        const content = Array.isArray(msg.content) ? msg.content : [];
        // P18-S11：思考摘要（命令行版以"… · summary"显示）。每个 JSONL 行是一个内容块，用 uuid / apiBlockIndex 区分
        content.forEach((c, idx) => {
          if (!isRec(c) || c.type !== "thinking" || typeof c.thinking !== "string" || !c.thinking.trim()) return;
          const key = `${mid}:${typeof obj.apiBlockIndex === "number" ? obj.apiBlockIndex : (typeof obj.uuid === "string" ? obj.uuid : "")}:${idx}`;
          if (this.emittedThinking.has(key)) return;
          this.emittedThinking.add(key);
          out.order.push({ kind: "thinking", index: out.thinking.length });
          out.thinking.push({ key, messageId: mid, text: c.thinking.trim() });
        });
        const parts: string[] = [];
        for (const c of content) if (isRec(c) && c.type === "text" && typeof c.text === "string") parts.push(c.text);
        if (!parts.length) continue;
        const joined = parts.join("");
        const prev = this.emitted.get(mid);
        if (prev === joined) continue;
        // 同一 messageId 多行时拼接增量：若新文本以旧为前缀直接用新，否则拼接
        const full = prev === undefined ? joined : (joined.startsWith(prev) ? joined : prev + joined);
        this.emitted.set(mid, full);
        out.order.push({ kind: "text", index: out.assistantTexts.length });
        out.assistantTexts.push({ messageId: mid, text: full });
      } else if (obj.type === "PLANNER_RESPONSE") {
        // Antigravity CLI (agy) transcript_full.jsonl / transcript.jsonl 格式
        const modelStr = typeof obj.model === "string" ? obj.model : (typeof obj.modelName === "string" ? obj.modelName : "");
        if (modelStr.trim()) this.lastModel = modelStr.trim();
        const usageRec = isRec(obj.usage) ? obj.usage : null;
        const inp = typeof obj.input_tokens === "number" ? obj.input_tokens
          : (typeof obj.inputTokens === "number" ? obj.inputTokens
            : (usageRec && typeof usageRec.input_tokens === "number" ? usageRec.input_tokens
              : (usageRec && typeof usageRec.inputTokens === "number" ? usageRec.inputTokens : 0)));
        const cr = typeof obj.cache_read_tokens === "number" ? obj.cache_read_tokens
          : (typeof obj.cacheReadTokens === "number" ? obj.cacheReadTokens
            : (usageRec && typeof usageRec.cache_read_tokens === "number" ? usageRec.cache_read_tokens
              : (usageRec && typeof usageRec.cacheReadTokens === "number" ? usageRec.cacheReadTokens : 0)));
        const total = inp + cr;
        if (total > 0) this.lastContextTokens = total;
        const stepIdx = typeof obj.step_index === "number"
          ? obj.step_index
          : (typeof obj.stepIdx === "number" ? obj.stepIdx : ++this.agyFallbackSeq);
        const mid = `agy-step-${stepIdx}`;
        const rawThinking = typeof obj.thinking === "string" ? obj.thinking : (typeof obj.thought === "string" ? obj.thought : "");
        if (rawThinking.trim()) {
          const key = `${mid}:thinking`;
          if (!this.emittedThinking.has(key)) {
            this.emittedThinking.add(key);
            out.order.push({ kind: "thinking", index: out.thinking.length });
            out.thinking.push({ key, messageId: mid, text: rawThinking.trim() });
          }
        }
        const rawContent = typeof obj.content === "string" ? obj.content : (typeof obj.response === "string" ? obj.response : "");
        if (rawContent.trim()) {
          const text = rawContent;
          const prev = this.emitted.get(mid);
          if (prev !== text) {
            this.emitted.set(mid, text);
            out.order.push({ kind: "text", index: out.assistantTexts.length });
            out.assistantTexts.push({ messageId: mid, text });
          }
        }
      } else if (obj.type === "turn_context" && isRec(obj.payload)) {
        // Codex CLI rollout turn_context
        const p = obj.payload;
        if (typeof p.model === "string" && p.model.trim()) this.lastModel = p.model.trim();
        if (typeof p.model_context_window === "number" && p.model_context_window > 0) {
          this.lastContextWindow = p.model_context_window;
        }
      } else if (obj.type === "event_msg" && isRec(obj.payload)) {
        // Codex CLI rollout event_msg
        const p = obj.payload;
        const pType = typeof p.type === "string" ? p.type : "";
        if (pType === "task_started") {
          if (typeof p.model_context_window === "number" && p.model_context_window > 0) {
            this.lastContextWindow = p.model_context_window;
          }
        } else if (pType === "token_count" && isRec(p.info)) {
          const info = p.info;
          if (typeof info.model_context_window === "number" && info.model_context_window > 0) {
            this.lastContextWindow = info.model_context_window;
          }
          const lastUsage = isRec(info.last_token_usage) ? info.last_token_usage : (isRec(info.total_token_usage) ? info.total_token_usage : null);
          if (lastUsage && typeof lastUsage.input_tokens === "number" && lastUsage.input_tokens > 0) {
            this.lastContextTokens = lastUsage.input_tokens;
          }
        } else if (pType === "agent_reasoning" && typeof p.text === "string" && p.text.trim()) {
          const text = p.text.trim();
          const mid = `codex-reason-${++this.codexReasonSeq}`;
          const key = `${mid}:thinking`;
          if (!this.emittedThinking.has(key)) {
            this.emittedThinking.add(key);
            out.order.push({ kind: "thinking", index: out.thinking.length });
            out.thinking.push({ key, messageId: mid, text });
          }
        } else if (pType === "agent_message" && typeof p.message === "string" && p.message.trim()) {
          const text = p.message;
          const mid = `codex-msg-${++this.codexMsgSeq}`;
          this.lastCodexAssistantText = text.trim();
          this.emitted.set(mid, text);
          out.order.push({ kind: "text", index: out.assistantTexts.length });
          out.assistantTexts.push({ messageId: mid, text });
        } else if (pType === "item_completed" && isRec(p.item)) {
          const item = p.item;
          const itemType = typeof item.type === "string" ? item.type : "";
          const itemId = typeof item.id === "string" && item.id ? item.id : "";
          if (itemType === "AgentMessage" && Array.isArray(item.content)) {
            const parts: string[] = [];
            for (const c of item.content) {
              if (isRec(c) && typeof c.text === "string") parts.push(c.text);
            }
            const text = parts.join("");
            if (text.trim() && text.trim() !== this.lastCodexAssistantText) {
              const mid = itemId ? `codex-item-${itemId}` : `codex-msg-${++this.codexMsgSeq}`;
              if (!this.emitted.has(mid)) {
                this.lastCodexAssistantText = text.trim();
                this.emitted.set(mid, text);
                out.order.push({ kind: "text", index: out.assistantTexts.length });
                out.assistantTexts.push({ messageId: mid, text });
              }
            }
          } else if (itemType === "Reasoning") {
            const sumList = Array.isArray(item.summary_text) ? item.summary_text : (Array.isArray(item.raw_content) ? item.raw_content : []);
            const text = sumList.filter((x): x is string => typeof x === "string").join("\n").trim();
            if (text) {
              const mid = itemId ? `codex-item-${itemId}` : `codex-reason-${++this.codexReasonSeq}`;
              const key = `${mid}:thinking`;
              if (!this.emittedThinking.has(key)) {
                this.emittedThinking.add(key);
                out.order.push({ kind: "thinking", index: out.thinking.length });
                out.thinking.push({ key, messageId: mid, text });
              }
            }
          }
        }
      } else if (obj.type === "user") {
        const msg = isRec(obj.message) ? obj.message : null;
        let contentStr = "";
        if (msg && typeof msg.content === "string") contentStr = msg.content;
        else if (typeof obj.content === "string") contentStr = obj.content;
        if (!contentStr || !contentStr.includes("<command-name>")) continue;
        const cmd = parseCommandContent(contentStr);
        if (cmd) { this.commandCount++; out.commands.push(cmd); }
      }
    }
    return out;
  }

  /** 从头回读历史（resume 回填用）：最近 limit 条 user/assistant 文字 */
  readHistory(limit = 50): HistoryItem[] {
    if (!this.path || !existsSync(this.path)) return [];
    let raw = "";
    try { raw = readFileSync(this.path, "utf8"); } catch { return []; }
    const items: HistoryItem[] = [];
    const seenMsg = new Set<string>();
    for (const line of raw.split("\n")) {
      const t = line.trim(); if (!t) continue;
      let obj: unknown; try { obj = JSON.parse(t); } catch { continue; }
      if (!isRec(obj)) continue;
      if ((obj.type === "summary" || obj.type === "SUMMARY") && typeof obj.summary === "string" && obj.summary.trim()) {
        this.sessionSummary = obj.summary.trim();
        continue;
      }
      if ((obj.type === "custom-title" || obj.type === "CONVERSATION_TITLE") && typeof (obj.customTitle ?? obj.title) === "string" && String(obj.customTitle ?? obj.title).trim()) {
        this.sessionSummary = String(obj.customTitle ?? obj.title).trim();
        continue;
      }
      if (obj.isSidechain === true) continue;
      if (obj.type === "assistant") {
        const msg = isRec(obj.message) ? obj.message : null; if (!msg) continue;
        if (typeof msg.model === "string" && msg.model.trim()) this.lastModel = msg.model.trim();
        const usage = isRec(msg.usage) ? msg.usage : null;
        if (usage) {
          const inp = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
          const cc = typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0;
          const cr = typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
          const total = inp + cc + cr;
          if (total > 0) this.lastContextTokens = total;
        }
        const mid = typeof msg.id === "string" ? msg.id : "";
        const content = Array.isArray(msg.content) ? msg.content : [];
        const txt = content.filter((c): c is Record<string, unknown> => isRec(c) && c.type === "text").map((c) => String(c.text ?? "")).join("");
        if (!txt || (mid && seenMsg.has(mid))) continue;
        if (mid) seenMsg.add(mid);
        items.push({ kind: "assistant", text: txt, ...(mid ? { messageId: mid } : {}) });
      } else if (obj.type === "PLANNER_RESPONSE") {
        const modelStr = typeof obj.model === "string" ? obj.model : (typeof obj.modelName === "string" ? obj.modelName : "");
        if (modelStr.trim()) this.lastModel = modelStr.trim();
        const usageRec = isRec(obj.usage) ? obj.usage : null;
        const inp = typeof obj.input_tokens === "number" ? obj.input_tokens
          : (typeof obj.inputTokens === "number" ? obj.inputTokens
            : (usageRec && typeof usageRec.input_tokens === "number" ? usageRec.input_tokens
              : (usageRec && typeof usageRec.inputTokens === "number" ? usageRec.inputTokens : 0)));
        const cr = typeof obj.cache_read_tokens === "number" ? obj.cache_read_tokens
          : (typeof obj.cacheReadTokens === "number" ? obj.cacheReadTokens
            : (usageRec && typeof usageRec.cache_read_tokens === "number" ? usageRec.cache_read_tokens
              : (usageRec && typeof usageRec.cacheReadTokens === "number" ? usageRec.cacheReadTokens : 0)));
        const total = inp + cr;
        if (total > 0) this.lastContextTokens = total;
        const stepIdx = typeof obj.step_index === "number"
          ? obj.step_index
          : (typeof obj.stepIdx === "number" ? obj.stepIdx : items.length);
        const mid = `agy-step-${stepIdx}`;
        const rawContent = typeof obj.content === "string" ? obj.content : (typeof obj.response === "string" ? obj.response : "");
        const txt = rawContent.trim();
        if (!txt || seenMsg.has(mid)) continue;
        seenMsg.add(mid);
        items.push({ kind: "assistant", text: txt, messageId: mid });
      } else if (obj.type === "USER_INPUT" && (!obj.source || obj.source === "USER_EXPLICIT")) {
        const rawContent = typeof obj.content === "string" ? obj.content : "";
        const s = extractAgyUserText(rawContent);
        if (!s) continue;
        items.push({ kind: "user", text: s });
      } else if (obj.type === "turn_context" && isRec(obj.payload)) {
        const p = obj.payload;
        if (typeof p.model === "string" && p.model.trim()) this.lastModel = p.model.trim();
        if (typeof p.model_context_window === "number" && p.model_context_window > 0) {
          this.lastContextWindow = p.model_context_window;
        }
      } else if (obj.type === "event_msg" && isRec(obj.payload)) {
        const p = obj.payload;
        const pType = typeof p.type === "string" ? p.type : "";
        if (pType === "task_started" && typeof p.model_context_window === "number" && p.model_context_window > 0) {
          this.lastContextWindow = p.model_context_window;
        } else if (pType === "token_count" && isRec(p.info)) {
          const info = p.info;
          if (typeof info.model_context_window === "number" && info.model_context_window > 0) {
            this.lastContextWindow = info.model_context_window;
          }
          const lastUsage = isRec(info.last_token_usage) ? info.last_token_usage : (isRec(info.total_token_usage) ? info.total_token_usage : null);
          if (lastUsage && typeof lastUsage.input_tokens === "number" && lastUsage.input_tokens > 0) {
            this.lastContextTokens = lastUsage.input_tokens;
          }
        } else if (pType === "user_message" && typeof p.message === "string" && p.message.trim()) {
          items.push({ kind: "user", text: p.message.trim() });
        } else if (pType === "agent_message" && typeof p.message === "string" && p.message.trim()) {
          const mid = `codex-hist-${items.length}`;
          items.push({ kind: "assistant", text: p.message.trim(), messageId: mid });
        } else if (pType === "item_completed" && isRec(p.item)) {
          const item = p.item;
          const itemType = typeof item.type === "string" ? item.type : "";
          const content = Array.isArray(item.content) ? item.content : [];
          const txt = content.filter((c): c is Record<string, unknown> => isRec(c) && typeof c.text === "string").map((c) => String(c.text)).join("").trim();
          if (txt && itemType === "UserMessage") {
            const prev = items[items.length - 1];
            if (!prev || prev.kind !== "user" || prev.text !== txt) {
              items.push({ kind: "user", text: txt });
            }
          } else if (txt && itemType === "AgentMessage") {
            const prev = items[items.length - 1];
            if (!prev || prev.kind !== "assistant" || prev.text !== txt) {
              const itemId = typeof item.id === "string" && item.id ? `codex-item-${item.id}` : `codex-hist-${items.length}`;
              if (!seenMsg.has(itemId)) {
                seenMsg.add(itemId);
                items.push({ kind: "assistant", text: txt, messageId: itemId });
              }
            }
          }
        }
      } else if (obj.type === "user") {
        const msg = isRec(obj.message) ? obj.message : null;
        let s = "";
        if (msg && typeof msg.content === "string") s = msg.content;
        const trimmed = s.trimStart();
        if (!s || s.includes("<command-name>") || trimmed.startsWith("<task-notification>") || trimmed.startsWith("<teammate-message") || trimmed.startsWith("<system-reminder>")) continue;
        items.push({ kind: "user", text: s });
      }
    }
    return items.slice(-limit);
  }
}
export const JSONL_RETRY_DELAYS = [150, 500, 1500] as const;
