import { useSyncExternalStore } from "react";
import { APP_VERSION, type AgentEngine, type AgentMsg, type ArtifactItem, type Block, type ChannelsStatusView, type Decision, type DevConfigView, type ProfileSummary, type SessionState, type SessionSummary, type TerminalFrame, type UpdateStatus, type WorkspaceData } from "@claudedock/shared";
import { computeUpdateSummary, getDefaultUpdateRepo, isSafeHttpUrl, isVersionAtLeast, normalizeUpdateRepo } from "../lib/updater";

export type ConnStatus = "idle" | "connecting" | "open" | "closed" | "error";
export interface DeviceInfo {
  name: string; workDirs: string[]; allowAnyDir: boolean;
  defaultEngine?: AgentEngine; engines?: AgentEngine[];
  agentVersion?: string;
  updateRepo?: string;
  canSelfUpdate?: boolean;
}
export interface ClosedNote { outcome: string; by: string; at: number; sessionId?: string; title?: string }

export type UpdateSource = "agent" | "hub" | "github-manifest" | "github-api" | "web";

export interface UpdateState {
  checking: boolean;
  applyingAgent: boolean;
  /** 发起 Agent 升级时记录的目标版本，供重启重连后自动收口判定 */
  applyingTargetVersion: string | null;
  status: UpdateStatus;
  webVersion: string;
  deployedWebVersion: string | null;
  deployedWebBuildId: string | null;
  webReloadAvailable: boolean;
  latestVersion: string | null;
  required: boolean;
  repo: string;
  releaseUrl: string | null;
  publishedAt: string | null;
  notes: string | null;
  checkedAt: number | null;
  message: string | null;
  error: string | null;
  rolledBack: boolean;
  source: UpdateSource | null;
}

export const initialUpdateState: UpdateState = {
  checking: false,
  applyingAgent: false,
  applyingTargetVersion: null,
  status: "idle",
  webVersion: APP_VERSION,
  deployedWebVersion: null,
  deployedWebBuildId: null,
  webReloadAvailable: false,
  latestVersion: null,
  required: false,
  repo: getDefaultUpdateRepo(),
  releaseUrl: null,
  publishedAt: null,
  notes: null,
  checkedAt: null,
  message: null,
  error: null,
  rolledBack: false,
  source: null,
};

export interface WebState {
  conn: ConnStatus;
  deviceId: string | null;
  browserId: string | null;
  deviceOnline: boolean;
  hubVersion: string | null;
  /** 只来自凭据问题：未配对、1008 关闭（token 无效或已轮换）、有 k 却解密失败 */
  authError: string | null;
  /** 非阻塞的最近错误（Hub error 帧等），不影响页面使用 */
  lastError: string | null;
  device: DeviceInfo | null;
  sessions: Record<string, SessionSummary>;
  sessionOrder: string[];
  blocks: Record<string, Block[]>;
  lastSeq: Record<string, number>;
  states: Record<string, SessionState>;
  decisions: Record<string, Decision[]>;
  closedNotes: Record<string, ClosedNote>;
  terminalFrames: Record<string, TerminalFrame>;
  terminalStatus: Record<string, { open: boolean; narrow: boolean; cols: number; rows: number }>;
  fullResults: Record<string, { content: string; truncated: boolean }>;
  artifacts: Record<string, ArtifactItem[]>;
  workspace: WorkspaceData | null;
  profiles: ProfileSummary[];
  profileModels: Record<string, { models: string[]; error?: string; reqId: string }>;
  devConfigResult: { reqId: string; path: string; exists: boolean; config: DevConfigView } | null;
  channels: ChannelsStatusView | null;
  channelBindCode: { reqId: string; code: string; ttlMinutes: number; expiresAt: number } | null;
  update: UpdateState;
}

export type AppState = WebState;

export const initialState: WebState = {
  conn: "idle", deviceId: null, browserId: null, deviceOnline: false, hubVersion: null, authError: null, lastError: null,
  device: null, sessions: {}, sessionOrder: [], blocks: {}, lastSeq: {}, states: {},
  decisions: {}, closedNotes: {}, terminalFrames: {}, terminalStatus: {}, fullResults: {}, artifacts: {},
  workspace: null, profiles: [], profileModels: {}, devConfigResult: null, channels: null, channelBindCode: null,
  update: initialUpdateState,
};

/** 单一权威传输可用态：仅当 WebSocket 已连通且工作主机在线时允许发送与交互 */
export function isTransportReady(state: Pick<WebState, "conn" | "deviceOnline">): boolean {
  return state.conn === "open" && state.deviceOnline;
}

/** 派生判断：是否应在侧栏设置入口显示更新红点（存在已部署新版待刷新，或三端任一端发现新版本） */
export function hasUpdateIndicator(state: Pick<WebState, "hubVersion" | "device" | "update">): boolean {
  const u = state.update;
  if (u.webReloadAvailable) return true;
  return computeUpdateSummary({
    webVersion: u.webVersion,
    hubVersion: state.hubVersion,
    agentVersion: state.device?.agentVersion ?? null,
    latestVersion: u.latestVersion,
    webReloadAvailable: u.webReloadAvailable,
  }).hasAnyUpdate;
}

/** 纯函数：合并会话产物清单（按路径不区分大小写去重，按修改时间倒序） */
export function mergeArtifacts(existing: ArtifactItem[], incoming: ArtifactItem[], reset: boolean): ArtifactItem[] {
  const byPath = new Map<string, ArtifactItem>();
  if (!reset) for (const a of existing) byPath.set(a.path.toLowerCase(), a);
  for (const a of incoming) byPath.set(a.path.toLowerCase(), a);
  return [...byPath.values()].sort((a, b) => b.mtime - a.mtime);
}

/** 纯函数：按 id 合并块，同 id 取 seq 更大者，按 order 再按 seq 排序。reset=true 时以 incoming 为全量。 */
export function mergeBlocks(existing: Block[], incoming: Block[], reset: boolean): Block[] {
  const byId = new Map<string, Block>();
  if (!reset) for (const b of existing) byId.set(b.id, b);
  for (const b of incoming) {
    const prev = byId.get(b.id);
    if (!prev || b.seq >= prev.seq) byId.set(b.id, b);
  }
  return [...byId.values()].sort((a, b) => a.order - b.order || a.seq - b.seq);
}

/** 纯函数：lastSeq = 块中最大 seq，无块为 0。 */
export function computeLastSeq(blocks: Block[]): number {
  let max = 0;
  for (const b of blocks) if (b.seq > max) max = b.seq;
  return max;
}

export function knownFromBlocks(blocks: Record<string, Block[]>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [sid, list] of Object.entries(blocks)) {
    const s = computeLastSeq(list);
    if (s > 0) out[sid] = s;
  }
  return out;
}

/** 纯函数：把一条 AgentMsg 应用到状态，返回新状态。 */
export function applyAgentMsg(state: WebState, msg: AgentMsg): WebState {
  switch (msg.type) {
    case "snapshot": {
      // 快照是在线会话列表的唯一依据：快照里没有的会话（离线期间已结束）从列表移除
      const sessions: Record<string, SessionSummary> = {};
      const states: Record<string, SessionState> = {};
      for (const s of msg.sessions) { sessions[s.sessionId] = s; states[s.sessionId] = s.state; }
      const live = new Set(msg.sessions.map((s) => s.sessionId));
      const kept = state.sessionOrder.filter((id) => live.has(id));
      const decisions: Record<string, Decision[]> = {};
      for (const [sid, list] of Object.entries(state.decisions)) if (live.has(sid)) decisions[sid] = list;

      let nextUpdate = state.update;
      const normalizedRepo = normalizeUpdateRepo(msg.device.updateRepo);
      if (normalizedRepo && normalizedRepo !== nextUpdate.repo) {
        nextUpdate = { ...nextUpdate, repo: normalizedRepo };
      }

      // Agent 升级重启重连闭环：重新收到 snapshot 时核对新版 agentVersion
      if (nextUpdate.applyingAgent || nextUpdate.status === "restarting") {
        const target = nextUpdate.applyingTargetVersion ?? nextUpdate.latestVersion;
        if (msg.device.agentVersion && target && isVersionAtLeast(msg.device.agentVersion, target)) {
          nextUpdate = {
            ...nextUpdate,
            checking: false,
            applyingAgent: false,
            applyingTargetVersion: null,
            status: "done",
            error: null,
            rolledBack: false,
            message: `Agent 已成功升级至 v${msg.device.agentVersion}，活跃会话保持在线`,
            source: "agent",
          };
        } else if (nextUpdate.status === "restarting") {
          nextUpdate = {
            ...nextUpdate,
            checking: false,
            applyingAgent: false,
            applyingTargetVersion: null,
            status: "error",
            rolledBack: true,
            error: "重启后版本未变化，已自动回滚至原版本",
            message: "更新未生效，已自动回滚至原版本，服务正常运行",
            source: "agent",
          };
        }
      }

      return {
        ...state, device: msg.device, deviceOnline: true,
        sessions,
        sessionOrder: [...new Set([...kept, ...msg.sessions.map((s) => s.sessionId)])],
        states,
        decisions,
        update: nextUpdate,
      };
    }
    case "session.upsert": {
      const s = msg.session;
      return {
        ...state,
        sessions: { ...state.sessions, [s.sessionId]: s },
        sessionOrder: state.sessionOrder.includes(s.sessionId) ? state.sessionOrder : [...state.sessionOrder, s.sessionId],
        states: { ...state.states, [s.sessionId]: s.state },
      };
    }
    case "session.removed": {
      const sessions = { ...state.sessions }; delete sessions[msg.sessionId];
      const decisions = { ...state.decisions }; delete decisions[msg.sessionId];
      return { ...state, sessions, sessionOrder: state.sessionOrder.filter((x) => x !== msg.sessionId), decisions };
    }
    case "blocks": {
      const merged = mergeBlocks(state.blocks[msg.sessionId] ?? [], msg.blocks, msg.reset);
      return { ...state, blocks: { ...state.blocks, [msg.sessionId]: merged }, lastSeq: { ...state.lastSeq, [msg.sessionId]: computeLastSeq(merged) } };
    }
    case "state": {
      const cur = state.sessions[msg.sessionId];
      const sessions = cur ? { ...state.sessions, [msg.sessionId]: { ...cur, state: msg.state } } : state.sessions;
      return { ...state, sessions, states: { ...state.states, [msg.sessionId]: msg.state } };
    }
    case "decision.open": {
      const list = (state.decisions[msg.sessionId] ?? []).filter((d) => d.decisionId !== msg.decision.decisionId);
      list.push(msg.decision); list.sort((a, b) => a.createdAt - b.createdAt);
      return { ...state, decisions: { ...state.decisions, [msg.sessionId]: list } };
    }
    case "decision.pending": {
      // 权威清单：直接替换（重连后清掉离线期间已被处理的卡片，P18-S6）
      const list = [...msg.decisions].sort((a, b) => a.createdAt - b.createdAt);
      return { ...state, decisions: { ...state.decisions, [msg.sessionId]: list } };
    }
    case "decision.closed": {
      const all = state.decisions[msg.sessionId] ?? [];
      const closed = all.find((d) => d.decisionId === msg.decisionId);
      const list = all.filter((d) => d.decisionId !== msg.decisionId);
      return {
        ...state,
        decisions: { ...state.decisions, [msg.sessionId]: list },
        closedNotes: {
          ...state.closedNotes,
          [msg.decisionId]: { outcome: msg.outcome, by: msg.by, at: Date.now(), sessionId: msg.sessionId, ...(closed ? { title: closed.title } : {}) },
        },
      };
    }
    case "terminal.frame": {
      // 与旧 LiveTerminal 一致：baseFrameId=0 为全量，否则按行合并到上一帧
      const incoming = msg as TerminalFrame;
      const prev = state.terminalFrames[msg.sessionId];
      const dense = (rows: number, updates: TerminalFrame["lines"], base?: TerminalFrame["lines"]): TerminalFrame["lines"] => {
        const byRow = new Map<number, TerminalFrame["lines"][number]["cells"]>();
        if (base) for (const l of base) byRow.set(l.row, l.cells);
        for (const l of updates) byRow.set(l.row, l.cells);
        return Array.from({ length: rows }, (_, row) => ({ row, cells: byRow.get(row) ?? [] }));
      };
      let lines: TerminalFrame["lines"];
      if (incoming.baseFrameId === 0) {
        lines = dense(incoming.rows, incoming.lines);
      } else if (
        prev
        && prev.epoch === incoming.epoch
        && prev.cols === incoming.cols
        && prev.rows === incoming.rows
        && (prev.frameId === incoming.baseFrameId || prev.baseFrameId === 0)
      ) {
        lines = dense(incoming.rows, incoming.lines, prev.lines);
      } else {
        // 缺基帧时尽力合并，避免画面空白
        lines = dense(incoming.rows, incoming.lines, prev?.lines);
      }
      const merged: TerminalFrame = { ...incoming, lines, baseFrameId: 0 };
      return { ...state, terminalFrames: { ...state.terminalFrames, [msg.sessionId]: merged } };
    }
    case "terminal.status":
      return { ...state, terminalStatus: { ...state.terminalStatus, [msg.sessionId]: { open: msg.open, narrow: msg.narrow, cols: msg.cols, rows: msg.rows } } };
    case "block.full.result":
      return { ...state, fullResults: { ...state.fullResults, [`${msg.sessionId}:${msg.blockId}`]: { content: msg.content, truncated: msg.truncated } } };
    case "artifacts":
      return { ...state, artifacts: { ...state.artifacts, [msg.sessionId]: mergeArtifacts(state.artifacts[msg.sessionId] ?? [], msg.items, msg.reset) } };
    case "workspace.state":
      return { ...state, workspace: msg.workspace };
    case "profile.state":
      return { ...state, profiles: msg.profiles };
    case "profile.models.result":
      return {
        ...state,
        profileModels: {
          ...state.profileModels,
          [msg.name]: { models: msg.models, ...(msg.error ? { error: msg.error } : {}), reqId: msg.reqId },
        },
      };
    case "devconfig.result":
      return {
        ...state,
        devConfigResult: { reqId: msg.reqId, path: msg.path, exists: msg.exists, config: msg.config },
      };
    case "channel.state":
      return { ...state, channels: msg.channels };
    case "channel.bindcode.result":
      return {
        ...state,
        channelBindCode: { reqId: msg.reqId, code: msg.code, ttlMinutes: msg.ttlMinutes, expiresAt: msg.expiresAt },
      };
    case "update.state": {
      const prev = state.update;
      const isProgress =
        msg.status === "downloading"
        || msg.status === "verifying"
        || msg.status === "installing"
        || msg.status === "restarting";
      const isTerminal = msg.status === "done" || msg.status === "error" || msg.status === "idle";
      const nextApplying = isProgress ? true : msg.status === "checking" ? prev.applyingAgent : false;
      const nextTarget = isProgress
        ? (msg.latestVersion ?? prev.applyingTargetVersion ?? prev.latestVersion)
        : msg.status === "checking"
          ? prev.applyingTargetVersion
          : null;
      const nextRepo = normalizeUpdateRepo(msg.repo) ?? prev.repo;
      const nextReleaseUrl = msg.releaseUrl !== undefined
        ? (isSafeHttpUrl(msg.releaseUrl) ? msg.releaseUrl.trim() : null)
        : prev.releaseUrl;
      const nextDevice = state.device
        ? {
            ...state.device,
            agentVersion: msg.agentVersion,
            canSelfUpdate: msg.canSelfUpdate,
            updateRepo: nextRepo,
          }
        : state.device;
      const nextUpdate: UpdateState = {
        ...prev,
        checking: msg.status === "checking" && !nextApplying,
        applyingAgent: nextApplying,
        applyingTargetVersion: nextTarget,
        status: msg.status,
        repo: nextRepo,
        latestVersion: msg.latestVersion !== undefined ? msg.latestVersion.trim().replace(/^v/i, "") : prev.latestVersion,
        required: msg.required !== undefined ? msg.required : prev.required,
        releaseUrl: nextReleaseUrl,
        publishedAt: msg.publishedAt !== undefined ? msg.publishedAt : prev.publishedAt,
        notes: msg.notes !== undefined ? msg.notes : prev.notes,
        checkedAt: msg.checkedAt !== undefined ? msg.checkedAt : prev.checkedAt,
        message: msg.message !== undefined ? msg.message : (isTerminal && msg.status === "error" ? null : prev.message),
        error: msg.status === "error" ? (msg.error ?? msg.message ?? "更新失败") : null,
        rolledBack: msg.status === "error" ? Boolean(msg.rolledBack) : false,
        source: "agent",
      };
      return { ...state, device: nextDevice, update: nextUpdate };
    }
    case "ack":
      return state;
    default:
      return state;
  }
}

/** 会话摘要缓存（localStorage），用于电脑离线时显示会话列表 */
export const SESSION_CACHE_KEY = "cd.sessions";
export interface SessionCache { device: DeviceInfo | null; sessions: Record<string, SessionSummary>; sessionOrder: string[] }

/** 纯函数：从状态生成会话摘要缓存的 JSON 文本。 */
export function serializeSessionCache(state: Pick<WebState, "device" | "sessions" | "sessionOrder">): string {
  return JSON.stringify({ device: state.device, sessions: state.sessions, sessionOrder: state.sessionOrder } satisfies SessionCache);
}

/** 纯函数：解析会话摘要缓存；格式不对时返回 null。 */
export function parseSessionCache(raw: string | null): SessionCache | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<SessionCache>;
    if (!v || typeof v !== "object" || !v.sessions || typeof v.sessions !== "object" || !Array.isArray(v.sessionOrder)) return null;
    const sessionOrder = v.sessionOrder.filter((id): id is string => typeof id === "string" && !!v.sessions![id]);
    return { device: v.device ?? null, sessions: v.sessions as Record<string, SessionSummary>, sessionOrder };
  } catch { return null; }
}

type Listener = () => void;

export class WebStore {
  private state: WebState = initialState;
  private listeners = new Set<Listener>();
  getSnapshot = (): WebState => this.state;
  subscribe = (fn: Listener): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private emit(): void { for (const fn of [...this.listeners]) fn(); }
  set(patch: Partial<WebState>): void { this.state = { ...this.state, ...patch }; this.emit(); }
  setUpdate(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, update: { ...this.state.update, ...patch } };
    this.emit();
  }
  apply(msg: AgentMsg): void { const n = applyAgentMsg(this.state, msg); if (n !== this.state) { this.state = n; this.emit(); } }
  /** 用缓存的会话摘要种子化（电脑离线时首页仍可进入会话查看缓存块）；已收到快照时不覆盖。 */
  seedSessions(cache: SessionCache): void {
    if (this.state.sessionOrder.length || this.state.device) return;
    const states: Record<string, SessionState> = { ...this.state.states };
    for (const s of Object.values(cache.sessions)) states[s.sessionId] = s.state;
    this.state = { ...this.state, device: cache.device, sessions: { ...cache.sessions }, sessionOrder: [...cache.sessionOrder], states };
    this.emit();
  }
  /** 用缓存块种子化（离线查看 + hello known），不覆盖已有更新数据。 */
  seedBlocks(sessionId: string, blocks: Block[]): void {
    const merged = mergeBlocks(blocks, this.state.blocks[sessionId] ?? [], false);
    this.state = { ...this.state, blocks: { ...this.state.blocks, [sessionId]: merged }, lastSeq: { ...this.state.lastSeq, [sessionId]: computeLastSeq(merged) } };
    this.emit();
  }
  /** 彻底删除会话时，清理其内存中的块与 seq 记录 */
  clearSessionCache(sessionId: string): void {
    const blocks = { ...this.state.blocks }; delete blocks[sessionId];
    const lastSeq = { ...this.state.lastSeq }; delete lastSeq[sessionId];
    const states = { ...this.state.states }; delete states[sessionId];
    const terminalFrames = { ...this.state.terminalFrames }; delete terminalFrames[sessionId];
    const terminalStatus = { ...this.state.terminalStatus }; delete terminalStatus[sessionId];
    this.state = { ...this.state, blocks, lastSeq, states, terminalFrames, terminalStatus };
    this.emit();
  }
}

export const store = new WebStore();

const EMPTY_ARTIFACTS: ArtifactItem[] = [];

export function useStore(): WebState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/** 细粒度订阅单个会话的产物数组，避免无关会话/终端帧更新触发每条消息重渲染 */
export function useSessionArtifacts(sessionId: string | undefined): ArtifactItem[] {
  return useSyncExternalStore(
    store.subscribe,
    () => (sessionId ? (store.getSnapshot().artifacts[sessionId] ?? EMPTY_ARTIFACTS) : EMPTY_ARTIFACTS),
    () => EMPTY_ARTIFACTS,
  );
}
