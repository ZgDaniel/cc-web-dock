import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEngine, SessionSummary, WorkspaceData, WorkspaceSession, WorkspaceUpdateOp } from "@claudedock/shared";
import { WorkspaceDataSchema } from "@claudedock/shared";
import { atomicWriteFileSync } from "../atomic-write";
import { stateDir } from "../paths";
import { log } from "../log";

/** 归一化目录去重键：Windows 路径或 win32 下统一斜杠、去尾分隔符并忽略大小写 */
export function normalizeDirKey(dir: string, platform: NodeJS.Platform = process.platform): string {
  const t = dir.trim();
  if (!t) return "";
  if (platform === "win32" || /^[a-zA-Z]:[\\/]/.test(t)) {
    const unified = t.replace(/\//g, "\\").replace(/\\+$/, "");
    // 盘符根目录如 C:\ 保留反斜杠
    return (/^[a-zA-Z]:$/.test(unified) ? `${unified}\\` : unified).toLowerCase();
  }
  const stripped = t.replace(/\/+$/, "");
  return stripped || "/";
}

export function workspaceFilePath(home: string): string {
  return join(stateDir(home), "workspace.json");
}

function emptyWorkspace(): WorkspaceData {
  return {
    version: 1,
    updatedAt: Date.now(),
    groups: [],
    sessions: {},
    pinnedDirs: [],
    recentDirs: [],
  };
}

export interface WorkspaceStoreOptions {
  home: string;
  onChange?: (workspace: WorkspaceData) => void;
  /** 删除正在运行的会话时由调用方触发关闭终端进程 */
  onCloseSession?: (sessionId: string) => void;
}

/**
 * VPS 端工作区持久化存储：
 * 统一管理分组、会话别名、冷会话书签、置顶/常用目录，并在多设备（PC/手机）间实时同步。
 */
export class WorkspaceStore {
  private file: string;
  private data: WorkspaceData;
  private onChange?: (workspace: WorkspaceData) => void;
  private onCloseSession?: (sessionId: string) => void;
  /** 正在被用户显式删除的会话 ID，避免紧随其后的 host.close 回调重新把它保留为冷会话 */
  private deletingIds = new Set<string>();

  constructor(opts: WorkspaceStoreOptions) {
    this.file = workspaceFilePath(opts.home);
    this.onChange = opts.onChange;
    this.onCloseSession = opts.onCloseSession;
    this.data = this.load();
  }

  private load(): WorkspaceData {
    if (!existsSync(this.file)) return emptyWorkspace();
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      const parsed = WorkspaceDataSchema.safeParse(raw);
      if (parsed.success) return parsed.data;
      log("warn", "workspace", "invalid workspace.json, starting empty", { error: parsed.error.message.slice(0, 160) });
    } catch (e) {
      log("warn", "workspace", "read workspace.json failed", { error: String(e).slice(0, 160) });
    }
    return emptyWorkspace();
  }

  private save(broadcast = true): void {
    this.data.updatedAt = Date.now();
    try {
      atomicWriteFileSync(this.file, JSON.stringify(this.data, null, 2));
    } catch (e) {
      log("warn", "workspace", "save workspace.json failed", { error: String(e).slice(0, 160) });
    }
    if (broadcast) {
      try { this.onChange?.(this.snapshot()); } catch { /* ignore */ }
    }
  }

  snapshot(): WorkspaceData {
    return structuredClone(this.data);
  }

  /** 启动新会话或唤醒冷会话时预登记槽位元数据，并记住该引擎最近一次选用的 API 渠道 */
  noteSessionOpened(opts: { sessionId: string; cwd: string; engine: AgentEngine; resumeId?: string; profile?: string; subModel?: string }): void {
    this.deletingIds.delete(opts.sessionId);
    const now = Date.now();
    const prev = this.data.sessions[opts.sessionId];
    const profile = opts.profile !== undefined ? (opts.profile.trim() || undefined) : prev?.profile;
    const subModel = opts.subModel !== undefined ? (opts.subModel.trim() || undefined) : prev?.subModel;
    const next: WorkspaceSession = {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      engine: opts.engine,
      ...(opts.resumeId ?? prev?.resumeId ? { resumeId: opts.resumeId ?? prev?.resumeId } : {}),
      ...(profile ? { profile } : {}),
      ...(subModel ? { subModel } : {}),
      ...(prev?.alias ? { alias: prev.alias } : {}),
      ...(prev?.topic ? { topic: prev.topic } : {}),
      ...(prev?.groupId ? { groupId: prev.groupId } : {}),
      startedAt: prev?.startedAt ?? now,
      lastActiveAt: now,
      hasDialogue: Boolean(prev?.hasDialogue || opts.resumeId),
    };
    this.data.sessions[opts.sessionId] = next;
    if (!opts.resumeId) {
      // 新建会话时记忆该引擎最近使用的渠道（空字符串代表默认/OAuth）
      this.data.lastProfile = { ...(this.data.lastProfile ?? {}), [opts.engine]: opts.profile?.trim() ?? "" };
    }
    // 同步维护 recentDirs
    this.recordRecentDirInternal(opts.cwd);
    this.save(true);
  }

  /** 收到活跃会话的摘要更新时，同步最新底层会话 ID（支持 /clear 换新 ID）、主题与是否有真实对话 */
  noteSessionSummary(s: SessionSummary): void {
    if (this.deletingIds.has(s.sessionId)) return;
    const prev = this.data.sessions[s.sessionId];
    const engine: AgentEngine = s.engine ?? prev?.engine ?? "claude";
    const resumeChanged = Boolean(prev?.resumeId && s.claudeSessionId && prev.resumeId !== s.claudeSessionId);
    const resumeId = s.claudeSessionId || prev?.resumeId;
    const topic = s.topic || (resumeChanged ? undefined : prev?.topic);
    const profile = s.profile ?? prev?.profile;
    // 判定有过对话：存在主题、或已产生对话块、或此前已有对话（如从冷会话唤醒）
    const hasDialogue = Boolean(prev?.hasDialogue || s.topic || s.lastSeq > 0);
    const changed = !prev
      || prev.cwd !== s.cwd
      || prev.engine !== engine
      || prev.resumeId !== resumeId
      || prev.topic !== topic
      || prev.profile !== profile
      || prev.hasDialogue !== hasDialogue;
    if (!changed) return;
    this.data.sessions[s.sessionId] = {
      sessionId: s.sessionId,
      cwd: s.cwd,
      engine,
      ...(resumeId ? { resumeId } : {}),
      ...(profile ? { profile } : {}),
      ...(prev?.subModel ? { subModel: prev.subModel } : {}),
      ...(prev?.alias ? { alias: prev.alias } : {}),
      ...(topic ? { topic } : {}),
      ...(prev?.groupId ? { groupId: prev.groupId } : {}),
      startedAt: prev?.startedAt ?? s.startedAt,
      lastActiveAt: Date.now(),
      hasDialogue,
    };
    this.save(true);
  }

  /** 收到会话块时标记已产生真实对话并刷新活跃时间（轻量节流，仅状态变化时落盘） */
  noteSessionActivity(sessionId: string): void {
    if (this.deletingIds.has(sessionId)) return;
    const rec = this.data.sessions[sessionId];
    if (!rec) return;
    const now = Date.now();
    if (!rec.hasDialogue || now - rec.lastActiveAt > 30_000) {
      rec.hasDialogue = true;
      rec.lastActiveAt = now;
      this.save(true);
    }
  }

  /**
   * 活跃会话结束（休眠 / /exit / 崩溃 / 服务重启）：
   * - 若已被用户显式删除，或从未产生过对话且无有效底层会话 ID，则直接清理不留僵尸卡片；
   * - 否则保留为冷会话书签（停留在原分组中，等待随时按需唤醒）。
   */
  noteSessionRemoved(sessionId: string): void {
    if (this.deletingIds.delete(sessionId)) return;
    const rec = this.data.sessions[sessionId];
    if (!rec) return;
    if (!rec.hasDialogue || !rec.resumeId) {
      delete this.data.sessions[sessionId];
      this.save(true);
      return;
    }
    rec.lastActiveAt = Date.now();
    this.save(true);
  }

  private recordRecentDirInternal(dir: string): void {
    const trimmed = dir.trim();
    if (!trimmed) return;
    const key = normalizeDirKey(trimmed);
    this.data.recentDirs = [trimmed, ...this.data.recentDirs.filter((d) => normalizeDirKey(d) !== key)].slice(0, 12);
  }

  applyUpdate(op: WorkspaceUpdateOp, liveSession?: SessionSummary): { ok: true } | { ok: false; code: string; message: string } {
    switch (op.op) {
      case "group.create": {
        const name = op.name.trim();
        if (!name) return { ok: false, code: "invalid", message: "分组名称不能为空" };
        const id = op.id?.trim() || `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        if (this.data.groups.some((g) => g.id === id)) {
          return { ok: false, code: "invalid", message: "分组 ID 已存在" };
        }
        this.data.groups.push({ id, name, collapsed: false });
        this.save(true);
        return { ok: true };
      }
      case "group.rename": {
        const name = op.name.trim();
        if (!name) return { ok: false, code: "invalid", message: "分组名称不能为空" };
        const g = this.data.groups.find((x) => x.id === op.groupId);
        if (!g) return { ok: false, code: "not_found", message: "分组不存在" };
        g.name = name;
        this.save(true);
        return { ok: true };
      }
      case "group.delete": {
        const idx = this.data.groups.findIndex((x) => x.id === op.groupId);
        if (idx < 0) return { ok: false, code: "not_found", message: "分组不存在" };
        this.data.groups.splice(idx, 1);
        for (const s of Object.values(this.data.sessions)) {
          if (s.groupId === op.groupId) delete s.groupId;
        }
        this.save(true);
        return { ok: true };
      }
      case "group.collapse": {
        const g = this.data.groups.find((x) => x.id === op.groupId);
        if (!g) return { ok: false, code: "not_found", message: "分组不存在" };
        g.collapsed = op.collapsed;
        this.save(true);
        return { ok: true };
      }
      case "session.alias": {
        const rec = this.ensureSessionRecord(op.sessionId, liveSession);
        if (!rec) return { ok: false, code: "not_found", message: "会话不存在" };
        const trimmed = op.alias.trim();
        if (trimmed) rec.alias = trimmed;
        else delete rec.alias;
        this.save(true);
        return { ok: true };
      }
      case "session.group": {
        if (op.groupId && !this.data.groups.some((g) => g.id === op.groupId)) {
          return { ok: false, code: "not_found", message: "目标分组不存在" };
        }
        const rec = this.ensureSessionRecord(op.sessionId, liveSession);
        if (!rec) return { ok: false, code: "not_found", message: "会话不存在" };
        if (op.groupId) rec.groupId = op.groupId;
        else delete rec.groupId;
        this.save(true);
        return { ok: true };
      }
      case "session.profile": {
        const rec = this.ensureSessionRecord(op.sessionId, liveSession);
        if (!rec) return { ok: false, code: "not_found", message: "会话不存在" };
        const p = op.profile?.trim();
        if (p) rec.profile = p;
        else delete rec.profile;
        const sm = op.subModel?.trim();
        if (p && sm) rec.subModel = sm;
        else delete rec.subModel;
        this.save(true);
        return { ok: true };
      }
      case "session.delete": {
        this.deletingIds.add(op.sessionId);
        if (this.data.sessions[op.sessionId]) {
          delete this.data.sessions[op.sessionId];
        }
        try { this.onCloseSession?.(op.sessionId); } catch { /* ignore */ }
        // 若不是运行中会话，立刻清除 deletingIds（若在运行中，留给 noteSessionRemoved 消费，兜底 10 秒清理）
        if (!liveSession) {
          this.deletingIds.delete(op.sessionId);
        } else {
          const t = setTimeout(() => this.deletingIds.delete(op.sessionId), 10_000);
          (t as unknown as { unref?: () => void }).unref?.();
        }
        this.save(true);
        return { ok: true };
      }
      case "dir.pin": {
        const dir = op.dir.trim();
        if (!dir) return { ok: false, code: "invalid", message: "目录不能为空" };
        const key = normalizeDirKey(dir);
        const has = this.data.pinnedDirs.some((d) => normalizeDirKey(d) === key);
        if (op.pinned && !has) this.data.pinnedDirs = [dir, ...this.data.pinnedDirs];
        if (!op.pinned && has) this.data.pinnedDirs = this.data.pinnedDirs.filter((d) => normalizeDirKey(d) !== key);
        this.save(true);
        return { ok: true };
      }
      case "dir.recent": {
        this.recordRecentDirInternal(op.dir);
        this.save(true);
        return { ok: true };
      }
      case "import": {
        // 首次从旧浏览器 localStorage 迁移：只补充缺失的分组、别名、分组归属和目录，不覆盖已有数据
        let changed = false;
        if (Array.isArray(op.groups)) {
          for (const g of op.groups) {
            if (!this.data.groups.some((x) => x.id === g.id)) {
              this.data.groups.push({ id: g.id, name: g.name, ...(g.collapsed ? { collapsed: true } : {}) });
              changed = true;
            }
          }
        }
        const validGroupIds = new Set(this.data.groups.map((g) => g.id));
        if (op.sessionGroups) {
          for (const [sid, gid] of Object.entries(op.sessionGroups)) {
            const rec = this.data.sessions[sid];
            if (rec && !rec.groupId && validGroupIds.has(gid)) {
              rec.groupId = gid;
              changed = true;
            }
          }
        }
        if (op.aliases) {
          for (const [sid, alias] of Object.entries(op.aliases)) {
            const rec = this.data.sessions[sid];
            const trimmed = alias.trim();
            if (rec && !rec.alias && trimmed) {
              rec.alias = trimmed;
              changed = true;
            }
          }
        }
        if (Array.isArray(op.pinnedDirs)) {
          for (const d of op.pinnedDirs) {
            const key = normalizeDirKey(d);
            if (key && !this.data.pinnedDirs.some((x) => normalizeDirKey(x) === key)) {
              this.data.pinnedDirs.push(d.trim());
              changed = true;
            }
          }
        }
        if (Array.isArray(op.recentDirs)) {
          for (const d of op.recentDirs) {
            const key = normalizeDirKey(d);
            if (key && !this.data.recentDirs.some((x) => normalizeDirKey(x) === key) && this.data.recentDirs.length < 12) {
              this.data.recentDirs.push(d.trim());
              changed = true;
            }
          }
        }
        if (changed) this.save(true);
        return { ok: true };
      }
    }
  }

  private ensureSessionRecord(sessionId: string, liveSession?: SessionSummary): WorkspaceSession | null {
    const existing = this.data.sessions[sessionId];
    if (existing) return existing;
    if (!liveSession) return null;
    const rec: WorkspaceSession = {
      sessionId: liveSession.sessionId,
      cwd: liveSession.cwd,
      engine: liveSession.engine ?? "claude",
      ...(liveSession.claudeSessionId ? { resumeId: liveSession.claudeSessionId } : {}),
      ...(liveSession.topic ? { topic: liveSession.topic } : {}),
      startedAt: liveSession.startedAt,
      lastActiveAt: Date.now(),
      hasDialogue: Boolean(liveSession.topic || liveSession.lastSeq > 0),
    };
    this.data.sessions[sessionId] = rec;
    return rec;
  }
}
