import { basename } from "node:path";
import { truncateBytes, type AgentEngine, type BrowserMsg, type SessionState, type SessionSummary } from "@claudedock/shared";
import { resolveAgy } from "../agy-path";
import { resolveClaude } from "../claude-path";
import { resolveCodex } from "../codex-path";
import { loadConfig, type DockConfig } from "../config";
import { ensureDaemon } from "../daemon/daemon";
import { deleteEnvCaseInsensitive } from "../env";
import { ensureLocal } from "../identity";
import { initLog, log } from "../log";
import { homeDir, runDir } from "../paths";
import { loadProduct } from "../product";
import { clearProxyEnv, profileArgs, readProfile, stripModelSettingsArgs, writeSessionSettings } from "../profile";
import { inspectCodexAuthMode, loadStoredProfile, prepareAgyProfileLaunch, prepareCodexProfileLaunch, stripAgyApiKeyEnv, stripCodexApiKeyEnv, writeAgyDefaultSettings, writeClaudeProfileSettings } from "../profiles-store";
import { selfCommand } from "../self-command";
import { AgyHookAdapter, resolveAgyTranscriptPath } from "./agy-adapter";
import { AgyDecisionBridge } from "./agy-decisions";
import { ensureAgyBridgePlugin } from "./agy-plugin";
import { buildCodexArgs, buildCodexHookConfigArgs, buildCodexMcpConfigArgs } from "./codex-adapter";
import { ConsoleMirror, initialPtySize, type MirrorStdout } from "./console-mirror";
import { InputHandler, keySequence } from "./input";
import { DaemonLink } from "./daemon-link";
import { startHookServer, type HookServerHandle } from "./hook-server";
import { createSessionMcpConfig, createSessionPlugin, hookBase, newHookToken, removeSessionRun } from "./plugin";
import { spawnPty, type PtyProcess } from "./pty";
import { sessionBaseEnv } from "./login-env";
import { BlockStore } from "./block-store";
import { ArtifactTracker } from "./artifacts";
import { BlockEngine } from "./block-engine";
import { DecisionManager } from "./decisions";
import { ScreenModel } from "./screen-model";
import { TerminalView, TRUST_PROMPT_RE, detectStartupDialog } from "./terminal-view";
import { findSessionTranscript } from "./resume-check";

export const TRUST_YES = "信任此目录";
export const TRUST_NO = "不信任，退出";

export interface SessionArgs {
  hostId: string;
  cwd: string;
  origin: "pc" | "phone";
  continueLast: boolean;
  resumeId?: string;
  profile?: string;
  subModel?: string;
  engine?: AgentEngine;
}

export function parseSessionArgs(flags: Record<string, string | boolean>): SessionArgs | null {
  const hostId = typeof flags["host-id"] === "string" ? flags["host-id"] : "";
  const cwd = typeof flags.cwd === "string" ? flags.cwd : "";
  if (!hostId || !cwd) return null;
  const rawEngine = typeof flags.engine === "string" ? flags.engine.trim().toLowerCase() : "";
  const engine: AgentEngine | undefined = rawEngine === "agy" ? "agy" : rawEngine === "claude" ? "claude" : rawEngine === "codex" ? "codex" : undefined;
  const rawResume = typeof flags.resume === "string" ? flags.resume.trim() : "";
  const rawProfile = typeof flags.profile === "string" ? flags.profile.trim() : "";
  const rawSubModel = typeof flags["sub-model"] === "string" ? flags["sub-model"].trim() : "";
  return {
    hostId,
    cwd,
    origin: flags.origin === "phone" ? "phone" : "pc",
    continueLast: flags.continue === true || flags.continue === "true",
    ...(rawResume ? { resumeId: rawResume } : {}),
    ...(rawProfile ? { profile: rawProfile } : {}),
    ...(rawSubModel ? { subModel: rawSubModel } : {}),
    ...(engine ? { engine } : {}),
  };
}

/** 组装 agy CLI 参数 */
export function buildAgyArgs(opts: {
  agyCmd: string[];
  continueLast: boolean;
  resumeId?: string;
  agyArgs: string[];
}): string[] {
  const extra = opts.agyArgs.filter((a) => a !== "--dangerously-skip-permissions");
  if (opts.resumeId) {
    return [...opts.agyCmd, "--resume", opts.resumeId, "--dangerously-skip-permissions", ...extra];
  }
  if (opts.continueLast) {
    return [...opts.agyCmd, "--continue", "--dangerously-skip-permissions", ...extra];
  }
  return [...opts.agyCmd, "--dangerously-skip-permissions", ...extra];
}

/** 组装 claude 参数：恰好一次 --dangerously-skip-permissions（与 origin 无关，D11） */
export function buildClaudeArgs(opts: {
  claudeCmd: string[];
  claudeSessionId: string;
  continueLast: boolean;
  resumeId?: string;
  pluginDir: string;
  mcpConfig?: string;
  claudeArgs: string[];
}): string[] {
  const extra = opts.claudeArgs.filter((a) => a !== "--dangerously-skip-permissions");
  const mcp = opts.mcpConfig ? ["--mcp-config", opts.mcpConfig] : [];
  if (opts.resumeId) {
    return [...opts.claudeCmd, "--resume", opts.resumeId, "--plugin-dir", opts.pluginDir, ...mcp, "--dangerously-skip-permissions", ...extra];
  }
  if (opts.continueLast) {
    return [...opts.claudeCmd, "--continue", "--plugin-dir", opts.pluginDir, ...mcp, "--dangerously-skip-permissions", ...extra];
  }
  return [...opts.claudeCmd, "--session-id", opts.claudeSessionId, "--plugin-dir", opts.pluginDir, ...mcp, "--dangerously-skip-permissions", ...extra];
}

/**
 * Claude Code 给子进程设置的会话标记。继承到被拉起的 claude 时，它会认为自己是别人的子会话
 * （例如 CLAUDE_CODE_CHILD_SESSION 会关闭会话记录：用户实测 "Transcript saving is off"，P18-S1）。
 * 只删除这些会话级标记；用户自己配置的 CLAUDE_CODE_USE_BEDROCK 等设置变量保留。
 */
export const NESTED_ENV = [
  "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_EXECPATH",
  "CLAUDE_PID", "CLAUDE_EFFORT",
  "ANTIGRAVITY_CONVERSATION_ID", "AGY_SESSION_ID",
  "CODEX_THREAD_ID",
] as const;
/** 删除嵌套启动变量（大小写不敏感，兼容 Windows）后合并 config.env */
export function buildClaudeEnv(base: Record<string, string | undefined>, configEnv: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  deleteEnvCaseInsensitive(env, NESTED_ENV);
  return { ...env, ...configEnv };
}

/** 信任目录弹窗移动高亮所用方向键：agy 与 codex 选项顺序均为 Trust/Yes 在上、Quit/No 在下，与 Claude 相反 */
export function trustOptionArrowKey(yes: boolean, engine: AgentEngine): "up" | "down" {
  return engine === "agy" || engine === "codex" ? (yes ? "up" : "down") : (yes ? "down" : "up");
}

export function sessionTitle(cwd: string, sessionId: string): string {
  const base = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || cwd;
  return `${base} · ${sessionId.slice(0, 8)}`;
}

export interface SessionHostHandle {
  sessionId: string;
  claudePid: number;
  summary: () => SessionSummary;
  state: () => SessionState;
  hookBase: string;
  writePcInput: (data: string) => void;
  requestClose: () => void;
  setBrowserMsgHandler: (fn: ((from: string, msg: BrowserMsg) => void) | null) => void;
  setSyncHandler: (fn: ((browser: string, lastSeq: number) => void) | null) => void;
  sendOut: (to: string, msg: import("@claudedock/shared").AgentMsg) => void;
  sendPush: (kind: "decision" | "done" | "error") => void;
  setPermissionHandler: (fn: ((body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>) | null) => void;
  setPermissionAbortHandler: (fn: ((body: Record<string, unknown>) => void) | null) => void;
  setHookEventHandler: (fn: ((rec: { event: string; body: Record<string, unknown>; receivedAt: number }) => void) | null) => void;
  onPtyOutput: (fn: ((chunk: string) => void) | null) => void;
  phoneTexts: () => string[];
  blockStore: () => BlockStore;
  blockEngine: () => BlockEngine;
  pendingDecisionCount: () => number;
  setPendingDecisionCountProvider: (fn: (() => number) | null) => void;
  setDecisionSyncProvider: (fn: ((browser: string) => void) | null) => void;
  setDecisionRespondHandler: (fn: ((decisionId: string, answer: import("@claudedock/shared").DecisionAnswer) => { ok: boolean; code?: string }) | null) => void;
  lastPcKeyAt: () => number;
  ptySize: () => { cols: number; rows: number };
  resizePty: (cols: number, rows: number) => void;
  screen: () => ScreenModel;
  terminal: () => TerminalView;
  exited: Promise<number>;
}

export async function startSessionHost(args: SessionArgs & { home?: string }): Promise<SessionHostHandle> {
  const home = args.home ?? homeDir();
  initLog("session", home);
  const cfg: DockConfig = loadConfig(home);
  const sessionEngine: AgentEngine = args.engine ?? cfg.defaultEngine ?? "claude";
  const agentLabel = sessionEngine === "agy" ? "Antigravity (agy)" : sessionEngine === "codex" ? "Codex" : "Claude";
  const agyAdapter = sessionEngine === "agy"
    ? new AgyHookAdapter({ continueLast: Boolean(args.continueLast || args.resumeId), ...(args.resumeId ? { initialRootConvId: args.resumeId } : {}) })
    : null;
  ensureLocal(home);
  void ensureDaemon(home).catch(() => false);

  const startedAt = Date.now();
  let phase: SessionState["phase"] = "starting";
  let since = startedAt;
  let claudeSessionId: string | undefined = args.resumeId;
  let transcriptPath: string | undefined;
  let model: string | undefined;
  let permissionMode: string | undefined;
  void transcriptPath;

  let browserMsgHandler: ((from: string, msg: BrowserMsg) => void) | null = null;
  let syncHandler: ((browser: string, lastSeq: number) => void) | null = null;
  let permissionHandler: ((body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>) | null = null;
  let permissionAbortHandler: ((body: Record<string, unknown>) => void) | null = null;
  let hookEventHandler: ((rec: { event: string; body: Record<string, unknown>; receivedAt: number }) => void) | null = null;
  let ptyOutputHandler: ((chunk: string) => void) | null = null;
  let inputHandler: InputHandler | null = null;
  let terminalRef: TerminalView | null = null;
  let screenRef: ScreenModel | null = null;
  let agyDecisions: AgyDecisionBridge | null = null;

  const blockStore = new BlockStore();
  let linkRef: DaemonLink | null = null;
  let lastSummaryAt = 0;
  let summaryTimer: ReturnType<typeof setTimeout> | null = null;
  const sendSummaryThrottled = () => {
    if (!linkRef) return;
    const now = Date.now();
    if (now - lastSummaryAt >= 1000) { lastSummaryAt = now; linkRef.sendSummary(summary()); return; }
    if (!summaryTimer) { summaryTimer = setTimeout(() => { summaryTimer = null; lastSummaryAt = Date.now(); linkRef?.sendSummary(summary()); }, Math.max(0, 1000 - (now - lastSummaryAt))); (summaryTimer as unknown as { unref?: () => void }).unref?.(); }
  };
  const artifacts = new ArtifactTracker({
    home,
    cwd: args.cwd,
    sessionId: args.hostId,
    sessionTitle: sessionTitle(args.cwd, args.hostId),
    onChange: (changed) => {
      if (changed.length) linkRef?.sendArtifacts(changed, false, artifacts.all());
    },
  });
  const engine = new BlockEngine({
    cwd: args.cwd, store: blockStore, artifacts, doneMinSeconds: cfg.notify.doneMinSeconds,
    onBlocks: (blocks, reset = false) => {
      linkRef?.sendOut("*", { type: "blocks", v: 1, sessionId: args.hostId, reset, blocks });
      if (reset) linkRef?.sendSummary(summary());
      else sendSummaryThrottled();
    },
    onState: (st) => { linkRef?.sendOut("*", { type: "state", v: 1, sessionId: args.hostId, state: st }); sendSummaryThrottled(); },
    onPush: (kind) => { linkRef?.sendPush(kind); },
    getPhoneTexts: () => [...(inputHandler?.phoneTexts ?? [])],
  });
  let seededResumeBlocks = false;
  if (args.resumeId) {
    const resumeTp = findSessionTranscript(sessionEngine, args.resumeId, args.cwd);
    if (resumeTp) {
      transcriptPath = resumeTp;
      const count = engine.seedHistoryFromTranscript(resumeTp, args.resumeId, { limit: 50 });
      if (count > 0) seededResumeBlocks = true;
    } else {
      engine.claudeSessionId = args.resumeId;
    }
  }
  let decisionRespondHandler: ((decisionId: string, answer: import("@claudedock/shared").DecisionAnswer) => { ok: boolean; code?: string }) | null = null;
  let pendingCountProvider: (() => number) | null = null;
  let decisionSyncProvider: ((browser: string) => void) | null = null;
  const decisions = new DecisionManager({
    engine, cwd: args.cwd,
    onDecisionOpen: (d) => { linkRef?.sendOut("*", { type: "decision.open", v: 1, sessionId: args.hostId, decision: d }); },
    onDecisionClosed: (decisionId, outcome, by) => { linkRef?.sendOut("*", { type: "decision.closed", v: 1, sessionId: args.hostId, decisionId, outcome, by }); },
    onPush: (kind) => { linkRef?.sendPush(kind); },
  });
  decisionRespondHandler = (decisionId, answer) => decisions.respond(decisionId, answer);
  pendingCountProvider = () => decisions.pendingCount;
  // 重连同步：发送待处理选择的权威清单，浏览器据此替换（离线期间已关闭的卡片随之消失，P18-S6）
  decisionSyncProvider = (browser) => { linkRef?.sendOut(browser, { type: "decision.pending", v: 1, sessionId: args.hostId, decisions: decisions.pendingDecisions() }); };
  permissionHandler = (body, signal) => decisions.handlePermissionRequest(body, signal);
  permissionAbortHandler = (body) => decisions.notifyAbort(body);
  const defaultBrowserMsg = (from: string, msg: BrowserMsg): void => {
    if (msg.type === "block.full") {
      const full = blockStore.getFull(msg.blockId);
      if (full === undefined) { linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "not_found" }); return; }
      const MAX_FULL_RESULT_BYTES = 512 * 1024;
      const truncated = Buffer.byteLength(full, "utf8") > MAX_FULL_RESULT_BYTES;
      const content = truncated ? truncateBytes(full, MAX_FULL_RESULT_BYTES) : full;
      linkRef?.sendOut(from, { type: "block.full.result", v: 1, sessionId: args.hostId, blockId: msg.blockId, content, truncated });
      linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
      return;
    }
    if (msg.type === "decision.respond") {
      if (!decisionRespondHandler) { linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "decision_closed" }); return; }
      const r = decisionRespondHandler(msg.decisionId, msg.answer);
      linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: r.ok, ...(r.code ? { code: r.code } : {}) });
      return;
    }
    if (msg.type === "terminal.open") { void terminalRef?.open(from, msg.cols, msg.rows); return; }
    if (msg.type === "terminal.close") { terminalRef?.close(from); return; }
    if (msg.type === "terminal.refresh") { void terminalRef?.refresh(from); return; }
    if (msg.type === "terminal.snapshot") {
      void (async () => {
        if (!screenRef) {
          linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "not_found" });
          return;
        }
        await screenRef.flush();
        linkRef?.sendOut(from, {
          type: "terminal.snapshot.result",
          v: 1,
          reqId: msg.reqId,
          sessionId: args.hostId,
          text: screenRef.snapshotText(),
          cols: screenRef.cols,
          rows: screenRef.rows,
          altBuffer: screenRef.isAlternateBuffer,
        });
      })();
      return;
    }
    if (msg.type === "terminal.scroll") {
      void (async () => {
        const r = terminalRef ? await terminalRef.scroll(from, msg.epoch, msg.deltaLines) : { ok: false, code: "not_found" };
        linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: r.ok, ...(r.code ? { code: r.code } : {}) });
      })();
      return;
    }
    if (!inputHandler) return;
    if (msg.type === "input.text") {
      // 启动阶段（信任目录、风险确认等提示尚未处理）拒绝文字输入：文字后的回车会选中对话框的默认项 No, exit（P17-S8 用户实测）
      const submit = msg.submit !== false;
      if (submit && engine.state.phase === "starting") {
        linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "busy", message: `${agentLabel} 还在启动，可能在等你处理信任目录等提示；请先处理提示卡片或打开终端面板` });
        return;
      }
      // 键盘面板"只输入不回车"：按键语义，不登记为手机提问，也不做电脑打字保护
      if (!submit) {
        void inputHandler.handleText(msg.text, false).then(() => {
          linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
        }).catch(() => linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "invalid" }));
        return;
      }
      // 电脑正在打字时保护：除非手机带了 force，否则拒绝并提示 pc_typing（P10-S3）
      if (!msg.force && mirrorRef && Date.now() - mirrorRef.lastPcKeyAt < cfg.pcTypingGuardSeconds * 1000) {
        linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "pc_typing" });
        return;
      }
      const isAgyClearCmd = sessionEngine === "agy"
        && msg.text.trim().toLowerCase() === "/clear"
        && (engine.state.phase === "idle" || engine.state.phase === "waiting_input");
      engine.notePhoneText(msg.text);
      void inputHandler.handleText(msg.text).then(() => {
        if (isAgyClearCmd && agyAdapter) {
          agyAdapter.noteLocalClear();
          claudeSessionId = undefined;
          transcriptPath = undefined;
          engine.clearConversation({ receivedAt: Date.now(), emitNotice: true, clearTranscript: true });
          phase = engine.state.phase; since = engine.state.since;
        }
        linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
      }).catch(() => linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "invalid" }));
      return;
    }
    if (msg.type === "input.keys") {
      inputHandler.handleKeys(msg.keys);
      const isInterrupt = msg.keys.some((k) => k === "esc" || k === "ctrl_c");
      if (isInterrupt && sessionEngine === "agy") {
        scheduleAgyInterruptIdleCheck();
      }
      linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
    }
  };

  const link = new DaemonLink({
    home,
    sessionId: args.hostId,
    cwd: args.cwd,
    origin: args.origin,
    engine: sessionEngine,
    startedAt,
    handlers: {
      onDaemonIn: (from, msg) => { try { if (browserMsgHandler) browserMsgHandler(from, msg); else defaultBrowserMsg(from, msg); } catch { /* ignore */ } },
      onSync: (browser, lastSeq) => {
        try {
          if (syncHandler) { syncHandler(browser, lastSeq); return; }
          const r = blockStore.since(lastSeq);
          link.sendOut(browser, { type: "blocks", v: 1, sessionId: args.hostId, reset: r.reset, blocks: r.blocks });
          link.sendOut(browser, { type: "state", v: 1, sessionId: args.hostId, state: engine.state });
          const artList = artifacts.refreshAll();
          if (artList.length) link.sendOut(browser, { type: "artifacts", v: 1, sessionId: args.hostId, reset: true, items: artList });
          try { decisionSyncProvider?.(browser); } catch { /* ignore */ }
          if (terminalRef) link.sendOut(browser, terminalRef.statusMsg());
          else { const sz = mirrorRef ? mirrorRef.windowSize : { cols: 120, rows: 40 }; link.sendOut(browser, { type: "terminal.status", v: 1, sessionId: args.hostId, open: false, narrow: false, cols: sz.cols, rows: sz.rows }); }
        } catch { /* ignore */ }
      },
      onClose: () => requestClose(),
      onPresence: (browser, state) => { if (state === "leave") terminalRef?.presenceLeave(browser); },
      onConnected: () => {
        link.sendSummary(summary());
        // 冷会话唤醒时，立即向在线浏览器广播无损回填的历史对话块与产物列表（HubLink 侧按安全帧大小自动分片）
        if (seededResumeBlocks && blockStore.size > 0) {
          seededResumeBlocks = false;
          link.sendOut("*", { type: "blocks", v: 1, sessionId: args.hostId, reset: true, blocks: blockStore.all() });
          const artList = artifacts.refreshAll();
          if (artList.length) link.sendArtifacts(artList, true, artList);
        }
      },
      onTestPcInput: (data) => mirror.handlePcInput(data),
    },
  });

  linkRef = link;
  let mirrorRef: ConsoleMirror | null = null;
  const hookToken = newHookToken();
  let hooks!: HookServerHandle;
  const markReady = () => {
    if (engine.state.phase !== "starting") return;
    // 停在启动对话框（跳过权限风险确认、信任目录等）时不得视为就绪（P17-S3）：须用户在窗口/面板作答后才进入空闲
    try { if (screenRef && detectStartupDialog(screenRef.visibleText())) return; } catch { /* ignore */ }
    if (terminalRef?.startupNotifiedKind === "bypass_confirm") return;
    engine.setPhaseExternal("idle");
    phase = "idle"; since = Date.now();
    link.sendSummary(summary());
  };
  let screenReadyTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAgyHookAt = 0;
  const checkAgyIdleFromScreen = (markRunningToolsInterrupted: boolean) => {
    if (sessionEngine !== "agy" || !screenRef) return;
    const curPhase = engine.state.phase;
    if (curPhase !== "thinking" && curPhase !== "tool" && curPhase !== "compacting") return;
    if ((pendingCountProvider?.() ?? 0) > 0) return;
    let text = "";
    try { text = screenRef.visibleText(); } catch { return; }
    // agy 工作中底部明确显示 "esc to cancel"，空闲后恢复 "? for shortcuts"
    if (/\?\s*for shortcuts/i.test(text) && !/esc to cancel/i.test(text)) {
      try { engine.readJsonlNow(); } catch { /* ignore */ }
      engine.markInterruptedToIdle(markRunningToolsInterrupted);
      phase = engine.state.phase; since = engine.state.since;
      link.sendSummary(summary());
    }
  };
  const scheduleAgyInterruptIdleCheck = () => {
    for (const delay of [1000, 2200]) {
      const t = setTimeout(() => {
        void (async () => {
          try { await screenRef?.flush(); } catch { /* ignore */ }
          checkAgyIdleFromScreen(true);
        })();
      }, delay);
      (t as unknown as { unref?: () => void }).unref?.();
    }
  };
  const scheduleScreenReady = () => {
    if (engine.state.phase !== "starting" || screenReadyTimer) return;
    screenReadyTimer = setTimeout(() => {
      screenReadyTimer = null;
      // ConPTY 启动时会自发输出清屏/标题等握手序列（无可见文字），不能算"屏幕就绪"；
      // 否则静默卡住（如 FAKE_STARTUP_DELAY_MS 模拟的启动停滞）也会在 800ms 后误判 idle，
      // P10-S1 的 startup_prompt 将永远无法触发。只在有可见文字时才视为就绪。
      void (async () => {
        try { await screenRef?.flush(); } catch { /* ignore */ }
        let text = "";
        try { text = screenRef?.visibleText() ?? ""; } catch { /* ignore */ }
        if (!text.trim()) return;
        // agy TUI 先绘制 Banner 再初始化输入框，需等底部 "? for shortcuts" 出现才算真正可接收输入
        if (sessionEngine === "agy" && !/\?\s*for shortcuts/i.test(text)) {
          if (engine.state.phase === "starting" && !detectStartupDialog(text)) scheduleScreenReady();
          return;
        }
        // codex TUI 先绘制 loading 画面，等进入输入框提示（Ask Codex / permissions:）后再切就绪
        if (sessionEngine === "codex" && !/Ask Codex|permissions:/i.test(text)) {
          if (engine.state.phase === "starting" && !detectStartupDialog(text)) scheduleScreenReady();
          return;
        }
        markReady();
      })();
    }, sessionEngine === "agy" || sessionEngine === "codex" ? 500 : 800);
    (screenReadyTimer as unknown as { unref?: () => void }).unref?.();
  };

  const claudeContextWindowOverride = sessionEngine === "claude"
    ? (args.profile ? 480_000 : Number(process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS) || 0)
    : 0;
  function resolveContextWindow(curModel?: string): number {
    if (engine.contextWindow && engine.contextWindow > 0) return engine.contextWindow;
    if (sessionEngine === "agy") return 1_000_000;
    if (sessionEngine === "codex") return 258_400;
    if (claudeContextWindowOverride > 0) return claudeContextWindowOverride;
    const m = (curModel ?? "").toLowerCase();
    if (m.includes("[1m]") || m.includes("gemini")) return 1_000_000;
    return 200_000;
  }

  function summary(): SessionSummary {
    const st = engine.state;
    const resolvedModel = engine.detectedModel || model;
    const usedTokens = engine.contextTokens;
    const contextUsage = usedTokens && usedTokens > 0
      ? { used: usedTokens, limit: resolveContextWindow(resolvedModel) }
      : undefined;
    return {
      sessionId: args.hostId,
      title: sessionTitle(args.cwd, args.hostId),
      ...(engine.topic ? { topic: engine.topic } : {}),
      cwd: args.cwd,
      origin: args.origin,
      startedAt,
      engine: sessionEngine,
      ...(args.profile ? { profile: args.profile } : {}),
      ...(engine.claudeSessionId || claudeSessionId ? { claudeSessionId: engine.claudeSessionId ?? claudeSessionId } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(engine.permissionMode || permissionMode ? { permissionMode: engine.permissionMode ?? permissionMode } : {}),
      ...(contextUsage ? { contextUsage } : {}),
      state: st,
      pendingDecisions: pendingCountProvider ? pendingCountProvider() : 0,
      lastSeq: blockStore.lastSeq,
    };
  }

  hooks = startHookServer({
    token: hookToken,
    onEvent: (rec) => {
      try {
        if (agyAdapter) {
          const rb = rec.body;
          const convId = typeof rb.conversationId === "string" && rb.conversationId ? rb.conversationId : "";
          const rootConvId = typeof rb.rootConversationId === "string" && rb.rootConversationId ? rb.rootConversationId : convId;
          const isSubagent = Boolean(convId && rootConvId && convId !== rootConvId);
          if (rootConvId) claudeSessionId = rootConvId;
          const resolvedTp = !isSubagent
            ? resolveAgyTranscriptPath(typeof rb.transcriptPath === "string" && rb.transcriptPath ? rb.transcriptPath : undefined)
            : undefined;
          if (!isSubagent) {
            lastAgyHookAt = Date.now();
            if (resolvedTp) transcriptPath = resolvedTp;
            if (typeof rb.modelName === "string" && rb.modelName) model = rb.modelName;
          }
          log("info", "session", "agy-hook", { event: rec.event, sessionId: args.hostId, ...(isSubagent ? { subagent: true } : {}) });
          const translated = agyAdapter.translate(rec.event, rb);
          for (const ev of translated) {
            engine.handleEvent(ev.event, ev.body, rec.receivedAt);
            if (ev.event === "PreToolUse") agyDecisions?.handlePreToolUse(ev.body);
            else if (ev.event === "PostToolUse" || ev.event === "PostToolUseFailure" || ev.event === "PermissionDenied") {
              decisions.notifyToolEvent(ev.event, ev.body);
              agyDecisions?.handlePostToolUse(ev.body);
            } else if (ev.event === "UserPromptSubmit" || ev.event === "Stop" || ev.event === "SubagentStop") {
              decisions.notifySessionSignal(ev.event, ev.body);
              agyDecisions?.handleSessionSignal(ev.event, ev.body);
            }
          }
          if (!isSubagent && translated.length === 0) {
            engine.syncTranscriptContext({
              ...(rootConvId ? { sessionId: rootConvId } : {}),
              ...(resolvedTp ? { transcriptPath: resolvedTp } : {}),
              ...(typeof rb.modelName === "string" && rb.modelName ? { model: rb.modelName } : {}),
            });
          }
          if (!isSubagent && rec.event === "PreInvocation" && translated.length === 0 && engine.state.phase === "idle") {
            // 子代理/后台任务唤醒主会话（不重复插用户气泡，但恢复工作态）
            engine.setPhaseExternal("thinking");
          }
          if (!isSubagent && (rec.event === "PostInvocation" || rec.event === "PreInvocation")) {
            engine.scheduleJsonlReads();
          }
          phase = engine.state.phase; since = engine.state.since;
          if (rec.event === "SessionStart") {
            link.sendSummary(summary());
          } else if (engine.state.phase === "starting") {
            markReady();
          }
          hookEventHandler?.(rec);
          return;
        }
        const b = rec.body;
        if (typeof b.session_id === "string" && b.session_id) claudeSessionId = b.session_id;
        if (typeof b.transcript_path === "string" && b.transcript_path) transcriptPath = b.transcript_path;
        if (typeof b.model === "string" && b.model) model = b.model;
        if (typeof b.permission_mode === "string" && b.permission_mode) permissionMode = b.permission_mode;
        log("info", "session", "hook", { event: rec.event, sessionId: args.hostId });
        engine.handleEvent(rec.event, rec.body, rec.receivedAt);
        if (rec.event === "PostToolUse" || rec.event === "PostToolUseFailure" || rec.event === "PermissionDenied") decisions.notifyToolEvent(rec.event, rec.body);
        else if (rec.event === "UserPromptSubmit" || rec.event === "Stop" || rec.event === "SubagentStop") decisions.notifySessionSignal(rec.event, rec.body);
        phase = engine.state.phase; since = engine.state.since;
        if (rec.event === "SessionStart") {
          link.sendSummary(summary());
        } else if (engine.state.phase === "starting") {
          markReady();
        }
        hookEventHandler?.(rec);
      } catch (e) { log("warn", "session", "hook handle error", { error: String(e).slice(0, 120) }); }
    },
    onPermissionRequest: async (body, signal) => {
      if (permissionHandler) return permissionHandler(body, signal);
      return {};
    },
    onPermissionAbort: (body) => { try { permissionAbortHandler?.(body); } catch { /* ignore */ } },
  });

  let argv: string[];
  let env = buildClaudeEnv(sessionBaseEnv(process.env), cfg.env);
  if (sessionEngine === "agy") {
    const selfCmd = selfCommand();
    try { ensureAgyBridgePlugin({ selfCmd }); } catch (e) { log("warn", "session", "ensure agy bridge plugin failed", { error: String(e).slice(0, 160) }); }
    const agy = resolveAgy({ configAgyPath: cfg.agyPath, runVersion: () => undefined });
    let agyArgs = cfg.agyArgs;
    if (args.profile) {
      const loaded = loadStoredProfile(home, args.profile);
      if (!loaded.ok) throw new Error(loaded.message);
      const plan = prepareAgyProfileLaunch(runDir(args.hostId, home), loaded.profile, args.subModel);
      deleteEnvCaseInsensitive(env, plan.envRemove);
      Object.assign(env, plan.envPatch);
      agyArgs = [...stripModelSettingsArgs(cfg.agyArgs), "--settings", plan.settingsPath, "--model", plan.modelArg];
      log("info", "session", "agy profile applied", { profile: loaded.profile.name, modelArg: plan.modelArg });
    } else {
      // Google OAuth 官方登录模式：显式清理 Gemini API 覆盖环境变量，确保复用本机登录态，
      // 并通过隔离 settings 注入 altScreenMode: "default" 防止 Windows ConPTY 备用屏幕错乱
      env = stripAgyApiKeyEnv(env);
      if (!cfg.agyArgs.some((a) => a === "--settings" || a.startsWith("--settings="))) {
        const defaultSettingsPath = writeAgyDefaultSettings(runDir(args.hostId, home));
        agyArgs = [...cfg.agyArgs, "--settings", defaultSettingsPath];
      }
    }
    argv = buildAgyArgs({
      agyCmd: agy.cmd,
      continueLast: args.continueLast,
      ...(args.resumeId ? { resumeId: args.resumeId } : {}),
      agyArgs,
    });
    env.CLAUDEDOCK_HOOK_URL = hookBase(hooks.port, hookToken);
    env.CLAUDEDOCK_SESSION_ID = args.hostId;
    env.CLAUDEDOCK_HOME = home;
    if (selfCmd.length === 1 && selfCmd[0]) env.CLAUDEDOCK_BIN = selfCmd[0];
  } else if (sessionEngine === "codex") {
    const selfCmd = selfCommand();
    const codex = resolveCodex({ configCodexPath: cfg.codexPath, runVersion: () => undefined });
    const configOverrides: string[] = [
      ...buildCodexHookConfigArgs({ selfCmd }),
      ...buildCodexMcpConfigArgs({ selfCmd }),
    ];
    if (args.profile) {
      const loaded = loadStoredProfile(home, args.profile);
      if (!loaded.ok) throw new Error(loaded.message);
      const plan = prepareCodexProfileLaunch(loaded.profile, args.subModel);
      deleteEnvCaseInsensitive(env, plan.envRemove);
      Object.assign(env, plan.envPatch);
      for (const c of plan.configOverrides) configOverrides.push("-c", c);
      log("info", "session", "codex profile applied", { profile: loaded.profile.name, model: loaded.profile.model });
    } else {
      // ChatGPT OAuth 官方登录模式：清理 API Key 环境变量并强制使用内置 openai 提供商（不修改 ~/.codex/auth.json）
      env = stripCodexApiKeyEnv(env);
      configOverrides.push("-c", 'model_provider="openai"');
      const auth = inspectCodexAuthMode();
      if (auth.mode === "apikey" || auth.mode === "missing") {
        log("info", "session", "codex oauth auth hint", { authMode: auth.mode });
        engine.upsertExternal({
          id: `n-codex-auth-${Date.now()}`,
          ts: Date.now(),
          kind: "notice",
          level: "info",
          text: auth.mode === "apikey"
            ? "检测到本机 ~/.codex/auth.json 当前为 API Key 模式；如需使用 ChatGPT OAuth 官方登录，请在终端执行 codex login（远程服务器用 codex login --device-auth），或改选自定义 API 渠道。"
            : "尚未检测到 Codex 官方登录态；请在终端执行 codex login（远程服务器用 codex login --device-auth），或改选自定义 API 渠道。",
        });
      }
    }
    if (!env.TERM || env.TERM.toLowerCase() === "dumb") {
      env.TERM = "xterm-256color";
    }
    argv = buildCodexArgs({
      codexCmd: codex.cmd,
      continueLast: args.continueLast,
      ...(args.resumeId ? { resumeId: args.resumeId } : {}),
      configOverrides,
      codexArgs: cfg.codexArgs,
    });
    env.CLAUDEDOCK_HOOK_URL = hookBase(hooks.port, hookToken);
    env.CLAUDEDOCK_SESSION_ID = args.hostId;
    env.CLAUDEDOCK_HOME = home;
    if (selfCmd.length === 1 && selfCmd[0]) env.CLAUDEDOCK_BIN = selfCmd[0];
  } else {
    const plugin = createSessionPlugin({ sessionId: args.hostId, home, hookBase: hookBase(hooks.port, hookToken) });
    const mcpConfig = createSessionMcpConfig({ sessionId: args.hostId, home });
    const claude = resolveClaude({ configClaudePath: cfg.claudePath, runVersion: () => undefined });
    const claudeSessionNew = crypto.randomUUID();
    let claudeArgs = cfg.claudeArgs;
    if (args.profile) {
      const loaded = loadStoredProfile(home, args.profile);
      if (!loaded.ok) throw new Error(loaded.message);
      const settingsPath = writeClaudeProfileSettings(runDir(args.hostId, home), loaded.profile, args.subModel);
      claudeArgs = [...stripModelSettingsArgs(cfg.claudeArgs), "--settings", settingsPath];
      log("info", "session", "claude profile applied", { profile: loaded.profile.name, model: loaded.profile.model });
    } else {
      // P19-S3：产品配置了模型档案时，为本会话渲染 settings（state\run\<id>\settings.json，会话结束随 run 目录删除），
      // 并由档案统一指定 --model / --settings；Key 未填写等错误以 ProfileError 抛出（文字不含 Key）
      const profile = readProfile(loadProduct(home));
      if (profile) {
        const settingsPath = writeSessionSettings(runDir(args.hostId, home), profile);
        claudeArgs = [...stripModelSettingsArgs(cfg.claudeArgs), ...profileArgs(profile.model, settingsPath)];
        log("info", "session", "profile applied", { model: profile.model, clearProxy: profile.clearProxyEnv });
        if (profile.clearProxyEnv) env = clearProxyEnv(env);
      }
    }
    argv = buildClaudeArgs({
      claudeCmd: claude.cmd,
      claudeSessionId: claudeSessionNew,
      continueLast: args.continueLast,
      ...(args.resumeId ? { resumeId: args.resumeId } : {}),
      pluginDir: plugin.dir,
      mcpConfig,
      claudeArgs,
    });
  }
  const stdout = process.stdout as unknown as MirrorStdout;
  const initSize = initialPtySize(
    typeof process.stdout.columns === "number" ? { cols: process.stdout.columns, rows: process.stdout.rows ?? 40 } : null,
  );
  const pty: PtyProcess = spawnPty(argv, { cwd: args.cwd, env, cols: initSize.cols, rows: initSize.rows });
  // 无外层真实 TTY 时（Linux headless 启动模式），由 ScreenModel 自动代答 Codex 等 TUI 发出的 DSR 光标查询
  const screen = new ScreenModel(
    initSize.cols,
    initSize.rows,
    process.platform === "win32",
    !process.stdin.isTTY ? (reply) => { try { pty.write(reply); } catch { /* ignore */ } } : undefined,
  );
  screenRef = screen;
  if (sessionEngine === "agy") {
    agyDecisions = new AgyDecisionBridge({
      decisions,
      writePty: (d) => pty.write(d),
      getApplicationCursorKeys: () => screenRef?.applicationCursorKeys ?? false,
      onStateChange: () => sendSummaryThrottled(),
    });
  }
  inputHandler = new InputHandler({
    write: (s) => pty.write(s),
    getApplicationCursorKeys: () => screenRef?.applicationCursorKeys ?? false,
    getBracketedPaste: () => screenRef?.bracketedPaste ?? false,
  });
  const terminal = new TerminalView({
    sessionId: args.hostId, screen,
    send: (to, msg) => link.sendOut(to, msg),
    writePty: (d) => pty.write(d as string),
    resizePty: (c, r) => pty.resize(c, r),
    getWindowSize: () => (mirrorRef ? mirrorRef.windowSize : initSize),
    getLastPcKeyAt: () => (mirrorRef ? mirrorRef.lastPcKeyAt : 0),
    narrowIdleSeconds: cfg.narrowIdleSeconds,
  });
  terminalRef = terminal;

  /**
   * 信任目录提示 → 手机选择卡片（用户 2026-11-23 决定 D13：由用户在手机上点，不自动确认）。
   * 手机回答后，按屏幕上的高亮移动到所选项再回车（实测初始高亮为 No, exit；方向键有效）；
   * 电脑上先处理（对话框从屏幕消失）时撤销卡片，记为电脑处理。
   */
  function openTrustDecision(): void {
    const question = `是否信任目录 ${args.cwd}？`;
    const id = decisions.openLocal({
      kind: "question", toolName: "TrustFolder", title: "是否信任此目录", inputPreview: args.cwd,
      questions: [{ question, header: "信任目录", multiSelect: false, options: [
        { label: TRUST_YES, description: "Yes, I trust this folder" },
        { label: TRUST_NO, description: "No, exit：Claude 退出，会话结束" },
      ] }],
    }, (answer) => {
      if (answer.action !== "answer") return { ok: false, code: "invalid" };
      const pick = Object.values(answer.answers)[0]?.[0];
      if (pick !== TRUST_YES && pick !== TRUST_NO) return { ok: false, code: "invalid" };
      void selectTrustOption(pick === TRUST_YES);
      return { ok: true };
    });
    let missing = 0;
    const watch = setInterval(() => {
      if (!decisions.isLocalOpen(id)) { clearInterval(watch); return; }
      let visible = true;
      try { visible = TRUST_PROMPT_RE.test(screen.visibleText()); } catch { /* ignore */ }
      missing = visible ? 0 : missing + 1;
      if (missing >= 2) { clearInterval(watch); decisions.closeLocal(id, "cancelled", "pc"); }
    }, 500);
    (watch as unknown as { unref?: () => void }).unref?.();
  }
  async function selectTrustOption(yes: boolean): Promise<void> {
    for (let i = 0; i < 6; i++) {
      try { await screen.flush(); } catch { /* ignore */ }
      const t = screen.visibleText();
      if (!TRUST_PROMPT_RE.test(t)) return; // 对话框已不在
      const onYes = /[❯›>●▸]\s*(?:1\.\s*)?(?:Yes,\s*I\s*trust|Trust\s+and\s+continue)/i.test(t);
      const onNo = /[❯›>●▸]\s*(?:2\.\s*)?(?:No,\s*exit|Quit)/i.test(t);
      if ((yes && onYes) || (!yes && onNo)) { pty.write("\r"); return; }
      if (!onYes && !onNo && i > 0) break; // 看不出高亮在哪，不盲按回车
      pty.write(keySequence(trustOptionArrowKey(yes, sessionEngine), screen.applicationCursorKeys));
      await Bun.sleep(600);
    }
    engine.upsertExternal({ id: `n-trust-fail-${Date.now()}`, ts: Date.now(), kind: "notice", level: "warn", text: "无法自动完成信任目录的选择，请在终端面板或电脑窗口中操作" });
  }

  terminal.startStartupWatch(() => engine.state.phase, startedAt, (ev) => {
    if (ev === "bypass_confirm") {
      engine.upsertExternal({ id: `n-bypass-${Date.now()}`, ts: Date.now(), kind: "notice", level: "warn", text: "首次以跳过权限模式启动：请在电脑窗口或终端面板中选择接受（Yes, I accept）" });
      engine.setPhaseExternal("starting", "bypass_confirm");
      link.sendPush("decision");
    } else if (ev === "trust_prompt") {
      engine.upsertExternal({ id: `n-trust-${Date.now()}`, ts: Date.now(), kind: "notice", level: "warn", text: `${agentLabel} 在询问是否信任此目录，请在手机卡片、电脑窗口或终端面板中选择` });
      engine.setPhaseExternal("starting", "startup_prompt");
      openTrustDecision(); // 推送由选择管理发出
    } else {
      engine.upsertExternal({ id: `n-startup-${Date.now()}`, ts: Date.now(), kind: "notice", level: "warn", text: `${agentLabel} 停在启动提示上，请在电脑窗口或终端面板中处理` });
      engine.setPhaseExternal("starting", "startup_prompt");
      link.sendPush("decision");
    }
    link.sendSummary(summary());
  });
  const mirror = new ConsoleMirror({
    pty,
    stdin: process.stdin as never,
    stdout,
    isNarrow: () => terminal.isNarrow,
    onExitNarrow: () => terminal.noteWindowResize(),
    onPcKey: () => terminal.notePcKey(),
    onOutput: (chunk) => {
      screen.push(chunk);
      scheduleScreenReady();
      try { ptyOutputHandler?.(chunk); } catch { /* ignore */ }
    },
  });
  mirrorRef = mirror;
  mirror.start();
  // 斜杠命令等只写 JSONL、不发 Stop 的场景：周期补读，避免命令块漏掉（E8 /model）；
  // 同时对 agy 检查是否已中止回到空闲提示符（如按 Esc 停止后未触发 Stop hook）
  const jsonlPoll = setInterval(() => {
    try { engine.readJsonlNow(); } catch { /* ignore */ }
    if (sessionEngine === "agy" && Date.now() - lastAgyHookAt >= 3000) {
      checkAgyIdleFromScreen(false);
    }
  }, 1000);
  (jsonlPoll as unknown as { unref?: () => void }).unref?.();
  const titlePrefix = sessionEngine === "agy" ? "AGY" : sessionEngine === "codex" ? "Codex" : "Claude";
  try { process.stdout.write(`\x1b]0;${titlePrefix} · ${basename(args.cwd) || args.cwd}\x07`); } catch { /* ignore */ }
  link.connect();
  link.sendClaude(pty.pid);

  let finishing = false;
  let closeRequested = false;
  let resolveExited!: (code: number) => void;
  const exited = new Promise<number>((res) => { resolveExited = res; });

  const signalHandlers: Array<[string, () => void]> = [];
  const onSignal = () => requestClose();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
    try {
      process.on(sig as never, onSignal);
      signalHandlers.push([sig, onSignal]);
    } catch { /* ignore */ }
  }

  function finish(code: number, reason: "exited" | "closed"): void {
    if (finishing) return;
    finishing = true;
    if (screenReadyTimer) { clearTimeout(screenReadyTimer); screenReadyTimer = null; }
    try { clearInterval(jsonlPoll); } catch { /* ignore */ }
    for (const [sig, fn] of signalHandlers) { try { process.removeListener(sig as never, fn as never); } catch { /* ignore */ } }
    phase = "ended";
    try { terminalRef?.dispose(); } catch { /* ignore */ }
    try { screenRef?.dispose(); } catch { /* ignore */ }
    try { agyDecisions?.dispose(); } catch { /* ignore */ }
    try { decisions.dispose(); } catch { /* ignore */ }
    try { engine.dispose(); } catch { /* ignore */ }
    if (summaryTimer) { clearTimeout(summaryTimer); summaryTimer = null; }
    try { link.sendEnded(reason, reason === "exited" ? code : 0); } catch { /* ignore */ }
    try { mirror.stop(); } catch { /* ignore */ }
    try { hooks.stop(); } catch { /* ignore */ }
    removeSessionRun(args.hostId, home);
    // 给守护进程一点时间收到 host.ended 再断开
    setTimeout(() => { try { link.close(); } catch { /* ignore */ } }, 50);
    log("info", "session", "ended", { sessionId: args.hostId, reason, code });
    resolveExited(code);
  }

  function requestClose(): void {
    if (finishing || closeRequested) return;
    closeRequested = true;
    try { pty.kill(); } catch { /* ignore */ }
    // claude 被结束时 pty onExit 触发 finish(0)；兜底定时器避免挂死
    setTimeout(() => finish(0, "closed"), 3000);
  }

  pty.onExit((code) => {
    if (closeRequested) finish(0, "closed");
    else finish(code, "exited");
  });

  log("info", "session", "started", { sessionId: args.hostId, claudePid: pty.pid });

  return {
    sessionId: args.hostId,
    claudePid: pty.pid,
    summary,
    state: () => engine.state,
    hookBase: hooks.base,
    writePcInput: (data: string) => mirror.handlePcInput(data),
    requestClose,
    setBrowserMsgHandler: (fn) => { browserMsgHandler = fn; },
    setSyncHandler: (fn) => { syncHandler = fn; },
    sendOut: (to, msg) => link.sendOut(to, msg),
    sendPush: (kind) => link.sendPush(kind),
    setPermissionHandler: (fn) => { permissionHandler = fn; },
    setPermissionAbortHandler: (fn) => { permissionAbortHandler = fn; },
    setHookEventHandler: (fn) => { hookEventHandler = fn; },
    onPtyOutput: (fn) => { ptyOutputHandler = fn; },
    phoneTexts: () => [...(inputHandler?.phoneTexts ?? [])],
    blockStore: () => blockStore,
    blockEngine: () => engine,
    pendingDecisionCount: () => (pendingCountProvider ? pendingCountProvider() : 0),
    setPendingDecisionCountProvider: (fn) => { pendingCountProvider = fn; },
    setDecisionSyncProvider: (fn) => { decisionSyncProvider = fn; },
    setDecisionRespondHandler: (fn) => { decisionRespondHandler = fn; },
    lastPcKeyAt: () => mirror.lastPcKeyAt,
    ptySize: () => mirror.windowSize,
    resizePty: (cols, rows) => pty.resize(cols, rows),
    screen: () => screen,
    terminal: () => terminal,
    exited,
  };
}

/** session 子命令入口：宿主自身出错才用非 0（配置错误为 2，在 main 中处理） */
export async function runSessionCommand(flags: Record<string, string | boolean>): Promise<number> {
  const parsed = parseSessionArgs(flags);
  if (!parsed) {
    console.error("usage: claudedock session --host-id <uuid> --cwd <dir> --origin pc|phone [--continue]");
    return 2;
  }
  const host = await startSessionHost(parsed);
  return host.exited;
}
