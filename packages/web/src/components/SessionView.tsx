import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import type { SessionState } from "@claudedock/shared";
import type { HubClient } from "../lib/hub-client";
import { newReqId } from "../lib/hub-client";
import { engineMeta } from "../lib/engine";
import { dirShortName, formatTokensCompact, sessionDisplayTopic, stateLine } from "../lib/format";
import { confirmDialog, promptDialog } from "../lib/dialog";
import { markSessionSeen, setSessionAlias, useSessionMeta } from "../lib/session-meta";
import { activeAssistantTurnIndex, buildTimelineItems, latestTasks, roundTarget, userItemIndices } from "../lib/timeline";
import { resolveTransportBanner } from "../lib/input-state";
import { wakeSleepingSession } from "../lib/wake";
import { isTransportReady, useStore } from "../state/store";
import { AssistantTurnBlock, BlockView } from "./chat/blocks";
import DecisionDock from "./chat/DecisionDock";
import FileDrawer from "./files/FileDrawer";
import FilePreviewModal, { type PreviewTarget } from "./files/FilePreviewModal";
import InputBar from "./chat/InputBar";
import KeyboardPanel from "./chat/KeyboardPanel";
import SwitchProfileModal from "./session/SwitchProfileModal";
import TerminalPane from "./chat/TerminalPane";

function TimelineFooter() { return <div style={{ height: 18 }} />; }
const VIRTUOSO_COMPONENTS = { Footer: TimelineFooter };

const ACTIVE_TICK_PHASES = new Set<SessionState["phase"]>([
  "starting", "thinking", "tool", "waiting_decision", "waiting_input", "compacting",
]);

/** 独立状态计时组件：仅在需要跳秒的运行态内部每秒刷新，空闲/休眠/结束时不启定时器，避免整页重渲染 */
function SessionStateLine({
  isSleeping,
  waking,
  sessState,
}: {
  isSleeping: boolean;
  waking: boolean;
  sessState: SessionState | undefined;
}) {
  const [, setTick] = useState(0);
  const shouldTick = Boolean(!isSleeping && sessState && ACTIVE_TICK_PHASES.has(sessState.phase));
  useEffect(() => {
    if (!shouldTick) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [shouldTick]);
  const phase = !isSleeping ? sessState?.phase : undefined;
  const tone = waking || phase === "thinking" || phase === "tool" || phase === "compacting" || phase === "starting"
    ? "active"
    : phase === "waiting_decision"
      ? "warn"
      : "";
  const tooltip = !isSleeping && sessState?.label ? sessState.label : undefined;
  return (
    <span className={`state-line${tone ? ` ${tone}` : ""}`} title={tooltip}>
      {isSleeping
        ? (waking ? "唤醒中…" : "已休眠")
        : (sessState ? stateLine(sessState, Date.now()) : "…")}
    </span>
  );
}

export default function SessionView({
  sessionId,
  client,
  onOpenMenu,
  onSessionClosed,
}: {
  sessionId: string;
  client: HubClient;
  onOpenMenu: () => void;
  onSessionClosed: () => void;
}) {
  const state = useStore();
  const meta = useSessionMeta();
  const summary = state.sessions[sessionId];
  const wsRec = meta.workspaceSessions[sessionId];
  const isSleeping = !summary && !!wsRec;
  const engine = summary?.engine ?? wsRec?.engine;
  const cwd = summary?.cwd ?? wsRec?.cwd;
  const blocks = state.blocks[sessionId] ?? [];
  const items = useMemo(() => buildTimelineItems(blocks), [blocks]);
  const tasks = useMemo(() => latestTasks(blocks), [blocks]);
  const decisions = state.decisions[sessionId] ?? [];
  const artifacts = state.artifacts[sessionId] ?? [];
  const sessState = state.states[sessionId] ?? summary?.state;

  const [termOpen, setTermOpen] = useState(false);
  const [termKbOpen, setTermKbOpen] = useState(true);
  const [chatKbOpen, setChatKbOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [switchProfOpen, setSwitchProfOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [usageDetail, setUsageDetail] = useState(false);
  const [previewFile, setPreviewFile] = useState<PreviewTarget | null>(null);
  const [extAttach, setExtAttach] = useState<Array<{ path: string; name: string; size: number; mime: string }>>([]);
  const [droppedFiles, setDroppedFiles] = useState<File[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [waking, setWaking] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const dragCounter = useRef(0);

  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const userScrollAtRef = useRef(0);
  const [scrollerEl, setScrollerEl] = useState<HTMLElement | null>(null);
  const [seenCount, setSeenCount] = useState(items.length);
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const visibleStartRef = useRef(0);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const bottomLoopRef = useRef(0);

  // 切换会话时重置视图状态并标记已读
  useEffect(() => {
    setTermOpen(false);
    setChatKbOpen(false);
    setMoreMenuOpen(false);
    setWakeError(null);
    setWaking(false);
    stickRef.current = true;
    setAtBottom(true);
    setSeenCount(items.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const close = () => setMoreMenuOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [moreMenuOpen]);

  // 会话进入休眠态时自动关闭终端视图
  useEffect(() => {
    if (isSleeping && termOpen) setTermOpen(false);
  }, [isSleeping, termOpen]);

  useEffect(() => {
    markSessionSeen(sessionId, blocks.length);
  }, [sessionId, blocks.length]);

  const handleOpenFile = useCallback((p: string, n?: string) => {
    setPreviewFile({ path: p, ...(n ? { name: n } : {}) });
  }, []);

  useEffect(() => {
    if (atBottom) setSeenCount(items.length);
    else setSeenCount((prev) => Math.min(prev, items.length));
  }, [atBottom, items.length]);
  const setStick = (v: boolean) => { stickRef.current = v; setAtBottom(v); };
  const pinBottom = () => { const el = scrollerRef.current; if (el && stickRef.current) el.scrollTop = el.scrollHeight; };

  useEffect(() => {
    const el = scrollerEl;
    if (!el) return;
    const markUser = () => { userScrollAtRef.current = Date.now(); };
    const onScroll = () => {
      if (Date.now() - userScrollAtRef.current > 1200) return;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      const s = dist < 48;
      if (s !== stickRef.current) setStick(s);
    };
    const opts = { passive: true } as AddEventListenerOptions;
    for (const ev of ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"]) el.addEventListener(ev, markUser, opts);
    el.addEventListener("scroll", onScroll, opts);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { if (stickRef.current) requestAnimationFrame(pinBottom); }) : null;
    ro?.observe(el);
    return () => {
      for (const ev of ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"]) el.removeEventListener(ev, markUser);
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollerEl]);

  useEffect(() => {
    if (decisions.some((d) => d.viaTerminal)) {
      setTermOpen(true);
      setTermKbOpen(true);
    }
  }, [decisions]);

  const newCount = Math.max(0, items.length - seenCount);
  const userIdx = useMemo(() => userItemIndices(items), [items]);
  const activeTurnIdx = useMemo(() => activeAssistantTurnIndex(items), [items]);

  function jumpRound(dir: 1 | -1) {
    bottomLoopRef.current++;
    const target = roundTarget(userIdx, visibleStartRef.current, dir);
    if (target === "bottom") { scrollToBottom(); return; }
    if (target !== null) {
      setStick(false);
      virtuosoRef.current?.scrollToIndex({ index: target, align: "start", behavior: "smooth" });
    }
  }

  function scrollToTop() {
    bottomLoopRef.current++;
    setStick(false);
    virtuosoRef.current?.scrollToIndex({ index: 0, align: "start", behavior: "auto" });
  }

  function scrollToBottom() {
    setStick(true);
    virtuosoRef.current?.scrollToIndex({ index: "LAST", align: "end", behavior: "auto" });
    let n = 0;
    const token = ++bottomLoopRef.current;
    const step = () => {
      if (token !== bottomLoopRef.current) return;
      const el = scrollerRef.current;
      if (el) el.scrollTop = el.scrollHeight;
      if (++n < 12) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  async function sleepSession() {
    const phase = sessState?.phase;
    const busy = phase === "thinking" || phase === "tool" || phase === "compacting";
    const willKeepCold = Boolean(wsRec?.hasDialogue || summary?.topic || blocks.length > 0);
    const ok = await confirmDialog({
      title: busy ? "中止并休眠会话" : (willKeepCold ? "休眠会话" : "关闭空白会话"),
      message: busy
        ? "AI 正在运行中，休眠会中止当前任务，会话将保留在原分组随时可唤醒。确定继续？"
        : willKeepCold
          ? "休眠后会话将变灰留在原分组，随时可唤醒继续。"
          : "该会话尚未产生对话，确定直接关闭？",
      confirmText: busy ? "中止并休眠" : (willKeepCold ? "休眠" : "关闭"),
      danger: busy,
    });
    if (!ok) return;
    const r = await client.request({ type: "session.close", v: 1, reqId: newReqId(), sessionId });
    if (r.ok && !willKeepCold) onSessionClosed();
  }

  async function handleWake(waitReady: boolean): Promise<boolean> {
    if (!wsRec || waking) return false;
    setWaking(true);
    setWakeError(null);
    const res = await wakeSleepingSession(client, wsRec, { waitReady });
    setWaking(false);
    if (!res.ok) {
      if (!res.cancelled && res.message) setWakeError(res.message);
      return false;
    }
    return true;
  }

  async function renameCurrent() {
    const cur = meta.aliases[sessionId] ?? sessionDisplayTopic(summary, blocks) ?? wsRec?.topic ?? "";
    const next = await promptDialog({
      title: "重命名会话",
      message: "留空则恢复默认标题。",
      placeholder: "输入新的会话显示名称…",
      defaultValue: cur,
      confirmText: "保存",
      allowEmpty: true,
    });
    if (next !== null) setSessionAlias(sessionId, next);
  }

  const displayTopic = meta.aliases[sessionId] ?? sessionDisplayTopic(summary, blocks) ?? wsRec?.topic;
  const headTitle = displayTopic ?? dirShortName(cwd) ?? summary?.title ?? sessionId.slice(0, 8);
  const shortId = sessionId.slice(0, 6);
  const eng = engineMeta(engine);
  const activeProfile = summary?.profile ?? wsRec?.profile;
  const transportReady = isTransportReady(state);
  const transportBanner = resolveTransportBanner(state);
  const sessionPhaseKnown = isSleeping || sessState !== undefined;
  const isBusyPhase = !isSleeping && (sessState?.phase === "thinking" || sessState?.phase === "tool" || sessState?.phase === "compacting");
  const ctxUsage = summary?.contextUsage;
  const ctxPct = ctxUsage && ctxUsage.limit > 0 ? Math.min(100, Math.floor((ctxUsage.used / ctxUsage.limit) * 100)) : null;
  const ctxLevel = ctxPct !== null ? (ctxPct > 90 ? "danger" : ctxPct > 75 ? "warn" : "normal") : null;

  return (
    <section
      className="chat-main"
      onDragEnter={(e) => {
        if (isSleeping || !e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        dragCounter.current++;
        setDragActive(true);
      }}
      onDragOver={(e) => {
        if (isSleeping || !e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (isSleeping || !e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        dragCounter.current = Math.max(0, dragCounter.current - 1);
        if (dragCounter.current === 0) setDragActive(false);
      }}
      onDrop={(e) => {
        if (isSleeping || !e.dataTransfer?.files?.length) return;
        e.preventDefault();
        dragCounter.current = 0;
        setDragActive(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length) setDroppedFiles(files);
      }}
    >
      {dragActive && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-card">📎 松开鼠标上传文件或图片到当前会话</div>
        </div>
      )}

      <header className="chat-header">
        <div className="chat-header-top">
          <div className="chat-header-left">
            <button type="button" className="icon-btn-sm mobile-menu-btn" aria-label="打开会话列表" onClick={onOpenMenu}>☰</button>
            <img
              src={eng.icon}
              alt={eng.shortName}
              title={eng.name}
              className={`head-engine-icon${isSleeping ? " muted-icon" : ""}`}
            />
            <div className="chat-title-row">
              <button type="button" className="chat-title-btn" title="点击重命名会话" onClick={() => void renameCurrent()}>
                {headTitle}
              </button>
              {isSleeping && <span className="badge badge-sleeping">已休眠</span>}
            </div>
          </div>

          <div className="chat-header-actions desktop-head-actions">
            {isSleeping ? (
              <button
                type="button"
                className="btn btn-primary head-btn"
                disabled={!transportReady || waking}
                onClick={() => void handleWake(false)}
              >
                {waking ? "唤醒中…" : "唤醒"}
              </button>
            ) : (
              <>
                <button type="button" className="btn head-btn" disabled={!transportReady} onClick={() => setFilesOpen(true)}>
                  文件{artifacts.length > 0 ? ` (${artifacts.length})` : ""}
                </button>
                <button
                  type="button"
                  className={termOpen ? "btn btn-primary head-btn" : "btn head-btn"}
                  onClick={() => { setTermOpen((o) => !o); setTermKbOpen(true); }}
                >
                  {termOpen ? "返回对话" : "终端"}
                </button>
                <button type="button" className="btn head-btn sleep-head-btn" aria-label="休眠会话" onClick={() => void sleepSession()}>
                  休眠
                </button>
              </>
            )}
          </div>

          <div className="chat-header-actions mobile-head-actions">
            {isSleeping ? (
              <button
                type="button"
                className="btn btn-primary head-btn"
                disabled={!transportReady || waking}
                onClick={() => void handleWake(false)}
              >
                {waking ? "唤醒中…" : "唤醒"}
              </button>
            ) : (
              <button
                type="button"
                className={termOpen ? "btn btn-primary head-btn" : "btn head-btn"}
                onClick={() => { setTermOpen((o) => !o); setTermKbOpen(true); }}
              >
                {termOpen ? "对话" : "终端"}
              </button>
            )}
            <div className="head-more-wrap" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="btn head-btn head-more-btn"
                aria-label="更多操作"
                aria-expanded={moreMenuOpen}
                onClick={() => setMoreMenuOpen((o) => !o)}
              >
                ⋯
              </button>
              {moreMenuOpen && (
                <div className="head-more-menu" role="menu">
                  {!isSleeping && (
                    <button
                      type="button"
                      disabled={!transportReady}
                      onClick={() => { setMoreMenuOpen(false); setFilesOpen(true); }}
                    >
                      📁 文件与产物{artifacts.length > 0 ? ` (${artifacts.length})` : ""}
                    </button>
                  )}
                  {cwd && engine && (
                    <button
                      type="button"
                      disabled={!transportReady}
                      onClick={() => { setMoreMenuOpen(false); setSwitchProfOpen(true); }}
                    >
                      ⚡ 切换 API 渠道
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => { setMoreMenuOpen(false); void renameCurrent(); }}
                  >
                    ✎ 重命名会话
                  </button>
                  {!isSleeping && (
                    <button
                      type="button"
                      className="danger"
                      onClick={() => { setMoreMenuOpen(false); void sleepSession(); }}
                    >
                      💤 休眠会话（释放内存）
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="chat-sub-row">
          <SessionStateLine isSleeping={isSleeping} waking={waking} sessState={sessState} />
          {ctxUsage && ctxPct !== null && (
            <button
              type="button"
              className={`context-pill${ctxLevel && ctxLevel !== "normal" ? ` ${ctxLevel}` : ""}`}
              title={`上下文窗口水位 ${ctxPct}%（${formatTokensCompact(ctxUsage.used)} / ${formatTokensCompact(ctxUsage.limit)}，点击切换显示）`}
              onClick={() => setUsageDetail((v) => !v)}
            >
              {usageDetail
                ? `${formatTokensCompact(ctxUsage.used)}/${formatTokensCompact(ctxUsage.limit)}`
                : `${ctxPct}%`}
            </button>
          )}
          {cwd && <span className="head-cwd-pill" title={cwd}>{dirShortName(cwd)}</span>}
          {cwd && engine && (
            <button
              type="button"
              className={activeProfile ? "head-profile-pill active-prof" : "head-profile-pill default-prof"}
              title={activeProfile ? `当前 API 渠道：${activeProfile}（点击切换）` : "点击切换 API 渠道"}
              disabled={!transportReady}
              onClick={() => setSwitchProfOpen(true)}
            >
              {activeProfile && <span className="head-profile-bolt" aria-hidden="true">⚡</span>}
              <span className="head-profile-name">
                {activeProfile || eng.defaultProfilePillLabel}
              </span>
              <span className="head-profile-caret" aria-hidden="true">▾</span>
            </button>
          )}
          {summary?.model && <span className="head-meta" title={summary.model}>· {summary.model}</span>}
          <span className="head-meta head-id">#{shortId}</span>
        </div>
      </header>

      {transportBanner && (
        <div className="conn-banner" role="status">
          {transportBanner}
        </div>
      )}

      {wakeError && (
        <div className="conn-banner err-banner" role="alert">
          <span>{wakeError}</span>
          <button type="button" className="btn mini-action" onClick={() => setWakeError(null)}>关闭</button>
        </div>
      )}

      <div className="session-main">
        {termOpen && !isSleeping ? (
          <TerminalPane sessionId={sessionId} client={client} />
        ) : (
          <>
            {tasks && (
              <section className="tasks-pin">
                <button type="button" className="tool-head" onClick={() => setTasksOpen((o) => !o)} aria-expanded={tasksOpen}>
                  <span className="tool-title">
                    ☑ 任务 {tasks.items.filter((i) => i.status === "completed").length}/{tasks.items.length}
                    {(() => { const cur = tasks.items.find((i) => i.status === "in_progress"); return cur ? ` · 正在：${cur.text}` : ""; })()}
                  </span>
                  <span className="tool-chev">{tasksOpen ? "▾" : "▸"}</span>
                </button>
                {tasksOpen && (
                  <ul className="tasks-list">
                    {tasks.items.map((i) => (
                      <li key={i.id} className={`task-${i.status}`}>
                        {i.status === "completed" ? "✓ " : i.status === "in_progress" ? "◌ " : "○ "}
                        {i.text}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            <div className="timeline-wrap">
              {items.length === 0 ? (
                <div className="chat-empty-hint">
                  {isSleeping ? (
                    <p>会话已休眠，直接发消息或点击「唤醒」即可继续。</p>
                  ) : (
                    <>
                      <p>会话已就绪，在下方输入消息开始对话。</p>
                      <p className="muted">输入 <code>/</code> 可唤起常用命令，支持粘贴图片或拖入文件。</p>
                    </>
                  )}
                </div>
              ) : (
                <Virtuoso
                  key={sessionId}
                  ref={virtuosoRef}
                  className="timeline"
                  data={items}
                  computeItemKey={(_, item) => (item.type === "assistant-turn" ? item.id : item.block.id)}
                  followOutput={() => (stickRef.current ? "auto" : false)}
                  totalListHeightChanged={() => { if (stickRef.current) requestAnimationFrame(pinBottom); }}
                  components={VIRTUOSO_COMPONENTS}
                  rangeChanged={(r) => { visibleStartRef.current = r.startIndex; }}
                  scrollerRef={(el) => { const h = el instanceof HTMLElement ? el : null; scrollerRef.current = h; setScrollerEl(h); }}
                  itemContent={(idx, item) => (
                    <div className="timeline-item">
                      <div className="timeline-inner">
                        {item.type === "assistant-turn"
                          ? (
                            <AssistantTurnBlock
                              item={item}
                              sessionId={sessionId}
                              client={client}
                              engine={engine}
                              isLastTurn={idx === activeTurnIdx}
                              sessionBusy={isBusyPhase}
                              sessionPhaseKnown={sessionPhaseKnown}
                              onOpenFile={handleOpenFile}
                            />
                          )
                          : <BlockView block={item.block} sessionId={sessionId} client={client} engine={engine} onOpenFile={handleOpenFile} />}
                      </div>
                    </div>
                  )}
                />
              )}

              {items.length > 0 && (
                <div className="round-nav">
                  <button type="button" className="round-btn" title="回到顶部" aria-label="回到顶部" onClick={scrollToTop}>⤒</button>
                  <button type="button" className="round-btn" title="上一轮" aria-label="上一轮" onClick={() => jumpRound(-1)}>↑</button>
                  <button type="button" className="round-btn" title="下一轮" aria-label="下一轮" onClick={() => jumpRound(1)}>↓</button>
                  <button type="button" className="round-btn" title="回到底部" aria-label="回到底部" onClick={scrollToBottom}>⤓</button>
                </div>
              )}

              {!atBottom && newCount > 0 && (
                <button type="button" className="btn btn-primary new-btn" onClick={scrollToBottom}>
                  ↓ {newCount} 条新消息
                </button>
              )}
            </div>
          </>
        )}
      </div>

      <footer className="session-foot">
        <div className="session-foot-inner">
          {!isSleeping && (
            <DecisionDock
              sessionId={sessionId}
              decisions={decisions}
              client={client}
              onOpenTerminal={() => { setTermOpen(true); setTermKbOpen(true); }}
            />
          )}
          {termOpen && !isSleeping ? (
            termKbOpen ? (
              <KeyboardPanel key={`kb-terminal-${sessionId}`} sessionId={sessionId} client={client} onClose={() => setTermKbOpen(false)} />
            ) : (
              <div className="kb-collapsed">
                <button type="button" className="btn" onClick={() => setTermKbOpen(true)}>⌨ 展开键盘</button>
                <button type="button" className="btn btn-primary" onClick={() => setTermOpen(false)}>返回对话</button>
              </div>
            )
          ) : (
            <>
              {chatKbOpen && !isSleeping && (
                <div className="chat-kb-drawer">
                  <KeyboardPanel key={`kb-chat-drawer-${sessionId}`} sessionId={sessionId} client={client} onClose={() => setChatKbOpen(false)} />
                </div>
              )}
              <InputBar
                key={sessionId}
                sessionId={sessionId}
                client={client}
                engine={engine}
                sleeping={isSleeping}
                waking={waking}
                onWakeBeforeSend={() => handleWake(true)}
                onWakeOnly={() => void handleWake(false)}
                kbExpanded={chatKbOpen}
                onToggleKb={() => setChatKbOpen((o) => !o)}
                onSlashInteractive={() => { setTermOpen(true); setTermKbOpen(true); }}
                externalAttachments={extAttach}
                onConsumeExternal={() => setExtAttach([])}
                droppedFiles={droppedFiles}
                onConsumeDropped={() => setDroppedFiles([])}
              />
            </>
          )}
        </div>
      </footer>

      {filesOpen && !isSleeping && (
        <FileDrawer
          sessionId={sessionId}
          client={client}
          onClose={() => setFilesOpen(false)}
          onAttachPath={(ref) => setExtAttach((prev) => [...prev, ref])}
        />
      )}
      {previewFile && (
        <FilePreviewModal
          target={previewFile}
          sessionId={sessionId}
          client={client}
          onClose={() => setPreviewFile(null)}
          onAttachPath={(ref) => setExtAttach((prev) => [...prev, ref])}
        />
      )}
      {switchProfOpen && cwd && engine && (
        <SwitchProfileModal
          client={client}
          target={{
            sessionId,
            title: headTitle,
            cwd,
            engine,
            isLive: !isSleeping,
            isBusy: isBusyPhase,
            ...(summary?.claudeSessionId || wsRec?.resumeId ? { resumeId: summary?.claudeSessionId || wsRec?.resumeId } : {}),
            ...(activeProfile ? { currentProfile: activeProfile } : {}),
            ...(wsRec?.subModel ? { currentSubModel: wsRec.subModel } : {}),
          }}
          onClose={() => setSwitchProfOpen(false)}
        />
      )}
    </section>
  );
}
