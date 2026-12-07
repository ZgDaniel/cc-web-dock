import { useSyncExternalStore } from "react";
import type { WorkspaceData, WorkspaceGroup, WorkspaceSession, WorkspaceUpdateOp } from "@claudedock/shared";
import { getBlockCache } from "./block-cache";
import type { HubClient } from "./hub-client";
import { newReqId } from "./hub-client";
import { dedupePaths, normalizePathKey } from "./path-utils";
import { store } from "../state/store";

export type SessionGroup = WorkspaceGroup;

export interface SessionMetaState {
  groups: SessionGroup[];
  sessionGroups: Record<string, string>;
  aliases: Record<string, string>;
  pinnedDirs: string[];
  recentDirs: string[];
  seenBlocks: Record<string, number>;
  /** VPS 同步的冷/热会话元数据表 */
  workspaceSessions: Record<string, WorkspaceSession>;
  syncedFromServer: boolean;
}

const META_KEY = "ccd.meta";
const MIGRATED_KEY = "ccd.meta.migrated.v1";

interface LocalMeta {
  groups: SessionGroup[];
  sessionGroups: Record<string, string>;
  aliases: Record<string, string>;
  pinnedDirs: string[];
  recentDirs: string[];
  seenBlocks: Record<string, number>;
}

const EMPTY_LOCAL: LocalMeta = {
  groups: [],
  sessionGroups: {},
  aliases: {},
  pinnedDirs: [],
  recentDirs: [],
  seenBlocks: {},
};

function loadLocalMeta(): LocalMeta {
  try {
    const raw = localStorage.getItem(META_KEY);
    if (!raw) return { ...EMPTY_LOCAL };
    const parsed = JSON.parse(raw) as Partial<LocalMeta>;
    return {
      groups: Array.isArray(parsed.groups) ? parsed.groups.filter((g) => g && typeof g.id === "string" && typeof g.name === "string") : [],
      sessionGroups: parsed.sessionGroups && typeof parsed.sessionGroups === "object" ? parsed.sessionGroups : {},
      aliases: parsed.aliases && typeof parsed.aliases === "object" ? parsed.aliases : {},
      pinnedDirs: Array.isArray(parsed.pinnedDirs) ? dedupePaths(parsed.pinnedDirs.filter((d): d is string => typeof d === "string")) : [],
      recentDirs: Array.isArray(parsed.recentDirs) ? dedupePaths(parsed.recentDirs.filter((d): d is string => typeof d === "string")) : [],
      seenBlocks: parsed.seenBlocks && typeof parsed.seenBlocks === "object" ? parsed.seenBlocks : {},
    };
  } catch {
    return { ...EMPTY_LOCAL };
  }
}

let localState: LocalMeta = loadLocalMeta();
let boundClient: HubClient | null = null;
let cachedSnapshot: SessionMetaState | null = null;
const listeners = new Set<() => void>();

function saveLocal(): void {
  try { localStorage.setItem(META_KEY, JSON.stringify(localState)); } catch { /* ignore */ }
}

function buildSnapshot(): SessionMetaState {
  const ws: WorkspaceData | null = store.getSnapshot().workspace;
  if (!ws) {
    return {
      groups: localState.groups,
      sessionGroups: localState.sessionGroups,
      aliases: localState.aliases,
      pinnedDirs: localState.pinnedDirs,
      recentDirs: localState.recentDirs,
      seenBlocks: localState.seenBlocks,
      workspaceSessions: {},
      syncedFromServer: false,
    };
  }
  const sessionGroups: Record<string, string> = {};
  const aliases: Record<string, string> = {};
  for (const [sid, rec] of Object.entries(ws.sessions)) {
    if (rec.groupId) sessionGroups[sid] = rec.groupId;
    if (rec.alias) aliases[sid] = rec.alias;
  }
  return {
    groups: ws.groups,
    sessionGroups,
    aliases,
    pinnedDirs: ws.pinnedDirs,
    recentDirs: ws.recentDirs,
    seenBlocks: localState.seenBlocks,
    workspaceSessions: ws.sessions,
    syncedFromServer: true,
  };
}

function invalidate(): void {
  cachedSnapshot = buildSnapshot();
  for (const fn of listeners) fn();
}

// 监听服务端 workspace.state 推送，刷新视图并在首次接入时把老浏览器本地分组/别名迁移到 VPS
let lastWsRef: WorkspaceData | null = null;
store.subscribe(() => {
  const ws = store.getSnapshot().workspace;
  if (ws !== lastWsRef) {
    lastWsRef = ws;
    invalidate();
    if (ws && boundClient) {
      maybeMigrateLocalToServer(boundClient, ws);
    }
  }
});

function maybeMigrateLocalToServer(client: HubClient, ws: WorkspaceData): void {
  try {
    if (localStorage.getItem(MIGRATED_KEY) === "1") return;
    const hasLocal = localState.groups.length > 0
      || Object.keys(localState.aliases).length > 0
      || Object.keys(localState.sessionGroups).length > 0
      || localState.pinnedDirs.length > 0
      || localState.recentDirs.length > 0;
    localStorage.setItem(MIGRATED_KEY, "1");
    if (!hasLocal) return;
    const serverEmpty = ws.groups.length === 0 && ws.pinnedDirs.length === 0;
    if (!serverEmpty && Object.keys(localState.aliases).length === 0) return;
    void client.request({
      type: "workspace.update",
      v: 1,
      reqId: newReqId(),
      payload: {
        op: "import",
        groups: localState.groups,
        sessionGroups: localState.sessionGroups,
        aliases: localState.aliases,
        pinnedDirs: localState.pinnedDirs,
        recentDirs: localState.recentDirs,
      },
    });
  } catch { /* ignore */ }
}

/** 绑定当前 HubClient，使所有分组/别名/删除操作实时同步到 VPS */
export function bindWorkspaceClient(client: HubClient): void {
  boundClient = client;
  const ws = store.getSnapshot().workspace;
  if (ws) maybeMigrateLocalToServer(client, ws);
}

function sendUpdate(payload: WorkspaceUpdateOp): void {
  if (!boundClient) return;
  void boundClient.request({ type: "workspace.update", v: 1, reqId: newReqId(), payload });
}

/**
 * 统一更新入口：
 * - 已接入服务端 workspace 时，直接对 store.workspace 做受控乐观更新（单一真相源），不再写入脱节的本地影子状态；
 * - 离线未收到 workspace 前，回退写入本地 localState。
 */
function mutateMeta(
  onServer: (ws: WorkspaceData) => WorkspaceData,
  onOffline: (local: LocalMeta) => LocalMeta,
  op: WorkspaceUpdateOp,
): void {
  const ws = store.getSnapshot().workspace;
  if (ws) {
    store.set({ workspace: onServer(ws) });
  } else {
    localState = onOffline(localState);
    saveLocal();
    invalidate();
  }
  sendUpdate(op);
}

export function useSessionMeta(): SessionMetaState {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    () => {
      if (!cachedSnapshot) cachedSnapshot = buildSnapshot();
      return cachedSnapshot;
    },
  );
}

export function createGroup(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const id = `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const nextGroup: WorkspaceGroup = { id, name: trimmed, collapsed: false };
  mutateMeta(
    (ws) => ({ ...ws, groups: [...ws.groups, nextGroup] }),
    (local) => ({ ...local, groups: [...local.groups, nextGroup] }),
    { op: "group.create", id, name: trimmed },
  );
  return id;
}

export function renameGroup(groupId: string, name: string): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  mutateMeta(
    (ws) => ({ ...ws, groups: ws.groups.map((g) => (g.id === groupId ? { ...g, name: trimmed } : g)) }),
    (local) => ({ ...local, groups: local.groups.map((g) => (g.id === groupId ? { ...g, name: trimmed } : g)) }),
    { op: "group.rename", groupId, name: trimmed },
  );
}

export function deleteGroup(groupId: string): void {
  mutateMeta(
    (ws) => {
      const sessions: Record<string, WorkspaceSession> = {};
      for (const [sid, rec] of Object.entries(ws.sessions)) {
        if (rec.groupId === groupId) {
          const { groupId: _removed, ...rest } = rec;
          sessions[sid] = rest;
        } else {
          sessions[sid] = rec;
        }
      }
      return { ...ws, groups: ws.groups.filter((g) => g.id !== groupId), sessions };
    },
    (local) => {
      const nextMap: Record<string, string> = {};
      for (const [sid, gid] of Object.entries(local.sessionGroups)) {
        if (gid !== groupId) nextMap[sid] = gid;
      }
      return { ...local, groups: local.groups.filter((g) => g.id !== groupId), sessionGroups: nextMap };
    },
    { op: "group.delete", groupId },
  );
}

export function toggleGroupCollapsed(groupId: string): void {
  const cur = (cachedSnapshot ?? buildSnapshot()).groups.find((g) => g.id === groupId);
  const nextCollapsed = !cur?.collapsed;
  mutateMeta(
    (ws) => ({ ...ws, groups: ws.groups.map((g) => (g.id === groupId ? { ...g, collapsed: nextCollapsed } : g)) }),
    (local) => ({ ...local, groups: local.groups.map((g) => (g.id === groupId ? { ...g, collapsed: nextCollapsed } : g)) }),
    { op: "group.collapse", groupId, collapsed: nextCollapsed },
  );
}

export function assignSessionGroup(sessionId: string, groupId: string | null): void {
  mutateMeta(
    (ws) => {
      const existing = ws.sessions[sessionId];
      if (!existing) return ws;
      const { groupId: _prev, ...rest } = existing;
      const updated: WorkspaceSession = groupId ? { ...rest, groupId } : rest;
      return { ...ws, sessions: { ...ws.sessions, [sessionId]: updated } };
    },
    (local) => {
      const next = { ...local.sessionGroups };
      if (!groupId) delete next[sessionId];
      else next[sessionId] = groupId;
      return { ...local, sessionGroups: next };
    },
    { op: "session.group", sessionId, groupId },
  );
}

export function setSessionAlias(sessionId: string, alias: string): void {
  const trimmed = alias.trim();
  mutateMeta(
    (ws) => {
      const existing = ws.sessions[sessionId];
      if (!existing) return ws;
      const { alias: _prev, ...rest } = existing;
      const updated: WorkspaceSession = trimmed ? { ...rest, alias: trimmed } : rest;
      return { ...ws, sessions: { ...ws.sessions, [sessionId]: updated } };
    },
    (local) => {
      const next = { ...local.aliases };
      if (!trimmed) delete next[sessionId];
      else next[sessionId] = trimmed;
      return { ...local, aliases: next };
    },
    { op: "session.alias", sessionId, alias: trimmed },
  );
}

export async function updateSessionProfile(
  sessionId: string,
  profile: string | null,
  subModel?: string | null,
): Promise<{ ok: boolean; message?: string }> {
  if (!boundClient) return { ok: false, message: "尚未连接服务器" };
  const p = profile?.trim() || null;
  const sm = p ? (subModel?.trim() || null) : null;
  const r = await boundClient.request({
    type: "workspace.update",
    v: 1,
    reqId: newReqId(),
    payload: { op: "session.profile", sessionId, profile: p, subModel: sm },
  });
  return { ok: r.ok, ...(r.message ? { message: r.message } : {}) };
}

export async function deleteWorkspaceSession(sessionId: string): Promise<void> {
  const nextSeen = { ...localState.seenBlocks };
  delete nextSeen[sessionId];
  localState = { ...localState, seenBlocks: nextSeen };
  saveLocal();
  const ws = store.getSnapshot().workspace;
  if (ws && ws.sessions[sessionId]) {
    const sessions = { ...ws.sessions };
    delete sessions[sessionId];
    store.set({ workspace: { ...ws, sessions } });
  }
  store.clearSessionCache(sessionId);
  try {
    await getBlockCache().delete(sessionId);
  } catch { /* ignore */ }
  if (boundClient) {
    await boundClient.request({
      type: "workspace.update",
      v: 1,
      reqId: newReqId(),
      payload: { op: "session.delete", sessionId },
    });
  }
  invalidate();
}

export function togglePinDir(dir: string): void {
  const trimmed = dir.trim();
  if (!trimmed) return;
  const key = normalizePathKey(trimmed);
  if (!key) return;
  const snapshot = cachedSnapshot ?? buildSnapshot();
  const matched = snapshot.pinnedDirs.find((d) => normalizePathKey(d) === key);
  const curPinned = Boolean(matched);
  const nextList = (list: string[]) => (
    curPinned
      ? list.filter((d) => normalizePathKey(d) !== key)
      : [trimmed, ...list.filter((d) => normalizePathKey(d) !== key)]
  );
  mutateMeta(
    (ws) => ({ ...ws, pinnedDirs: nextList(ws.pinnedDirs) }),
    (local) => ({ ...local, pinnedDirs: nextList(local.pinnedDirs) }),
    { op: "dir.pin", dir: matched ?? trimmed, pinned: !curPinned },
  );
}

export function recordRecentDir(dir: string): void {
  const trimmed = dir.trim();
  if (!trimmed) return;
  const key = normalizePathKey(trimmed);
  if (!key) return;
  const nextList = (list: string[]) => [trimmed, ...list.filter((d) => normalizePathKey(d) !== key)].slice(0, 12);
  mutateMeta(
    (ws) => ({ ...ws, recentDirs: nextList(ws.recentDirs) }),
    (local) => ({ ...local, recentDirs: nextList(local.recentDirs) }),
    { op: "dir.recent", dir: trimmed },
  );
}

export function markSessionSeen(sessionId: string, blockCount: number): void {
  if (localState.seenBlocks[sessionId] === blockCount) return;
  localState = { ...localState, seenBlocks: { ...localState.seenBlocks, [sessionId]: blockCount } };
  saveLocal();
  invalidate();
}
