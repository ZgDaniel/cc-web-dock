import type { AgentEngine, WorkspaceSession } from "@claudedock/shared";
import type { HubClient } from "./hub-client";
import { newReqId } from "./hub-client";
import { confirmDialog } from "./dialog";
import { updateSessionProfile } from "./session-meta";
import { store } from "../state/store";

/** 当前 VPS 舒适并发上限（约 520MB/会话，3.8GB 内存建议最多 4 个活跃终端） */
export const MAX_RECOMMENDED_ACTIVE = 4;

/** 活跃会话达到上限时弹出温和提醒（仍允许用户选择继续打开） */
export async function confirmActiveLimitIfNeeded(activeCount?: number): Promise<boolean> {
  const count = activeCount ?? store.getSnapshot().sessionOrder.length;
  if (count < MAX_RECOMMENDED_ACTIVE) return true;
  return confirmDialog({
    title: `当前已有 ${count} 个运行中会话`,
    message: `为避免服务器内存吃紧，建议先休眠一个闲置会话再启动新终端（建议同时保持不超过 ${MAX_RECOMMENDED_ACTIVE} 个）。仍要继续打开吗？`,
    confirmText: "继续打开",
    cancelText: "先去休眠",
  });
}

/** 等待刚拉起的会话完成启动并进入可输入态（非 starting） */
export function waitSessionReady(sessionId: string, timeoutMs = 15000): Promise<boolean> {
  const isReady = () => {
    const snap = store.getSnapshot();
    const s = snap.sessions[sessionId];
    if (!s) return false;
    const phase = snap.states[sessionId]?.phase ?? s.state.phase;
    return phase !== "starting" && phase !== "ended";
  };
  if (isReady()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      unsub();
      clearTimeout(timer);
      resolve(ok);
    };
    const unsub = store.subscribe(() => {
      if (isReady()) finish(true);
    });
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

export interface WakeResult {
  ok: boolean;
  cancelled?: boolean;
  message?: string;
}

function sendSessionOpen(
  client: HubClient,
  opts: { sessionId: string; cwd: string; engine: AgentEngine; resumeId?: string; profile?: string; subModel?: string },
) {
  return client.request({
    type: "session.open",
    v: 1,
    reqId: newReqId(),
    cwd: opts.cwd,
    continueLast: false,
    engine: opts.engine,
    sessionId: opts.sessionId,
    ...(opts.resumeId ? { resumeId: opts.resumeId } : {}),
    ...(opts.profile ? { profile: opts.profile } : {}),
    ...(opts.subModel ? { subModel: opts.subModel } : {}),
  });
}

/**
 * 原位唤醒一个已休眠的冷会话：
 * 1. 检查并发活跃终端护栏
 * 2. 请求 Agent 预检磁盘历史并拉起终端（复用同一个 sessionId）
 * 3. 若历史已被 CLI 清理（resume_not_found），弹窗询问是否在同目录原位新开继续
 */
export async function wakeSleepingSession(
  client: HubClient,
  wsSession: WorkspaceSession,
  opts: { waitReady?: boolean } = {},
): Promise<WakeResult> {
  if (store.getSnapshot().sessions[wsSession.sessionId]) {
    return { ok: true };
  }
  const allow = await confirmActiveLimitIfNeeded();
  if (!allow) return { ok: false, cancelled: true };

  const baseOpen = {
    sessionId: wsSession.sessionId,
    cwd: wsSession.cwd,
    engine: wsSession.engine,
    ...(wsSession.profile ? { profile: wsSession.profile } : {}),
    ...(wsSession.subModel ? { subModel: wsSession.subModel } : {}),
  };
  const res = await sendSessionOpen(client, {
    ...baseOpen,
    ...(wsSession.resumeId ? { resumeId: wsSession.resumeId } : {}),
  });

  if (res.ok) {
    if (opts.waitReady) {
      const ready = await waitSessionReady(wsSession.sessionId);
      if (!ready) {
        return { ok: false, message: "会话已启动，但 CLI 正在初始化或等待终端确认，请稍候重试或切到终端查看" };
      }
    }
    return { ok: true };
  }

  if (res.code === "resume_not_found") {
    const openFresh = await confirmDialog({
      title: "历史上下文已过期",
      message: `${res.message ?? "该会话的底层上下文已被 CLI 清理，无法直接续接原记忆。"}旧聊天记录仍可在此回看。是否直接在同目录开启新会话（沿用当前标题和分组）？`,
      confirmText: "原位新开会话",
      cancelText: "保留只读",
    });
    if (!openFresh) return { ok: false, cancelled: true };

    const freshRes = await sendSessionOpen(client, baseOpen);
    if (!freshRes.ok) {
      return { ok: false, message: freshRes.message ?? "原位新开会话失败" };
    }
    if (opts.waitReady) {
      const ready = await waitSessionReady(wsSession.sessionId);
      if (!ready) {
        return { ok: false, message: "新会话已启动，但 CLI 仍在初始化中，请稍候重试" };
      }
    }
    return { ok: true };
  }

  return { ok: false, message: res.message ?? `唤醒失败（${res.code ?? "unknown"}）` };
}

/** 等待旧活跃终端进程彻底退出（用于运行中会话切换渠道后安全原位重启） */
export function waitSessionClosed(sessionId: string, timeoutMs = 8000): Promise<boolean> {
  if (!store.getSnapshot().sessions[sessionId]) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      unsub();
      clearTimeout(timer);
      resolve(ok);
    };
    const unsub = store.subscribe(() => {
      if (!store.getSnapshot().sessions[sessionId]) finish(true);
    });
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

export interface SwitchProfileOptions {
  sessionId: string;
  cwd: string;
  engine: AgentEngine;
  resumeId?: string;
  isLive: boolean;
  profile: string | null;
  subModel: string | null;
  wakeOrRestart: boolean;
}

/**
 * 切换已有会话的 API 渠道：
 * - 已休眠会话：先保存新渠道绑定；若选择立即唤醒，则带新渠道原位唤醒。
 * - 运行中会话：先优雅休眠旧终端，待退出后自动以新渠道 + 原上下文原位拉起（符合 CLI 原生进程启动加载语义）。
 */
export async function switchSessionProfile(client: HubClient, opts: SwitchProfileOptions): Promise<WakeResult> {
  const snap = store.getSnapshot();
  const live = snap.sessions[opts.sessionId];
  const wsRec = snap.workspace?.sessions[opts.sessionId];
  const effectiveResumeId = live?.claudeSessionId || wsRec?.resumeId || opts.resumeId;
  const profile = opts.profile?.trim() || null;
  const subModel = profile ? (opts.subModel?.trim() || null) : null;

  // 冷会话路径
  if (!opts.isLive || !live) {
    const saved = await updateSessionProfile(opts.sessionId, profile, subModel);
    if (!saved.ok) return { ok: false, message: saved.message ?? "保存渠道失败" };
    if (!opts.wakeOrRestart) return { ok: true };
    const wsTarget: WorkspaceSession = {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      engine: opts.engine,
      ...(effectiveResumeId ? { resumeId: effectiveResumeId } : {}),
      ...(profile ? { profile } : {}),
      ...(subModel ? { subModel } : {}),
      startedAt: wsRec?.startedAt ?? Date.now(),
      lastActiveAt: Date.now(),
      hasDialogue: true,
    };
    return wakeSleepingSession(client, wsTarget, { waitReady: false });
  }

  // 运行中会话路径：先更新 workspace 绑定，再关闭旧终端并原位重启
  await updateSessionProfile(opts.sessionId, profile, subModel);
  const closeRes = await client.request({
    type: "session.close",
    v: 1,
    reqId: newReqId(),
    sessionId: opts.sessionId,
  });
  if (!closeRes.ok) {
    return { ok: false, message: closeRes.message ?? "关闭旧会话失败" };
  }
  const closed = await waitSessionClosed(opts.sessionId, 8000);
  if (!closed) {
    return { ok: false, message: "等待旧终端关闭超时，请稍后手动唤醒" };
  }

  const baseReopen = {
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    engine: opts.engine,
    ...(profile ? { profile } : {}),
    ...(subModel ? { subModel } : {}),
  };
  const reopen = await sendSessionOpen(client, {
    ...baseReopen,
    ...(effectiveResumeId ? { resumeId: effectiveResumeId } : {}),
  });
  if (reopen.ok) return { ok: true };

  if (reopen.code === "resume_not_found") {
    const fresh = await sendSessionOpen(client, baseReopen);
    if (fresh.ok) return { ok: true };
    return { ok: false, message: fresh.message ?? "使用新渠道重启会话失败" };
  }
  return { ok: false, message: reopen.message ?? `重启会话失败（${reopen.code ?? "unknown"}）` };
}
