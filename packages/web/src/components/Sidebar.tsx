import { useEffect, useMemo, useState } from "react";
import type { AgentEngine, SessionSummary, WorkspaceSession } from "@claudedock/shared";
import type { HubClient } from "../lib/hub-client";
import { newReqId } from "../lib/hub-client";
import { PHASE_LABEL, dirShortName, formatDuration, pendingCount, sessionDisplayTopic } from "../lib/format";
import { confirmDialog, promptDialog } from "../lib/dialog";
import { navigate } from "../lib/router";
import {
  assignSessionGroup,
  createGroup,
  deleteGroup,
  deleteWorkspaceSession,
  renameGroup,
  setSessionAlias,
  toggleGroupCollapsed,
  useSessionMeta,
} from "../lib/session-meta";
import { MAX_RECOMMENDED_ACTIVE, wakeSleepingSession } from "../lib/wake";
import { engineMeta } from "../lib/engine";
import { hasUpdateIndicator, useStore } from "../state/store";
import SwitchProfileModal, { type SwitchProfileTarget } from "./session/SwitchProfileModal";

type EngineFilter = "all" | AgentEngine;

type SidebarItem =
  | { kind: "live"; sessionId: string; engine: AgentEngine; cwd: string; sortAt: number; live: SessionSummary; ws?: WorkspaceSession }
  | { kind: "sleeping"; sessionId: string; engine: AgentEngine; cwd: string; sortAt: number; ws: WorkspaceSession };

function sortGroupItems(items: SidebarItem[]): SidebarItem[] {
  return [...items].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "live" ? -1 : 1;
    return b.sortAt - a.sortAt;
  });
}

export default function Sidebar({
  client,
  activeSessionId,
  mobileOpen,
  onCloseMobile,
  onSelectSession,
  onNewSession,
  onOpenFiles,
  onOpenSettings,
}: {
  client: HubClient;
  activeSessionId: string | null;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectSession: (id: string) => void;
  onNewSession: (engine?: AgentEngine) => void;
  onOpenFiles: () => void;
  onOpenSettings: () => void;
}) {
  const state = useStore();
  const meta = useSessionMeta();
  const [filter, setFilter] = useState<EngineFilter>("all");
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [wakingId, setWakingId] = useState<string | null>(null);
  const [switchTarget, setSwitchTarget] = useState<SwitchProfileTarget | null>(null);
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);
  const [, setTick] = useState(0);

  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 15000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!menuSessionId) return;
    const onDown = () => setMenuSessionId(null);
    window.addEventListener("click", onDown);
    return () => window.removeEventListener("click", onDown);
  }, [menuSessionId]);

  const allItems = useMemo<SidebarItem[]>(() => {
    const list: SidebarItem[] = [];
    const seen = new Set<string>();
    for (const id of state.sessionOrder) {
      const s = state.sessions[id];
      if (!s) continue;
      seen.add(id);
      const ws = meta.workspaceSessions[id];
      list.push({
        kind: "live",
        sessionId: id,
        engine: s.engine ?? "claude",
        cwd: s.cwd,
        sortAt: ws?.lastActiveAt ?? s.startedAt,
        live: s,
        ...(ws ? { ws } : {}),
      });
    }
    for (const ws of Object.values(meta.workspaceSessions)) {
      if (seen.has(ws.sessionId)) continue;
      if (!ws.hasDialogue || !ws.resumeId) continue;
      list.push({
        kind: "sleeping",
        sessionId: ws.sessionId,
        engine: ws.engine,
        cwd: ws.cwd,
        sortAt: ws.lastActiveAt || ws.startedAt,
        ws,
      });
    }
    return sortGroupItems(list);
  }, [state.sessionOrder, state.sessions, meta.workspaceSessions]);

  const activeCount = state.sessionOrder.length;

  const counts = useMemo(() => {
    let agy = 0;
    let claude = 0;
    let codex = 0;
    for (const item of allItems) {
      if (item.engine === "agy") agy++;
      else if (item.engine === "codex") codex++;
      else claude++;
    }
    return { all: allItems.length, agy, claude, codex };
  }, [allItems]);

  const filtered = useMemo(() => {
    if (filter === "all") return allItems;
    return allItems.filter((item) => item.engine === filter);
  }, [allItems, filter]);

  const { grouped, ungrouped } = useMemo(() => {
    const validGroupIds = new Set(meta.groups.map((g) => g.id));
    const byGroup = new Map<string, SidebarItem[]>();
    for (const g of meta.groups) byGroup.set(g.id, []);
    const loose: SidebarItem[] = [];
    for (const item of filtered) {
      const gid = meta.sessionGroups[item.sessionId];
      if (gid && validGroupIds.has(gid)) {
        byGroup.get(gid)!.push(item);
      } else {
        loose.push(item);
      }
    }
    for (const [gid, arr] of byGroup.entries()) {
      byGroup.set(gid, sortGroupItems(arr));
    }
    return { grouped: byGroup, ungrouped: sortGroupItems(loose) };
  }, [filtered, meta.groups, meta.sessionGroups]);

  async function handleCreateGroup() {
    const name = await promptDialog({
      title: "新建分组",
      placeholder: "输入分组名称，例如：日常项目、实验任务…",
      confirmText: "创建",
    });
    if (name?.trim()) createGroup(name);
  }

  async function handleRenameSession(item: SidebarItem) {
    const fallback = item.kind === "live"
      ? sessionDisplayTopic(item.live, state.blocks[item.sessionId])
      : (item.ws.topic ?? dirShortName(item.cwd));
    const current = meta.aliases[item.sessionId] ?? fallback ?? "";
    const next = await promptDialog({
      title: "重命名会话",
      message: "留空则恢复默认标题。",
      placeholder: "输入新的会话显示名称…",
      defaultValue: current,
      confirmText: "保存",
      allowEmpty: true,
    });
    if (next === null) return;
    setSessionAlias(item.sessionId, next);
  }

  async function handleSleepSession(item: Extract<SidebarItem, { kind: "live" }>) {
    const label = meta.aliases[item.sessionId] ?? dirShortName(item.cwd) ?? item.sessionId.slice(0, 8);
    const phase = state.states[item.sessionId]?.phase ?? item.live.state.phase;
    const busy = phase === "thinking" || phase === "tool" || phase === "compacting";
    const ok = await confirmDialog({
      title: busy ? "中止并休眠会话" : "休眠会话",
      message: busy
        ? `「${label}」正在运行中，休眠会中止当前任务并保留在侧边栏，确定继续？`
        : `确定休眠「${label}」？会话将变灰留在原分组，随时可唤醒继续。`,
      confirmText: busy ? "中止并休眠" : "休眠",
      danger: busy,
    });
    if (!ok) return;
    await client.request({ type: "session.close", v: 1, reqId: newReqId(), sessionId: item.sessionId });
  }

  async function handleWakeSession(item: Extract<SidebarItem, { kind: "sleeping" }>) {
    if (wakingId) return;
    setWakingId(item.sessionId);
    const res = await wakeSleepingSession(client, item.ws, { waitReady: false });
    setWakingId(null);
    if (res.ok) {
      onSelectSession(item.sessionId);
      onCloseMobile();
    } else if (!res.cancelled && res.message) {
      await confirmDialog({
        title: "唤醒失败",
        message: res.message,
        confirmText: "知道了",
        cancelText: "关闭",
      });
    }
  }

  async function handleDeleteSession(item: SidebarItem) {
    const label = meta.aliases[item.sessionId]
      ?? (item.kind === "live" ? sessionDisplayTopic(item.live, state.blocks[item.sessionId]) : item.ws.topic)
      ?? dirShortName(item.cwd)
      ?? item.sessionId.slice(0, 8);
    const ok = await confirmDialog({
      title: "删除会话",
      message: item.kind === "live"
        ? `确定删除会话「${label}」？将同时关闭当前运行中的会话。`
        : `确定从侧边栏移除「${label}」？`,
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return;
    await deleteWorkspaceSession(item.sessionId);
    if (item.sessionId === activeSessionId) {
      navigate("/");
    }
  }

  const now = Date.now();
  const showUpdateDot = hasUpdateIndicator(state);

  function renderSessionItem(item: SidebarItem) {
    const sid = item.sessionId;
    const active = sid === activeSessionId;
    const isSleeping = item.kind === "sleeping";
    const blocks = state.blocks[sid] ?? [];
    const seen = meta.seenBlocks[sid];
    const hasUnread = !isSleeping && !active && typeof seen === "number" && blocks.length > seen;
    const pending = item.kind === "live" ? pendingCount((state.decisions[sid] ?? []).length, item.live.pendingDecisions) : 0;
    const phase = item.kind === "live" ? (state.states[sid]?.phase ?? item.live.state.phase) : "ended";
    const isRunning = item.kind === "live" && (phase === "thinking" || phase === "tool" || phase === "compacting");
    const defaultTitle = item.kind === "live"
      ? (sessionDisplayTopic(item.live, blocks) ?? `新会话 · ${dirShortName(item.cwd) || item.live.title}`)
      : (item.ws.topic ?? `${dirShortName(item.cwd) || item.cwd} · ${sid.slice(0, 6)}`);
    const title = meta.aliases[sid] ?? defaultTitle;
    const eng = engineMeta(item.engine);
    const menuOpen = menuSessionId === sid;
    const isWaking = wakingId === sid;

    return (
      <div
        key={sid}
        className={`session-item${active ? " active" : ""}${isSleeping ? " sleeping" : ""}${pending > 0 ? " has-pending" : ""}`}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData("text/plain", sid);
          e.dataTransfer.effectAllowed = "move";
        }}
        onClick={() => {
          onSelectSession(sid);
          onCloseMobile();
        }}
      >
        <div className="session-item-avatar-wrap">
          <img
            src={eng.icon}
            alt={eng.shortName}
            className="session-item-avatar"
          />
          {isRunning && <span className="session-running-dot" title="运行中" />}
        </div>

        <div className="session-item-body">
          <div className="session-item-top">
            <span className="session-item-title" title={title}>{title}</span>
            {hasUnread && <span className="session-unread-dot" title="有新回复" />}
          </div>
          <div className="session-item-meta">
            <span className="session-item-dir" title={item.cwd}>{dirShortName(item.cwd) || item.cwd}</span>
            <span className="meta-dot">·</span>
            {isSleeping ? (
              <span className="phase-text ph-sleeping">{isWaking ? "唤醒中…" : "已休眠"}</span>
            ) : (
              <span className={`phase-text ph-${phase}`}>{PHASE_LABEL[phase]}</span>
            )}
            <span className="meta-dot">·</span>
            <span>{formatDuration(now - (item.kind === "live" ? item.live.startedAt : item.ws.lastActiveAt))}</span>
          </div>
          {pending > 0 && (
            <div className="session-item-badges">
              <span className="badge badge-decision">{pending} 项待确认</span>
            </div>
          )}
        </div>

        <div className="session-item-menu-wrap" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="session-more-btn"
            aria-label="会话操作"
            onClick={() => setMenuSessionId(menuOpen ? null : sid)}
          >
            ⋯
          </button>
          {menuOpen && (
            <div className="session-pop-menu" role="menu">
              {item.kind === "sleeping" && (
                <button
                  type="button"
                  disabled={!state.deviceOnline || isWaking}
                  onClick={() => { setMenuSessionId(null); void handleWakeSession(item); }}
                >
                  唤醒继续
                </button>
              )}
              <button type="button" onClick={() => { setMenuSessionId(null); void handleRenameSession(item); }}>
                重命名别名
              </button>
              <button
                type="button"
                disabled={!state.deviceOnline}
                onClick={() => {
                  setMenuSessionId(null);
                  const ws = item.ws;
                  const curProf = item.kind === "live" ? (item.live.profile ?? ws?.profile) : item.ws.profile;
                  const resId = item.kind === "live" ? (item.live.claudeSessionId ?? ws?.resumeId) : item.ws.resumeId;
                  setSwitchTarget({
                    sessionId: sid,
                    title,
                    cwd: item.cwd,
                    engine: item.engine,
                    isLive: item.kind === "live",
                    isBusy: isRunning,
                    ...(resId ? { resumeId: resId } : {}),
                    ...(curProf ? { currentProfile: curProf } : {}),
                    ...(ws?.subModel ? { currentSubModel: ws.subModel } : {}),
                  });
                }}
              >
                切换 API 渠道
              </button>
              {meta.groups.length > 0 && (
                <div className="pop-menu-section">
                  <div className="pop-menu-label">移入分组</div>
                  {meta.groups.map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      className={meta.sessionGroups[sid] === g.id ? "selected" : ""}
                      onClick={() => { assignSessionGroup(sid, g.id); setMenuSessionId(null); }}
                    >
                      {g.name}
                    </button>
                  ))}
                  {meta.sessionGroups[sid] && (
                    <button type="button" onClick={() => { assignSessionGroup(sid, null); setMenuSessionId(null); }}>
                      移出分组
                    </button>
                  )}
                </div>
              )}
              {item.kind === "live" && (
                <button
                  type="button"
                  onClick={() => { setMenuSessionId(null); void handleSleepSession(item); }}
                >
                  休眠（释放内存）
                </button>
              )}
              <button
                type="button"
                className="danger"
                onClick={() => { setMenuSessionId(null); void handleDeleteSession(item); }}
              >
                删除
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      {mobileOpen && <div className="sidebar-backdrop" onClick={onCloseMobile} />}
      <aside className={`sidebar${mobileOpen ? " open" : ""}`} aria-label="会话侧边栏">
        <div className="sidebar-header">
          <div className="sidebar-brand">
            <div className="brand-top-row">
              <span className="brand-name">CC-Web Dock</span>
              <span
                className={`active-quota-pill${activeCount >= MAX_RECOMMENDED_ACTIVE ? " warn" : ""}`}
                title={`当前运行中的常驻终端数量（建议不超过 ${MAX_RECOMMENDED_ACTIVE} 个以节省服务器内存）`}
              >
                运行中 {activeCount}/{MAX_RECOMMENDED_ACTIVE}
              </span>
            </div>
            <span className={`device-pill ${state.deviceOnline ? "online" : "offline"}`}>
              <span className="status-dot" />
              {state.device?.name ?? "工作主机"}
              {!state.deviceOnline ? "（离线）" : ""}
            </span>
          </div>
          <button type="button" className="icon-btn-sm sidebar-close-mobile" aria-label="关闭侧栏" onClick={onCloseMobile}>✕</button>
        </div>

        <div className="sidebar-actions">
          <button
            type="button"
            className="btn btn-primary new-chat-btn"
            disabled={!state.deviceOnline}
            onClick={() => onNewSession(filter === "all" ? undefined : filter)}
          >
            ＋ 新建会话
          </button>
          <button
            type="button"
            className="btn new-group-btn"
            title="新建分组"
            aria-label="新建分组"
            onClick={() => void handleCreateGroup()}
          >
            📁+
          </button>
        </div>

        <div className="engine-filter-bar" role="tablist" aria-label="按引擎筛选">
          <button
            type="button"
            role="tab"
            aria-selected={filter === "all"}
            className={filter === "all" ? "filter-pill active" : "filter-pill"}
            onClick={() => setFilter("all")}
          >
            全部 {counts.all}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "agy"}
            title="仅显示 Antigravity (agy) 会话"
            aria-label={`Antigravity (${counts.agy})`}
            className={filter === "agy" ? "filter-pill active" : "filter-pill"}
            onClick={() => setFilter("agy")}
          >
            <img src="/gemini.svg" alt="" className="filter-engine-icon" />
            <span>{counts.agy}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "claude"}
            title="仅显示 Claude Code 会话"
            aria-label={`Claude Code (${counts.claude})`}
            className={filter === "claude" ? "filter-pill active" : "filter-pill"}
            onClick={() => setFilter("claude")}
          >
            <img src="/claude.png" alt="" className="filter-engine-icon" />
            <span>{counts.claude}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "codex"}
            title="仅显示 Codex CLI 会话"
            aria-label={`Codex CLI (${counts.codex})`}
            className={filter === "codex" ? "filter-pill active" : "filter-pill"}
            onClick={() => setFilter("codex")}
          >
            <img src="/codex.svg" alt="" className="filter-engine-icon" />
            <span>{counts.codex}</span>
          </button>
        </div>

        <div
          className="sidebar-list"
          onDragOver={(e) => { e.preventDefault(); }}
          onDrop={(e) => {
            e.preventDefault();
            const sid = e.dataTransfer.getData("text/plain");
            if (sid && !dragOverGroup) assignSessionGroup(sid, null);
            setDragOverGroup(null);
          }}
        >
          {meta.groups.map((g) => {
            const list = grouped.get(g.id) ?? [];
            const liveInGroup = list.filter((x) => x.kind === "live").length;
            return (
              <div
                key={g.id}
                className={`session-group${dragOverGroup === g.id ? " drag-over" : ""}`}
                onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setDragOverGroup(g.id); }}
                onDragLeave={() => { if (dragOverGroup === g.id) setDragOverGroup(null); }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const sid = e.dataTransfer.getData("text/plain");
                  if (sid) assignSessionGroup(sid, g.id);
                  setDragOverGroup(null);
                }}
              >
                <div className="group-head">
                  <button type="button" className="group-toggle" onClick={() => toggleGroupCollapsed(g.id)}>
                    <span className="group-chev">{g.collapsed ? "▸" : "▾"}</span>
                    <span className="group-name">{g.name}</span>
                    <span className="group-count">{liveInGroup > 0 ? `${liveInGroup}/${list.length}` : list.length}</span>
                  </button>
                  <div className="group-ops">
                    <button
                      type="button"
                      className="group-op-btn"
                      title="重命名分组"
                      onClick={() => {
                        void promptDialog({
                          title: "重命名分组",
                          defaultValue: g.name,
                          placeholder: "输入新的分组名称…",
                          confirmText: "保存",
                        }).then((next) => { if (next?.trim()) renameGroup(g.id, next); });
                      }}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      className="group-op-btn"
                      title="删除分组（不删除会话）"
                      onClick={() => {
                        void confirmDialog({
                          title: "删除分组",
                          message: `确定删除分组「${g.name}」？分组内的会话不会关闭，将移回未分组列表。`,
                          confirmText: "删除分组",
                          danger: true,
                        }).then((ok) => { if (ok) deleteGroup(g.id); });
                      }}
                    >
                      ✕
                    </button>
                  </div>
                </div>
                {!g.collapsed && (
                  <div className="group-body">
                    {list.length > 0
                      ? list.map(renderSessionItem)
                      : <div className="group-empty">拖拽会话到此分组</div>}
                  </div>
                )}
              </div>
            );
          })}

          {ungrouped.length > 0 && (
            <div className="session-ungrouped">
              {meta.groups.length > 0 && <div className="section-label">未分组会话</div>}
              {ungrouped.map(renderSessionItem)}
            </div>
          )}

          {filtered.length === 0 && (
            <div className="session-list-empty">
              {allItems.length === 0
                ? "暂无会话，点击上方「＋ 新建会话」开始"
                : "当前筛选条件下暂无会话"}
            </div>
          )}
        </div>

        <div className="sidebar-footer">
          <button
            type="button"
            className="btn sidebar-foot-btn"
            disabled={!state.deviceOnline}
            onClick={() => { onOpenFiles(); onCloseMobile(); }}
          >
            📁 文件
          </button>
          <button
            type="button"
            className="btn sidebar-foot-btn sidebar-settings-btn"
            title={showUpdateDot ? "发现可用更新" : "设置"}
            aria-label={showUpdateDot ? "设置（发现可用更新）" : "设置"}
            onClick={() => { onOpenSettings(); onCloseMobile(); }}
          >
            <span>⚙ 设置</span>
            {showUpdateDot && (
              <span
                className="nav-update-dot"
                title="发现可用更新"
                aria-hidden="true"
              />
            )}
          </button>
        </div>
      </aside>
      {switchTarget && (
        <SwitchProfileModal
          client={client}
          target={switchTarget}
          onClose={() => setSwitchTarget(null)}
        />
      )}
    </>
  );
}
