import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import type { Block, SessionState } from "@claudedock/shared";
import { truncateBytes } from "@claudedock/shared";
import { BlockStore, type BlockInput } from "./block-store";
import type { ArtifactTracker } from "./artifacts";
import { JsonlReader, JSONL_RETRY_DELAYS } from "./jsonl-reader";
import { formatTool, makeResultPreview, fullResultText, isTaskTool } from "./tool-format";

export interface PhoneTextEntry { text: string; at: number }
export interface BlockEngineOptions {
  cwd: string;
  store?: BlockStore;
  artifacts?: ArtifactTracker;
  doneMinSeconds?: number;
  onBlocks?: (blocks: Block[], reset?: boolean) => void;
  onState?: (state: SessionState) => void;
  onPush?: (kind: "decision" | "done" | "error") => void;
  getPhoneTexts?: () => Array<string | PhoneTextEntry>;
}
function isRec(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
function s(v: unknown): string | undefined { return typeof v === "string" && v ? v : undefined; }
export function toolMatchKey(toolName: string, toolInput: unknown): string {
  return createHash("sha256").update(`${toolName}\n${JSON.stringify(toolInput ?? null)}`).digest("hex");
}

export function isInternalUserPrompt(raw: string): boolean {
  const t = raw.trimStart();
  return t.startsWith("<task-notification>")
    || t.startsWith("<teammate-message")
    || t.startsWith("<system-reminder>");
}

export function cleanTopicText(raw: string): string | undefined {
  let s = raw.trim();
  if (!s || isInternalUserPrompt(s)) return undefined;
  // 若是手机上传附件拼接的提示，剥离路径头只留用户指令
  if (s.startsWith("[已上传文件")) {
    const idx = s.indexOf("\n\n");
    if (idx >= 0) s = s.slice(idx + 2).trim();
  }
  const macroMatch = s.match(/^\[快捷指令\s+(\/[a-zA-Z0-9_-]+)\]\s*/);
  if (macroMatch) {
    const rest = s.slice(macroMatch[0].length).split("\n\n")[0]?.trim() ?? "";
    s = rest ? `${macroMatch[1]} ${rest}` : macroMatch[1]!;
  }
  s = s.replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

export class BlockEngine {
  readonly store: BlockStore;
  private cwd: string;
  private opts: BlockEngineOptions;
  private _state: SessionState = { phase: "starting", since: Date.now(), activeTools: 0 };
  private reader: JsonlReader | null = null;
  private retryTimers: ReturnType<typeof setTimeout>[] = [];
  private toolBlockByUseId = new Map<string, string>();
  private lastAssistantBlockId: string | null = null;
  private turnStartedAt = 0;
  private counter = 0;
  private commandCounter = 0;
  claudeSessionId: string | undefined;
  transcriptPath: string | undefined;
  model: string | undefined;
  permissionMode: string | undefined;
  /** 本会话首条有效提问，作为没有 Claude 原生 summary 时的主题兜底 */
  private firstPromptTopic: string | undefined;
  private phoneTexts: PhoneTextEntry[] = [];
  /** Stop 时 JSONL 里还没有对应文字而新建的 final 块，等 JSONL 补读到相同文字时认领（P17-S4） */
  private pendingFinal: { blockId: string; text: string } | null = null;
  /** Stop 未携带 last_assistant_message 且本轮尚未落盘正文时（如 agy），等待补读首段助手正文后标 final */
  private pendingStopFinal = false;
  /** messageId → 已认领的块 id */
  private aliasByMessage = new Map<string, string>();
  /** 已经做过历史回填的 transcript 路径，防止重复插入历史消息 */
  private seededHistoryPaths = new Set<string>();

  constructor(opts: BlockEngineOptions) {
    this.cwd = opts.cwd; this.opts = opts; this.store = opts.store ?? new BlockStore();
  }
  get state(): SessionState { return { ...this._state }; }
  get readerParseErrors(): number { return this.reader?.parseErrors ?? 0; }
  /** 会话主题：优先使用 Claude 原生 JSONL summary/custom-title，否则取首条有效用户提问 */
  get topic(): string | undefined {
    const native = this.reader?.sessionSummary ? cleanTopicText(this.reader.sessionSummary) : undefined;
    return native ?? this.firstPromptTopic;
  }
  /** 最近一步读取到的上下文已用 token 数（来自 JSONL 官方 usage） */
  get contextTokens(): number | undefined {
    return this.reader?.lastContextTokens;
  }
  /** 最近一步读取到的模型上下文窗口上限（Codex rollout 提供） */
  get contextWindow(): number | undefined {
    return this.reader?.lastContextWindow;
  }
  /** 最近一步模型名（优先 Hook 上报，兜底 JSONL 记录） */
  get detectedModel(): string | undefined {
    return this.model ?? this.reader?.lastModel;
  }

  notePhoneText(text: string, at = Date.now()): void {
    this.phoneTexts.push({ text, at });
    if (this.phoneTexts.length > 50) this.phoneTexts.splice(0, this.phoneTexts.length - 50);
  }
  private isPhoneText(prompt: string, at: number): boolean {
    const norm = prompt.trim();
    const pool: PhoneTextEntry[] = [...this.phoneTexts];
    if (this.opts.getPhoneTexts) for (const e of this.opts.getPhoneTexts()) pool.push(typeof e === "string" ? { text: e, at } : e);
    return pool.some((e) => e.text.trim() === norm && Math.abs(at - e.at) <= 120000);
  }
  private emit(block: Block): void { try { this.opts.onBlocks?.([block]); } catch { /* ignore */ } }
  private upsert(input: BlockInput): Block { const b = this.store.upsert(input); this.emit(b); return b; }
  private setState(phase: SessionState["phase"], label?: string): void {
    const active = this._state.activeTools;
    const changed = this._state.phase !== phase || this._state.label !== label;
    this._state = { phase, since: changed ? Date.now() : this._state.since, ...(label ? { label } : {}), activeTools: active };
    if (changed) { try { this.opts.onState?.(this.state); } catch { /* ignore */ } }
  }
  private setActive(n: number, phaseIfTool?: SessionState["phase"], label?: string): void {
    this._state = { ...this._state, activeTools: Math.max(0, n) };
    if (phaseIfTool) this.setState(phaseIfTool, label); else { try { this.opts.onState?.(this.state); } catch { /* ignore */ } }
    // setState 保留 activeTools（它读 this._state.activeTools）
  }
  /** 供 decisions 等外部模块更新块/状态 */
  upsertExternal(input: BlockInput): Block { return this.upsert(input); }
  setPhaseExternal(phase: SessionState["phase"], label?: string): void { this.setState(phase, label); }
  getPhase(): SessionState["phase"] { return this._state.phase; }
  /** 中断或终端确认回到空闲态时重置状态（如 agy 按 Esc 停止后不会触发 Stop hook） */
  markInterruptedToIdle(markRunningToolsInterrupted = false): void {
    const now = Date.now();
    if (markRunningToolsInterrupted) {
      for (const b of this.store.all()) {
        if (b.kind === "tool" && b.status === "running") {
          this.upsert({ ...b, ts: now, status: "error", error: "已中断", endedAt: now });
        }
      }
    }
    this.pendingStopFinal = false;
    this._state = { ...this._state, activeTools: 0 };
    this.setState("idle");
  }

  private ensureReader(path?: string): JsonlReader | null {
    if (path && path !== this.transcriptPath) {
      const prevPath = this.transcriptPath;
      const prevReader = this.reader;
      this.transcriptPath = path;
      const nextReader = new JsonlReader(path);
      // 同对话从 compact transcript.jsonl 升级到 transcript_full.jsonl 时继承去重集，防止重复刷出旧思考/正文块
      if (
        prevPath
        && prevReader
        && dirname(prevPath) === dirname(path)
        && ((basename(prevPath) === "transcript.jsonl" && basename(path) === "transcript_full.jsonl")
          || (basename(prevPath) === "transcript_full.jsonl" && basename(path) === "transcript.jsonl"))
      ) {
        nextReader.carryOverFrom(prevReader);
        if (this.seededHistoryPaths.has(prevPath)) this.seededHistoryPaths.add(path);
      }
      this.reader = nextReader;
    }
    if (!this.reader && this.transcriptPath) this.reader = new JsonlReader(this.transcriptPath);
    return this.reader;
  }

  /** 在无翻译事件（如 agy 的 PostInvocation / 后续 PreInvocation）时仍同步底层会话 ID、模型与 transcriptPath */
  syncTranscriptContext(ctx: { sessionId?: string; transcriptPath?: string; model?: string }): void {
    if (ctx.sessionId) this.claudeSessionId = ctx.sessionId;
    if (ctx.model) this.model = ctx.model;
    if (ctx.transcriptPath) this.ensureReader(ctx.transcriptPath);
  }

  /** 清空当前会话的时间线与上下文状态，并向所有在线浏览器广播 reset=true */
  clearConversation(opts: { receivedAt?: number; emitNotice?: boolean; clearTranscript?: boolean } = {}): void {
    const now = opts.receivedAt ?? Date.now();
    this.store.clear();
    this.toolBlockByUseId.clear();
    this.aliasByMessage.clear();
    this.seededHistoryPaths.clear();
    this.lastAssistantBlockId = null;
    this.pendingFinal = null;
    this.pendingStopFinal = false;
    this.turnStartedAt = 0;
    this.firstPromptTopic = undefined;
    if (opts.clearTranscript) {
      this.claudeSessionId = undefined;
      this.transcriptPath = undefined;
      this.reader = null;
    }
    this._state = { phase: "idle", since: now, activeTools: 0 };
    try { this.opts.onState?.(this.state); } catch { /* ignore */ }
    if (opts.emitNotice !== false) {
      this.store.upsert({ id: `n-clear-${++this.counter}`, ts: now, kind: "notice", level: "info", text: "会话已清空" });
    }
    try { this.opts.onBlocks?.(this.store.all(), true); } catch { /* ignore */ }
  }

  /**
   * 从磁盘 transcript 无损回填最近历史对话，并将 reader 偏移推进到文件末尾避免重复读取。
   * 供冷会话 --resume 唤醒瞬间回填，以及终端内手动 /resume 切换历史文件时补读使用。
   */
  seedHistoryFromTranscript(path: string, cliSessionId?: string, opts: { limit?: number; excludeTrailingUserPrompt?: string; receivedAt?: number } = {}): number {
    if (!path || this.seededHistoryPaths.has(path)) return 0;
    if (cliSessionId) this.claudeSessionId = cliSessionId;
    const reader = this.ensureReader(path);
    if (!reader) return 0;
    const all = reader.readHistory(opts.limit ?? 50);
    let items = all;
    if (opts.excludeTrailingUserPrompt !== undefined && items.length > 0) {
      const last = items[items.length - 1]!;
      if (last.kind === "user" && last.text.trim() === opts.excludeTrailingUserPrompt.trim()) {
        items = items.slice(0, -1);
      }
    }
    this.seededHistoryPaths.add(path);
    // 把偏移推进到当前文件尾，后续只增量读取新产生的内容
    reader.readNew();
    if (items.length === 0) return 0;
    const ts = opts.receivedAt ?? Date.now();
    for (const h of items) {
      if (h.kind === "user") {
        if (!this.firstPromptTopic) this.firstPromptTopic = cleanTopicText(h.text);
        this.upsert({ id: `h-u-${++this.counter}`, ts, kind: "user", text: h.text, origin: "unknown" });
      } else {
        const id = h.messageId ? `a-${h.messageId}` : `h-a-${++this.counter}`;
        const b = this.upsert({ id, ts, kind: "assistant", markdown: truncateBytes(h.text, 65536), final: false });
        this.lastAssistantBlockId = b.id;
        try { this.opts.artifacts?.observeFinalMessage(h.text); } catch { /* ignore */ }
      }
    }
    return items.length;
  }
  readJsonlNow(): void {
    const r = this.reader; if (!r) return;
    const res = r.readNew();
    // 按文件中的先后处理文字与思考摘要（P18-S11）
    for (const o of res.order) {
      if (o.kind === "thinking") {
        const th = res.thinking[o.index]!;
        this.upsert({ id: `t-${th.key}`, ts: Date.now(), kind: "thinking", text: truncateBytes(th.text, 65536) });
        continue;
      }
      const a = res.assistantTexts[o.index]!;
      let id = this.aliasByMessage.get(a.messageId) ?? `a-${a.messageId}`;
      // 真实时序下 JSONL 晚于 Stop 写入：文字与待认领的 final 块相同时并入该块，不再新建（否则最终回复显示两次）
      if (!this.store.get(id) && this.pendingFinal && a.text.trim() === this.pendingFinal.text) {
        id = this.pendingFinal.blockId;
        this.aliasByMessage.set(a.messageId, id);
        this.pendingFinal = null;
      }
      const existing = this.store.get(id);
      let isFinal = existing && existing.kind === "assistant" ? existing.final : false;
      if (!isFinal && this.pendingStopFinal && this._state.phase === "idle") {
        isFinal = true;
        this.pendingStopFinal = false;
        try { this.opts.artifacts?.observeFinalMessage(a.text); } catch { /* ignore */ }
      }
      const b = this.upsert({ id, ts: Date.now(), kind: "assistant", markdown: truncateBytes(a.text, 65536), final: isFinal });
      this.lastAssistantBlockId = b.id;
    }
    for (const c of res.commands) {
      const id = `c-${++this.commandCounter}`;
      this.upsert({ id, ts: Date.now(), kind: "command", name: c.name, ...(c.args ? { args: c.args } : {}), ...(c.output !== undefined ? { output: c.output } : {}) });
    }
  }
  scheduleJsonlReads(): void {
    this.readJsonlNow();
    if (this.retryTimers.length) return; // 合并到同一调度
    for (const d of JSONL_RETRY_DELAYS) {
      const t = setTimeout(() => { this.retryTimers = this.retryTimers.filter((x) => x !== t); this.readJsonlNow(); }, d);
      (t as unknown as { unref?: () => void }).unref?.();
      this.retryTimers.push(t);
    }
  }
  dispose(): void { for (const t of this.retryTimers) clearTimeout(t); this.retryTimers = []; }

  private toolBlockId(body: Record<string, unknown>): string {
    const uid = s(body.tool_use_id);
    return uid ? `t-${uid}` : `t-auto-${++this.counter}`;
  }

  handleEvent(event: string, bodyRaw: unknown, receivedAt = Date.now()): void {
    const body: Record<string, unknown> = isRec(bodyRaw) ? bodyRaw : {};
    if (s(body.session_id)) this.claudeSessionId = s(body.session_id);
    if (s(body.model)) this.model = s(body.model);
    if (s(body.permission_mode)) this.permissionMode = s(body.permission_mode);
    const tp = s(body.transcript_path);
    const prevTranscriptPath = this.transcriptPath;
    const needJsonl = ["PreToolUse", "PostToolUse", "Stop", "SubagentStop", "UserPromptSubmit"].includes(event);
    if (tp) this.ensureReader(tp);
    try {
      switch (event) {
        case "SessionStart": {
          const source = s(body.source);
          if (source === "clear") {
            const hasNewTranscript = Boolean(tp && tp !== prevTranscriptPath);
            this.clearConversation({ receivedAt, emitNotice: true, clearTranscript: !hasNewTranscript });
            if (tp) this.ensureReader(tp);
            break;
          }
          if (tp) this.ensureReader(tp);
          if (source === "resume" && this.transcriptPath) {
            this.seedHistoryFromTranscript(this.transcriptPath, this.claudeSessionId, { limit: 50, receivedAt });
          }
          this.setState("idle");
          break;
        }
        case "UserPromptSubmit": {
          const prompt = typeof body.prompt === "string" ? body.prompt : "";
          // Claude Code 后台子代理完成时会自动注入 <task-notification> 作为 UserPromptSubmit，属于内部回执，不作为用户输入气泡
          if (isInternalUserPrompt(prompt)) {
            this.setState("thinking");
            break;
          }
          // 若在终端里手动 /resume 切换了老会话（例如 agy 切过去时不发 SessionStart，直到发第一句话才带出新 transcriptPath），
          // 且新日志文件中已有更早的历史对话，顺手无损补读出来
          if (tp && tp !== prevTranscriptPath && !this.seededHistoryPaths.has(tp)) {
            this.seedHistoryFromTranscript(tp, this.claudeSessionId, {
              limit: 50,
              excludeTrailingUserPrompt: prompt,
              receivedAt,
            });
          }
          if (!this.firstPromptTopic && !prompt.trim().startsWith("/")) {
            this.firstPromptTopic = cleanTopicText(prompt);
          }
          this.turnStartedAt = receivedAt;
          this.pendingFinal = null; // 新一轮开始，上一轮未认领的 final 不再等待
          this.pendingStopFinal = false;
          this.upsert({ id: `u-${receivedAt}-${++this.counter}`, ts: receivedAt, kind: "user", text: prompt, origin: this.isPhoneText(prompt, receivedAt) ? "phone" : "pc" });
          this.setState("thinking");
          break;
        }
        case "PreToolUse": {
          // 先读一次 JSONL：工具调用前已写入的思考摘要与说明文字排在工具之前（P18-S11）
          this.readJsonlNow();
          const name = s(body.tool_name) ?? "unknown";
          const fmt = formatTool(name, body.tool_input, this.cwd);
          const id = this.toolBlockId(body);
          if (s(body.tool_use_id)) this.toolBlockByUseId.set(s(body.tool_use_id)!, id);
          const agentId = s(body.agent_id);
          const b = this.upsert({ id, ts: receivedAt, kind: "tool", toolUseId: s(body.tool_use_id) ?? id, name, ...(fmt.mcpServer ? { mcpServer: fmt.mcpServer } : {}), category: fmt.category, title: fmt.title, inputPreview: fmt.inputPreview, status: "running", startedAt: receivedAt, hasFull: false, ...(fmt.diff ? { diff: fmt.diff } : {}), ...(agentId ? { agentId } : {}) });
          void b;
          if (isTaskTool(name)) {
            const todos = isRec(body.tool_input) && Array.isArray(body.tool_input.todos)
              ? body.tool_input.todos
              : (isRec(body.tool_input) && Array.isArray(body.tool_input.tasks)
                ? body.tool_input.tasks
                : (isRec(body.tool_input) && Array.isArray(body.tool_input.steps) ? body.tool_input.steps : null));
            if (todos) {
              const items = todos.filter(isRec).map((t, i) => ({
                id: String(t.id ?? i + 1),
                text: String(t.text ?? t.content ?? t.subject ?? t.title ?? ""),
                status: (t.status === "in_progress"
                  ? "in_progress"
                  : (t.status === "completed" || t.status === "done" ? "completed" : "pending")) as "pending" | "in_progress" | "completed",
              }));
              this.upsert({ id: "tasks", ts: receivedAt, kind: "tasks", items });
            }
          }
          this._state = { ...this._state, activeTools: this._state.activeTools + 1 };
          this.setState("tool", fmt.title);
          break;
        }
        case "PostToolUse":
        case "PostToolUseFailure": {
          const isFail = event === "PostToolUseFailure";
          const uid = s(body.tool_use_id);
          const id = uid ? (this.toolBlockByUseId.get(uid) ?? `t-${uid}`) : `t-auto-${++this.counter}`;
          const existing = this.store.get(id);
          const name = s(body.tool_name) ?? (existing && existing.kind === "tool" ? existing.name : "unknown");
          const fmt = formatTool(name, body.tool_input, this.cwd);
          const endedAt = receivedAt;
          const startedAt = existing && existing.kind === "tool" ? existing.startedAt : receivedAt;
          const durationMs = typeof body.duration_ms === "number"
            ? Math.max(0, body.duration_ms)
            : (existing ? Math.max(0, endedAt - startedAt) : undefined);
          const full = fullResultText(body.tool_response);
          const hasFull = !!full && full !== "null" && full !== "{}";
          if (hasFull) this.store.putFull(id, full);
          const errText = isFail ? (body.is_interrupt === true ? "已中断" : (s(body.error) ?? "error")) : undefined;
          this.upsert({
            id, ts: receivedAt, kind: "tool", toolUseId: uid ?? id, name,
            ...(fmt.mcpServer || (existing?.kind === "tool" ? existing.mcpServer : undefined) ? { mcpServer: fmt.mcpServer ?? (existing as { mcpServer?: string }).mcpServer } : {}),
            category: existing?.kind === "tool" ? existing.category : fmt.category,
            title: existing?.kind === "tool" ? existing.title : fmt.title,
            inputPreview: existing?.kind === "tool" ? existing.inputPreview : fmt.inputPreview,
            status: isFail ? "error" : "ok", startedAt, endedAt, ...(durationMs !== undefined ? { durationMs } : {}),
            ...(!isFail ? { resultPreview: makeResultPreview(body.tool_response) } : {}),
            hasFull, ...(errText ? { error: errText } : {}),
            ...((existing?.kind === "tool" && existing.diff) || fmt.diff ? { diff: (existing as { diff?: never })?.diff ?? fmt.diff! } : {}),
            ...((s(body.agent_id) || (existing?.kind === "tool" ? existing.agentId : undefined)) ? { agentId: s(body.agent_id) ?? (existing as { agentId?: string }).agentId } : {}),
          });
          if (existing) {
            this._state = { ...this._state, activeTools: Math.max(0, this._state.activeTools - 1) };
            if (this._state.activeTools === 0 && this._state.phase === "tool") this.setState("thinking"); else { try { this.opts.onState?.(this.state); } catch { /* ignore */ } }
          }
          if (!isFail) {
            try { this.opts.artifacts?.observeToolResult(name, body.tool_input, body.tool_response); } catch { /* ignore */ }
          }
          break;
        }
        case "PermissionDenied": {
          const uid = s(body.tool_use_id);
          const id = uid ? this.toolBlockByUseId.get(uid) : undefined;
          const existing = id ? this.store.get(id) : undefined;
          if (existing && existing.kind === "tool") {
            this.upsert({ ...existing, ts: receivedAt, kind: "tool", status: "denied", endedAt: receivedAt });
            this._state = { ...this._state, activeTools: Math.max(0, this._state.activeTools - 1) };
            if (this._state.activeTools === 0 && this._state.phase === "tool") this.setState("thinking");
          }
          break;
        }
        case "SubagentStart": {
          const aid = s(body.agent_id) ?? `agent-${++this.counter}`;
          this.upsert({ id: `s-${aid}`, ts: receivedAt, kind: "subagent", agentId: aid, ...(s(body.agent_type) ? { agentType: s(body.agent_type) } : {}), status: "running", startedAt: receivedAt });
          break;
        }
        case "SubagentStop": {
          const aid = s(body.agent_id) ?? "";
          const id = aid ? `s-${aid}` : `s-stop-${++this.counter}`;
          const existing = this.store.get(id);
          // 跳过 Claude Code 内部无 SubagentStart 且无 agent_type 的轻量活动摘要微代理，避免在时间线产生空“子任务 已完成”刷屏
          if (!s(body.agent_type) && !existing) break;
          this.upsert({ id, ts: receivedAt, kind: "subagent", agentId: aid || id, ...(s(body.agent_type) ? { agentType: s(body.agent_type) } : (existing?.kind === "subagent" ? { agentType: existing.agentType } : {})), status: "done", startedAt: existing?.kind === "subagent" ? existing.startedAt : receivedAt, endedAt: receivedAt, ...(s(body.last_assistant_message) ? { finalText: s(body.last_assistant_message) } : {}) });
          break;
        }
        case "PreCompact": this.upsert({ id: "compact", ts: receivedAt, kind: "compact", phase: "start" }); this.setState("compacting"); break;
        case "PostCompact": this.upsert({ id: "compact", ts: receivedAt, kind: "compact", phase: "done" }); this.setState("idle"); break;
        case "Notification": {
          const nt = s(body.notification_type);
          if (nt === "idle_prompt") { if (this._state.phase !== "waiting_decision") this.setState("waiting_input"); }
          else if (nt === "elicitation_dialog") { this.upsert({ id: `n-elicit-${++this.counter}`, ts: receivedAt, kind: "notice", level: "info", text: "Claude 需要在终端中输入，请打开终端面板" }); this.setState("waiting_input"); }
          break;
        }
        case "Stop": {
          const lastMsg = s(body.last_assistant_message) ?? "";
          // 立即补读后去重
          this.readJsonlNow();
          let done = false;
          if (lastMsg) {
            const lastB = this.lastAssistantBlockId ? this.store.get(this.lastAssistantBlockId) : undefined;
            if (lastB && lastB.kind === "assistant" && lastB.markdown === lastMsg && lastB.ts >= this.turnStartedAt) {
              this.upsert({ ...lastB, ts: receivedAt, kind: "assistant", final: true }); done = true;
            } else {
              // 找本轮内文本相同的 assistant（不能匹配到之前轮次的同文回复）
              const found = this.store.all().find((b) => b.kind === "assistant" && b.markdown === lastMsg && b.ts >= this.turnStartedAt);
              if (found && found.kind === "assistant") { this.upsert({ ...found, ts: receivedAt, kind: "assistant", final: true }); done = true; }
            }
            if (!done) {
              const b = this.upsert({ id: `a-final-${++this.counter}`, ts: receivedAt, kind: "assistant", markdown: truncateBytes(lastMsg, 65536), final: true });
              this.lastAssistantBlockId = b.id;
              this.pendingFinal = { blockId: b.id, text: lastMsg.trim() };
            }
            try { this.opts.artifacts?.observeFinalMessage(lastMsg); } catch { /* ignore */ }
          } else {
            // agy 等引擎的 Stop hook 不带 last_assistant_message：若本轮已从 transcript 读到助手正文，则标记最后一块为 final
            const lastB = this.lastAssistantBlockId ? this.store.get(this.lastAssistantBlockId) : undefined;
            if (lastB && lastB.kind === "assistant" && lastB.ts >= this.turnStartedAt) {
              if (!lastB.final) this.upsert({ ...lastB, ts: receivedAt, kind: "assistant", final: true });
              try { this.opts.artifacts?.observeFinalMessage(lastB.markdown); } catch { /* ignore */ }
              this.pendingStopFinal = false;
            } else if (this.turnStartedAt > 0) {
              this.pendingStopFinal = true;
            }
          }
          this.setState("idle");
          const secs = this.opts.doneMinSeconds ?? 30;
          if (this.turnStartedAt && (receivedAt - this.turnStartedAt) >= secs * 1000) { try { this.opts.onPush?.("done"); } catch { /* ignore */ } }
          break;
        }
        case "StopFailure": {
          this.upsert({ id: `n-sf-${++this.counter}`, ts: receivedAt, kind: "notice", level: "error", text: s(body.error) ?? "error" });
          this.setState("idle");
          try { this.opts.onPush?.("error"); } catch { /* ignore */ }
          break;
        }
        case "Interrupt": {
          this.readJsonlNow();
          this.markInterruptedToIdle(true);
          break;
        }
        case "SessionEnd": this.setState("ended"); break;
        default: break;
      }
    } catch { /* 容错：单个 hook 不得让引擎崩溃 */ }
    if (needJsonl) this.scheduleJsonlReads();
  }
}
