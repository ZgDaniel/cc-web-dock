import { decrypt, encrypt, parseAgentMsg, type AgentMsg, type BrowserMsg } from "@claudedock/shared";
import type { AuthInfo } from "./auth";
import {
  checkDeployedWebUpdate,
  checkRemoteReleaseFallback,
  fetchHubVersion,
  getDefaultUpdateRepo,
} from "./updater";
import { isTransportReady, knownFromBlocks, store, type ConnStatus } from "../state/store";

/** 心跳保活周期（对齐 Hub 60s 空闲超时，每 25s 主动发 ping 保活） */
export const HEARTBEAT_INTERVAL_MS = 25_000;
/** 心跳 pong 看门狗超时：发出 ping 后 5s 内未收到 pong 即判定假死并重连 */
export const HEARTBEAT_TIMEOUT_MS = 5_000;
/** 常规请求默认等待确认超时 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

/** 纯函数：重连退避 1s 起、翻倍、封顶 15s（无抖动，便于测试）。 */
export function backoffDelay(attempt: number, base = 1000, max = 15000): number {
  return Math.min(max, base * 2 ** Math.max(0, attempt));
}

/** 纯函数：业务 data 编码。有 k 时加密，否则明文 JSON。 */
export async function encodeBrowserData(msg: BrowserMsg, auth: AuthInfo | null, deviceId: string | null): Promise<string> {
  const plain = JSON.stringify(msg);
  if (!auth?.k) return plain;
  if (!deviceId) throw new Error("加密发送前尚未获得 deviceId");
  return encrypt(auth.k, deviceId, plain);
}

/**
 * P18-S11：区分"解密失败"（密钥不符 → 配对失效）与"格式校验失败"（单条消息不合规 → 丢弃并记录，不影响配对）。
 * 实测：格式不合规的终端帧曾被当成解密失败，打开 /model 立即提示"配对信息失效"。
 */
export async function decodeAgentDataDetailed(data: string, auth: AuthInfo | null, deviceId: string | null):
  Promise<{ ok: true; msg: AgentMsg } | { ok: false; reason: "decrypt"; detail: string } | { ok: false; reason: "invalid"; detail: string; type: string }> {
  let plain: string | null;
  try { plain = auth?.k ? (deviceId ? await decrypt(auth.k, deviceId, data) : null) : data; }
  catch (e) { return { ok: false, reason: "decrypt", detail: String((e as Error)?.message ?? e) }; }
  if (plain === null) return { ok: false, reason: "decrypt", detail: "no device id" };
  const r = parseAgentMsg(plain);
  if (r.ok) return { ok: true, msg: r.data as AgentMsg };
  let type = "?";
  try { type = String((JSON.parse(plain) as { type?: unknown }).type ?? "?"); } catch { /* ignore */ }
  return { ok: false, reason: "invalid", detail: (r as { error: string }).error.slice(0, 500), type };
}

export interface AckResult { ok: boolean; code?: string; message?: string; sessionId?: string }
type AckWaiter = { resolve: (a: AckResult) => void; timer: ReturnType<typeof setTimeout> };

export interface HubClientOptions {
  getAuth: () => AuthInfo | null;
  wsUrl?: string;
  wsFactory?: (url: string) => WebSocket;
  /** 可选覆盖心跳周期（默认 25s；单测可注入毫秒级） */
  heartbeatIntervalMs?: number;
  /** 可选覆盖 pong 看门狗超时（默认 5s；单测可注入毫秒级） */
  heartbeatTimeoutMs?: number;
  /** 可选覆盖默认 request 超时（默认 20s） */
  requestTimeoutMs?: number;
}

/** Hub 以 1008 关闭时，只有这些原因表示凭据真的失效（需要重新配对） */
export function isCredentialReason(reason: string | undefined): boolean {
  return /bad access token|token_rotated|token_invalid/i.test(reason ?? "");
}

interface TeardownOptions {
  reconnect: "none" | "schedule" | "immediate";
  targetWs?: WebSocket | null;
  conn?: ConnStatus;
  code?: string;
  authError?: string | null;
  closeCode?: number;
  closeReason?: string;
  stop?: boolean;
}

export class HubClient {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private stopped = true;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private waiters = new Map<string, AckWaiter>();
  private msgListeners = new Set<(msg: AgentMsg) => void>();
  private deviceId: string | null = null;
  private sawOfflineDuringApply = false;
  private swReloadDetected = false;
  private updateCheckInflight: Promise<void> | null = null;
  private sendQueue: Promise<unknown> = Promise.resolve();
  private rxQueue: Promise<unknown> = Promise.resolve();
  private opts: HubClientOptions;

  constructor(opts: HubClientOptions) { this.opts = opts; }

  /** 记录 Service Worker 检测到新版本，避免后续本地检查覆盖待刷新标记 */
  markSwReloadAvailable(): void {
    this.swReloadDetected = true;
    if (!store.getSnapshot().update.webReloadAvailable) {
      store.setUpdate({ webReloadAvailable: true });
    }
  }

  /** 订阅已解密的 AgentMsg（供文件分片传输等流式业务使用） */
  onAgentMsg(fn: (msg: AgentMsg) => void): () => void {
    this.msgListeners.add(fn);
    return () => { this.msgListeners.delete(fn); };
  }

  private url(): string {
    if (this.opts.wsUrl) return this.opts.wsUrl;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}/ws`;
  }

  private clearPongWatchdog(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearPongWatchdog();
  }

  private startHeartbeat(): void {
    this.clearHeartbeatTimers();
    const intervalMs = this.opts.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    if (intervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      this.sendPingWithWatchdog("心跳超时，正在重连");
    }, intervalMs);
  }

  /** 发送一次 ping 并挂载统一 pong 超时看门狗（周期保活与 resumeCheck 复用） */
  private sendPingWithWatchdog(timeoutReason = "心跳超时，正在重连"): void {
    const ws = this.ws;
    if (this.stopped || !ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ t: "ping" }));
    } catch {
      this.teardownSocket("连接发送失败，正在重连", { reconnect: "immediate", targetWs: ws });
      return;
    }
    if (this.pongTimer) return;
    const timeoutMs = this.opts.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (this.stopped || this.ws !== ws) return;
      this.teardownSocket(timeoutReason, { reconnect: "immediate", targetWs: ws });
    }, timeoutMs);
  }

  /**
   * 统一断线收口通道：所有断线/报错/心跳超时/探活超时/强制重连/手动断开均经过此处：
   * 1. 清除心跳与 pong 看门狗；
   * 2. 摘除旧 socket 事件并安全关闭；
   * 3. 立即拒绝全部未决 request()，彻底消除僵尸挂起；
   * 4. 更新连接态并按策略触发重连。
   */
  private teardownSocket(reason: string, opts: TeardownOptions): void {
    if (opts.targetWs !== undefined && this.ws !== null && this.ws !== opts.targetWs) {
      return;
    }
    if (opts.stop) {
      this.stopped = true;
    }
    if (opts.stop || opts.reconnect !== "schedule") {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
    }
    this.clearHeartbeatTimers();

    const cur = this.ws;
    this.ws = null;
    if (cur) {
      cur.onopen = null;
      cur.onmessage = null;
      cur.onclose = null;
      cur.onerror = null;
      try {
        if (opts.closeCode !== undefined) cur.close(opts.closeCode, opts.closeReason);
        else cur.close();
      } catch { /* ignore */ }
    }

    this.failWaiters(opts.code ?? "disconnected", reason);
    store.set({
      conn: opts.conn ?? "closed",
      deviceOnline: false,
      ...(opts.authError !== undefined ? { authError: opts.authError } : {}),
    });

    if (this.stopped) return;
    if (opts.reconnect === "immediate") {
      this.open();
    } else if (opts.reconnect === "schedule") {
      this.schedule();
    }
  }

  connect(): void {
    this.stopped = false;
    if (this.ws) return;
    this.open();
  }

  disconnect(): void {
    this.teardownSocket("连接已断开", {
      reconnect: "none",
      stop: true,
      conn: "closed",
      closeCode: 1000,
      closeReason: "stop",
    });
  }

  /** 当前连接是否已就绪（WebSocket 打开 + 已拿到 deviceId + 电脑在线） */
  isReady(): boolean {
    return !!this.ws
      && this.ws.readyState === WebSocket.OPEN
      && !!this.deviceId
      && isTransportReady(store.getSnapshot());
  }

  /** 强制丢弃当前可能假死的 WebSocket 并立即重连（手机切相册返回后兜底） */
  forceReconnect(): void {
    if (this.stopped) return;
    this.teardownSocket("连接正在重建", { reconnect: "immediate", conn: "closed" });
  }

  /**
   * 等待连接与 PC 均就绪（R12 手机切相册/文件选择器返回后，WS 可能正在重连）。
   * 若当前未连上，立即取消退避并触发重连；超时返回 false。
   */
  waitUntilReady(timeoutMs = 15_000, signal?: AbortSignal): Promise<boolean> {
    if (this.isReady()) return Promise.resolve(true);
    if (this.stopped || signal?.aborted) return Promise.resolve(false);
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
      this.open();
    } else if (this.ws.readyState === WebSocket.OPEN) {
      this.resumeCheck();
    }
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        unsub();
        signal?.removeEventListener("abort", onAbort);
        resolve(ok);
      };
      const check = () => { if (this.isReady()) finish(true); };
      const onAbort = () => finish(false);
      const unsub = store.subscribe(check);
      const poll = setInterval(check, 150);
      const timer = setTimeout(() => finish(this.isReady()), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      check();
    });
  }

  /**
   * 页面回到前台或请求超时后的探活检查：复用统一 ping + pong 看门狗机制。
   * 若底层 socket 未处于 OPEN 则立即取消退避并重连；否则发送 ping（并在主机在线时同步 hello），
   * 超时未收 pong 即走 teardownSocket 立即重建连接。
   */
  resumeCheck(): void {
    if (this.stopped) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
      if (!this.ws || this.ws.readyState !== WebSocket.CONNECTING) this.open();
      return;
    }
    this.sendPingWithWatchdog("连接探活超时，正在重连");
    if (isTransportReady(store.getSnapshot())) void this.sendHello();
  }

  private open(): void {
    const auth = this.opts.getAuth();
    if (!auth) { store.set({ conn: "error", deviceOnline: false, authError: "未配对" }); return; }
    store.set({ conn: "connecting", deviceOnline: false });
    let ws: WebSocket;
    try { ws = (this.opts.wsFactory ?? ((u: string) => new WebSocket(u)))(this.url()); }
    catch { this.schedule(); return; }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      store.set({ conn: "open" });
      try { ws.send(JSON.stringify({ t: "auth", accessToken: auth.t })); } catch { /* ignore */ }
    };
    ws.onmessage = (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : "";
      this.rxQueue = this.rxQueue.then(() => {
        if (this.ws !== ws) return;
        return this.onMessage(raw);
      }).catch(() => undefined);
    };
    ws.onclose = (ev?: { code?: number; reason?: string }) => {
      if (this.ws !== ws) return;
      if (this.stopped) {
        this.teardownSocket("连接已断开", { reconnect: "none", targetWs: ws });
        return;
      }
      if (store.getSnapshot().update.applyingAgent) {
        this.sawOfflineDuringApply = true;
      }
      if (ev?.code === 1008 && isCredentialReason(ev.reason)) {
        // Hub 以 1008 关闭且原因是凭据无效/已轮换：重连也无济于事，提示重新配对
        // （P18-S10：其他 1008 原因，以及旧版 Hub 的 "auth timeout"，都按普通断线处理并重连）
        this.teardownSocket("配对信息失效", {
          reconnect: "none",
          targetWs: ws,
          stop: true,
          conn: "error",
          code: "auth_failed",
          authError: ev.reason || "token_invalid",
        });
        return;
      }
      this.teardownSocket("网络连接已断开", { reconnect: "schedule", targetWs: ws, conn: "closed" });
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      if (this.stopped) {
        this.teardownSocket("连接已断开", { reconnect: "none", targetWs: ws });
        return;
      }
      this.teardownSocket("网络连接异常", { reconnect: "schedule", targetWs: ws, conn: "closed" });
    };
  }

  private schedule(): void {
    if (this.stopped || this.reconnectTimer) return;
    // P18-S10：页面在后台时不重连（后台页面被冻结，连上后发不出鉴权帧会被 Hub 超时关闭）；回到前台由 resumeCheck 立即重连
    if (typeof document !== "undefined" && document.hidden) return;
    const delay = backoffDelay(this.attempt);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; if (!this.stopped) this.open(); }, delay);
  }

  private async onMessage(text: string): Promise<void> {
    if (!text) return;
    let m: Record<string, unknown>;
    try { m = JSON.parse(text) as Record<string, unknown>; } catch { return; }
    try {
      if (m.t === "authed") {
        this.deviceId = String(m.deviceId);
        this.attempt = 0;
        const online = !!m.deviceOnline;
        const hubVersion = typeof m.hubVersion === "string" && m.hubVersion.trim()
          ? m.hubVersion.trim().replace(/^v/i, "")
          : undefined;
        store.set({
          deviceId: this.deviceId,
          browserId: String(m.browser),
          deviceOnline: online,
          authError: null,
          lastError: null,
          conn: "open",
          ...(hubVersion ? { hubVersion } : {}),
        });
        this.startHeartbeat();
        // 电脑离线时不发 hello（Hub 会回 device_offline）；电脑上线时由 device{online:true} 触发
        if (online) await this.sendHello();
        return;
      }
      if (m.t === "device") {
        const online = !!m.online;
        if (!online && store.getSnapshot().update.applyingAgent) {
          this.sawOfflineDuringApply = true;
        }
        store.set({ deviceOnline: online });
        if (!online) {
          this.failWaiters("device_offline", "电脑离线");
        } else {
          await this.sendHello();
        }
        return;
      }
      if (m.t === "error") {
        // Hub 的 error 帧都不是凭据问题（凭据问题以 1008 关闭连接），不得写入 authError
        if (m.code === "device_offline") {
          store.set({ deviceOnline: false });
          this.failWaiters("device_offline", "电脑离线");
        } else {
          store.set({ lastError: String(m.code ?? "error") });
        }
        return;
      }
      if (m.t === "pong") {
        this.clearPongWatchdog();
        return;
      }
      if (m.t === "from_agent") {
        const dec = await decodeAgentDataDetailed(String(m.data), this.opts.getAuth(), this.deviceId);
        if (!dec.ok) {
          if (dec.reason === "invalid") {
            // 单条消息格式不合规：丢弃、记录，不影响配对与连接（P18-S11）
            console.warn("[claude-dock] 丢弃格式不合规的消息", dec.type, dec.detail);
            store.set({ lastError: `invalid_msg:${dec.type}` });
            return;
          }
          // 有 k 却解不开：配对密钥失效（P13）
          if (this.opts.getAuth()?.k) store.set({ authError: "decrypt_failed" });
          return;
        }
        const msg = dec.msg;
        if (msg.type === "ack") {
          const w = this.waiters.get(msg.reqId);
          if (w) { this.waiters.delete(msg.reqId); clearTimeout(w.timer); w.resolve({ ok: msg.ok, code: msg.code, message: msg.message, sessionId: msg.sessionId }); }
        }
        store.apply(msg);
        if (msg.type === "snapshot" && this.sawOfflineDuringApply) {
          this.sawOfflineDuringApply = false;
          // 重连后若仍停留在 applyingAgent 且版本未变化，避免永久卡在升级态，自动恢复并复查
          const curUpd = store.getSnapshot().update;
          if (curUpd.applyingAgent) {
            store.setUpdate({
              applyingAgent: false,
              applyingTargetVersion: null,
              status: "idle",
              message: null,
            });
            void this.checkUpdate(true);
          }
        }
        for (const fn of [...this.msgListeners]) {
          try { fn(msg); } catch { /* ignore */ }
        }
      }
    } catch { /* 单帧异常不拖垮连接 */ }
  }

  /** 让所有等待中的请求立即以指定错误结束（断线、心跳超时、电脑离线、凭据失效时不必等超时） */
  private failWaiters(code: string, message: string): void {
    const pending = [...this.waiters.values()];
    this.waiters.clear();
    for (const w of pending) {
      clearTimeout(w.timer);
      w.resolve({ ok: false, code, message });
    }
  }

  async sendHello(): Promise<void> {
    const known = knownFromBlocks(store.getSnapshot().blocks);
    const extra: Record<string, number> = {};
    // 合并 store.lastSeq（种子化后 blocks 已含缓存）
    for (const [k, v] of Object.entries(store.getSnapshot().lastSeq)) if (v > (known[k] ?? 0)) extra[k] = v;
    await this.send({ type: "hello", v: 1, known: { ...known, ...extra } });
  }

  send(msg: BrowserMsg): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
      try {
        const data = await encodeBrowserData(msg, this.opts.getAuth(), this.deviceId);
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
        this.ws.send(JSON.stringify({ t: "to_agent", data }));
        return true;
      } catch { return false; }
    };
    const p = this.sendQueue.then(run, run);
    this.sendQueue = p.catch(() => false);
    return p;
  }

  /**
   * 带 reqId 的请求：等待匹配 ack，支持自定义超时（默认 20s）。
   * - 连接未就绪或发送失败立即返回 disconnected；
   * - 断线/心跳超时瞬间由 teardownSocket 立即失败返回，绝不挂起；
   * - 若超时且表面上 socket 仍为 OPEN，自动触发 resumeCheck 探活以快速发现半开连接。
   */
  request(
    msg: BrowserMsg & { reqId: string },
    timeoutMs = this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<AckResult> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ ok: false, code: "disconnected", message: "网络连接未就绪" });
    }
    return new Promise<AckResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.waiters.delete(msg.reqId)) return;
        resolve({ ok: false, code: "timeout", message: "等待服务端确认超时" });
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.resumeCheck();
        }
      }, timeoutMs);
      this.waiters.set(msg.reqId, { resolve, timer });

      void this.send(msg).then((sent) => {
        if (sent) return;
        const w = this.waiters.get(msg.reqId);
        if (!w) return;
        this.waiters.delete(msg.reqId);
        clearTimeout(w.timer);
        w.resolve({ ok: false, code: "disconnected", message: "网络连接未就绪" });
      });
    });
  }

  /** 轻量本地检查：仅探测同源 /version.json 与 Service Worker 更新（不触达 Agent/GitHub） */
  async checkDeployedWebOnly(): Promise<boolean> {
    const res = await checkDeployedWebUpdate();
    const reloadAvailable = res.webReloadAvailable || this.swReloadDetected;
    if (reloadAvailable || res.deployedVersion || res.deployedBuildId) {
      store.setUpdate({
        webReloadAvailable: reloadAvailable,
        ...(res.deployedVersion ? { deployedWebVersion: res.deployedVersion } : {}),
        ...(res.deployedBuildId ? { deployedWebBuildId: res.deployedBuildId } : {}),
      });
    }
    return reloadAvailable;
  }

  /**
   * 完整检查更新：
   * 1. 并发探测已部署前端 /version.json（以及兜底 /healthz 的 Hub 版本）；
   * 2. Agent 在线时优先走 E2EE update.check，旧版 Agent 不支持/超时/离线时自动无感降级至同源 Hub 与 GitHub Release。
   */
  checkUpdate(force = false): Promise<void> {
    if (this.updateCheckInflight) return this.updateCheckInflight;
    const task = this.runCheckUpdate(force).finally(() => {
      if (this.updateCheckInflight === task) this.updateCheckInflight = null;
    });
    this.updateCheckInflight = task;
    return task;
  }

  private async runCheckUpdate(force: boolean): Promise<void> {
    if (store.getSnapshot().update.applyingAgent) {
      await this.checkDeployedWebOnly();
      return;
    }

    store.setUpdate({ checking: true, error: null, rolledBack: false });

    const webTask = checkDeployedWebUpdate();
    const hubTask = store.getSnapshot().hubVersion
      ? Promise.resolve(store.getSnapshot().hubVersion)
      : fetchHubVersion();

    const applyFallback = async (repo: string, preferExistingError?: string | null) => {
      const fb = await checkRemoteReleaseFallback({
        repo,
        accessToken: this.opts.getAuth()?.t ?? null,
      });
      if (store.getSnapshot().update.applyingAgent) return;
      if (fb.ok) {
        store.setUpdate({
          checking: false,
          status: "idle",
          repo: fb.repo,
          latestVersion: fb.latestVersion ?? null,
          required: Boolean(fb.required),
          releaseUrl: fb.releaseUrl ?? null,
          publishedAt: fb.publishedAt ?? null,
          notes: fb.notes ?? null,
          checkedAt: fb.checkedAt,
          message: fb.latestVersion ? `最新版本 v${fb.latestVersion}` : "当前已是最新版本",
          error: null,
          rolledBack: false,
          source: fb.source ?? "github-manifest",
        });
      } else {
        const finalError = fb.error === "仓库暂未发布正式版本"
          ? fb.error
          : (preferExistingError || fb.error || "检查更新失败");
        store.setUpdate({
          checking: false,
          status: "error",
          repo: fb.repo,
          checkedAt: fb.checkedAt,
          error: finalError,
          message: null,
          rolledBack: false,
          source: preferExistingError ? "agent" : "github-api",
        });
      }
    };

    const snap = store.getSnapshot();
    const repo = snap.device?.updateRepo || snap.update.repo || getDefaultUpdateRepo();

    if (this.isReady()) {
      const reqId = newReqId();
      let gotAgentState = false;
      let agentError: string | null = null;
      const unsub = this.onAgentMsg((msg) => {
        if (msg.type === "update.state" && (!msg.reqId || msg.reqId === reqId)) {
          gotAgentState = true;
          if (msg.status === "error") agentError = msg.error ?? msg.message ?? null;
        }
      });
      // 若旧版 Agent 未上报 agentVersion，缩短等待超时以便快速降级
      const rpcTimeout = snap.device?.agentVersion ? 12_000 : 5_000;
      const ack = await this.request(
        { type: "update.check", v: 1, reqId, ...(force ? { force: true } : {}) },
        rpcTimeout,
      );
      unsub();

      if (!ack.ok || !gotAgentState) {
        const keepErr = ack.code === "check_failed" ? (agentError ?? ack.message ?? null) : null;
        await applyFallback(repo, keepErr);
      }
    } else {
      await applyFallback(repo);
    }

    const [webRes, hubVer] = await Promise.all([webTask, hubTask]);
    if (hubVer && !store.getSnapshot().hubVersion) {
      store.set({ hubVersion: hubVer });
    }
    const reloadAvailable = webRes.webReloadAvailable || this.swReloadDetected;
    store.setUpdate({
      checking: false,
      webReloadAvailable: reloadAvailable,
      ...(webRes.deployedVersion ? { deployedWebVersion: webRes.deployedVersion } : {}),
      ...(webRes.deployedBuildId ? { deployedWebBuildId: webRes.deployedBuildId } : {}),
    });
  }

  /** 触发受控的本机 Agent 单文件自更新，进度由 Agent 推送 update.state 驱动 */
  async applyAgentUpdate(): Promise<AckResult> {
    const snap = store.getSnapshot();
    if (!this.isReady()) {
      const msg = "工作主机离线，无法远程升级 Agent";
      store.setUpdate({
        applyingAgent: false,
        applyingTargetVersion: null,
        status: "error",
        error: msg,
        message: msg,
        rolledBack: false,
      });
      return { ok: false, code: "device_offline", message: msg };
    }
    if (snap.update.applyingAgent) {
      return { ok: false, code: "update_in_progress", message: "已有更新任务正在进行中" };
    }
    const targetVersion = snap.update.latestVersion;
    this.sawOfflineDuringApply = false;
    store.setUpdate({
      applyingAgent: true,
      applyingTargetVersion: targetVersion,
      checking: false,
      status: "checking",
      error: null,
      rolledBack: false,
      message: "正在向工作主机发送升级指令…",
    });
    const ack = await this.request({ type: "update.apply", v: 1, reqId: newReqId(), target: "agent" }, 15_000);
    if (!ack.ok) {
      if (ack.code === "update_in_progress") {
        return ack;
      }
      const errMsg = ack.code === "unsupported_runtime"
        ? (ack.message ?? "源码运行模式暂不支持原地替换，请通过构建脚本更新")
        : (ack.message ?? "当前 Agent 暂不支持远程升级，请在主机端手动更新");
      store.setUpdate({
        applyingAgent: false,
        applyingTargetVersion: null,
        status: "error",
        error: errMsg,
        message: errMsg,
        rolledBack: false,
      });
    }
    return ack;
  }
}

export function newReqId(): string { return crypto.randomUUID(); }
