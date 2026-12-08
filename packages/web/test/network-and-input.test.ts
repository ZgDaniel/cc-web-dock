import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import InputBar from "../src/components/chat/InputBar";
import KeyboardPanel from "../src/components/chat/KeyboardPanel";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  HubClient,
} from "../src/lib/hub-client";
import {
  canSubmitInput,
  executeInputSend,
  formatSendFailureNote,
  resolveInputPlaceholder,
  resolveTransportBanner,
} from "../src/lib/input-state";
import { initialState, isTransportReady, store } from "../src/state/store";

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  closed = false;
  closeArgs: { code?: number; reason?: string } | null = null;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(public url: string) {}

  send(data: string): void {
    if (this.readyState !== MockWebSocket.OPEN) {
      throw new Error("socket not open");
    }
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeArgs = { code, reason };
    this.readyState = MockWebSocket.CLOSED;
  }

  triggerOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({});
  }

  triggerMessage(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  triggerClose(code = 1006, reason = ""): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  triggerError(): void {
    this.onerror?.({});
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resetStore(): void {
  store.set({ ...initialState });
}

describe("HubClient 统一心跳保活与断线即收口", () => {
  const prevWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;

  beforeEach(() => {
    resetStore();
    (globalThis as { WebSocket?: unknown }).WebSocket = MockWebSocket;
  });

  afterEach(() => {
    resetStore();
    (globalThis as { WebSocket?: unknown }).WebSocket = prevWebSocket;
  });

  test("导出标准心跳与请求超时常量", () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(25_000);
    expect(HEARTBEAT_TIMEOUT_MS).toBe(5_000);
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(20_000);
  });

  test("authed 后周期发送 ping，收到 pong 清除看门狗并保持连接活跃", async () => {
    const sockets: MockWebSocket[] = [];
    const client = new HubClient({
      getAuth: () => ({ t: "tok-1" }),
      wsUrl: "wss://mock.test/ws",
      wsFactory: (u) => {
        const ws = new MockWebSocket(u);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
      heartbeatIntervalMs: 25,
      heartbeatTimeoutMs: 40,
    });

    try {
      client.connect();
      const ws = sockets[0]!;
      ws.triggerOpen();
      ws.triggerMessage({ t: "authed", deviceId: "dev-1", browser: "br-1", deviceOnline: true });
      await sleep(10);

      // 拦截两个心跳周期，每次收到 ping 立即回 pong
      await sleep(30);
      const pings1 = ws.sent.filter((s) => JSON.parse(s).t === "ping");
      expect(pings1.length).toBeGreaterThanOrEqual(1);
      ws.triggerMessage({ t: "pong" });

      await sleep(30);
      const pings2 = ws.sent.filter((s) => JSON.parse(s).t === "ping");
      expect(pings2.length).toBeGreaterThanOrEqual(2);
      ws.triggerMessage({ t: "pong" });

      await sleep(25);
      // 始终复用同一条连接，未触发重连
      expect(sockets.length).toBe(1);
      expect(ws.closed).toBe(false);
      expect(isTransportReady(store.getSnapshot())).toBe(true);
    } finally {
      client.disconnect();
    }
  });

  test("pong 看门狗超时立即 teardownSocket、毫秒级 reject 在途请求并自动重连", async () => {
    const sockets: MockWebSocket[] = [];
    const client = new HubClient({
      getAuth: () => ({ t: "tok-2" }),
      wsUrl: "wss://mock.test/ws",
      wsFactory: (u) => {
        const ws = new MockWebSocket(u);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 30,
    });

    try {
      client.connect();
      const ws1 = sockets[0]!;
      ws1.triggerOpen();
      ws1.triggerMessage({ t: "authed", deviceId: "dev-1", browser: "br-1", deviceOnline: true });
      await sleep(8);

      const started = Date.now();
      const pending = client.request(
        { type: "input.text", v: 1, reqId: "req-hb-timeout", sessionId: "s1", text: "hi" },
        15_000,
      );

      // 不回 pong：20ms 发 ping + 30ms 超时 -> 立即收口并重连
      const res = await pending;
      const elapsed = Date.now() - started;

      expect(res.ok).toBe(false);
      expect(res.code).toBe("disconnected");
      expect(elapsed).toBeLessThan(500);
      expect(ws1.closed).toBe(true);
      expect(sockets.length).toBe(2);
      expect(isTransportReady(store.getSnapshot())).toBe(false);
    } finally {
      client.disconnect();
    }
  });

  test("onclose / onerror / forceReconnect / device 离线均立即结束在途 waiters（不挂 30s）", async () => {
    const sockets: MockWebSocket[] = [];
    const client = new HubClient({
      getAuth: () => ({ t: "tok-3" }),
      wsUrl: "wss://mock.test/ws",
      wsFactory: (u) => {
        const ws = new MockWebSocket(u);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 5_000,
    });

    try {
      client.connect();
      const ws1 = sockets[0]!;
      ws1.triggerOpen();
      ws1.triggerMessage({ t: "authed", deviceId: "dev-1", browser: "br-1", deviceOnline: true });
      await sleep(8);

      // 场景 1：ws.onclose
      const p1 = client.request({ type: "input.text", v: 1, reqId: "r-close", sessionId: "s1", text: "a" }, 30_000);
      await sleep(5);
      ws1.triggerClose(1006, "net drop");
      const r1 = await p1;
      expect(r1.ok).toBe(false);
      expect(r1.code).toBe("disconnected");

      // 场景 2：forceReconnect 立即重建并打断在途请求
      client.forceReconnect();
      const ws2 = sockets[sockets.length - 1]!;
      ws2.triggerOpen();
      ws2.triggerMessage({ t: "authed", deviceId: "dev-1", browser: "br-1", deviceOnline: true });
      await sleep(8);
      const p2 = client.request({ type: "input.text", v: 1, reqId: "r-force", sessionId: "s1", text: "b" }, 30_000);
      await sleep(5);
      client.forceReconnect();
      const r2 = await p2;
      expect(r2.ok).toBe(false);
      expect(r2.code).toBe("disconnected");

      // 场景 3：ws.onerror
      const ws3 = sockets[sockets.length - 1]!;
      ws3.triggerOpen();
      ws3.triggerMessage({ t: "authed", deviceId: "dev-1", browser: "br-1", deviceOnline: true });
      await sleep(8);
      const p3 = client.request({ type: "input.text", v: 1, reqId: "r-err", sessionId: "s1", text: "c" }, 30_000);
      await sleep(5);
      ws3.triggerError();
      const r3 = await p3;
      expect(r3.ok).toBe(false);
      expect(r3.code).toBe("disconnected");

      // 场景 4：device{ online: false }
      client.forceReconnect();
      const ws4 = sockets[sockets.length - 1]!;
      ws4.triggerOpen();
      ws4.triggerMessage({ t: "authed", deviceId: "dev-1", browser: "br-1", deviceOnline: true });
      await sleep(8);
      const p4 = client.request({ type: "input.text", v: 1, reqId: "r-off", sessionId: "s1", text: "d" }, 30_000);
      await sleep(5);
      ws4.triggerMessage({ t: "device", online: false });
      const r4 = await p4;
      expect(r4.ok).toBe(false);
      expect(r4.code).toBe("device_offline");
    } finally {
      client.disconnect();
    }
  });

  test("request 超时且 socket 表面 OPEN 时自动触发 resumeCheck 探活并在无 pong 时重建连接", async () => {
    const sockets: MockWebSocket[] = [];
    const client = new HubClient({
      getAuth: () => ({ t: "tok-4" }),
      wsUrl: "wss://mock.test/ws",
      wsFactory: (u) => {
        const ws = new MockWebSocket(u);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 35,
    });

    try {
      client.connect();
      const ws1 = sockets[0]!;
      ws1.triggerOpen();
      ws1.triggerMessage({ t: "authed", deviceId: "dev-1", browser: "br-1", deviceOnline: true });
      await sleep(8);

      const res = await client.request(
        { type: "input.text", v: 1, reqId: "r-timeout", sessionId: "s1", text: "half-open" },
        25,
      );
      expect(res.ok).toBe(false);
      expect(res.code).toBe("timeout");
      // 触发 resumeCheck 后立即发出探活 ping
      expect(ws1.sent.some((s) => JSON.parse(s).t === "ping")).toBe(true);

      // 无 pong 回应 -> 看门狗触发重连
      await sleep(50);
      expect(ws1.closed).toBe(true);
      expect(sockets.length).toBe(2);
    } finally {
      client.disconnect();
    }
  });
});

describe("isTransportReady / canSubmitInput / resolveInputPlaceholder 纯函数矩阵", () => {
  test("isTransportReady 仅在 conn === 'open' 且 deviceOnline === true 时为 true", () => {
    expect(isTransportReady({ conn: "open", deviceOnline: true })).toBe(true);
    expect(isTransportReady({ conn: "open", deviceOnline: false })).toBe(false);
    expect(isTransportReady({ conn: "connecting", deviceOnline: true })).toBe(false);
    expect(isTransportReady({ conn: "closed", deviceOnline: true })).toBe(false);
    expect(isTransportReady({ conn: "idle", deviceOnline: false })).toBe(false);
    expect(isTransportReady({ conn: "error", deviceOnline: false })).toBe(false);
  });

  test("canSubmitInput 统一拦截止离线、重连、发送中、唤醒中与空内容", () => {
    expect(canSubmitInput({ transportReady: true, sending: false, waking: false, hasText: true, hasReadyFiles: false })).toBe(true);
    expect(canSubmitInput({ transportReady: true, sending: false, waking: false, hasText: false, hasReadyFiles: true })).toBe(true);
    expect(canSubmitInput({ transportReady: true, sending: false, waking: false, hasText: false, hasReadyFiles: false })).toBe(false);
    expect(canSubmitInput({ transportReady: false, sending: false, waking: false, hasText: true, hasReadyFiles: true })).toBe(false);
    expect(canSubmitInput({ transportReady: true, sending: true, waking: false, hasText: true, hasReadyFiles: false })).toBe(false);
    expect(canSubmitInput({ transportReady: true, sending: false, waking: true, hasText: true, hasReadyFiles: false })).toBe(false);
    expect(canSubmitInput({ transportReady: true, sending: false, waking: false, uploading: true, hasText: true, hasReadyFiles: false })).toBe(false);
    expect(canSubmitInput({ transportReady: true, sending: false, waking: false, hasFailedAttachments: true, hasText: true, hasReadyFiles: true })).toBe(false);
  });

  test("resolveInputPlaceholder 全状态精简文案与优先级", () => {
    expect(resolveInputPlaceholder({ transportReady: false, waking: true, sleeping: true, hasReadyFiles: true })).toBe("网络重连中…");
    expect(resolveInputPlaceholder({ transportReady: true, waking: true, sleeping: true, hasReadyFiles: true })).toBe("正在唤醒…");
    expect(resolveInputPlaceholder({ transportReady: true, waking: false, sleeping: true, hasReadyFiles: true })).toBe("发消息自动唤醒");
    expect(resolveInputPlaceholder({ transportReady: true, waking: false, sleeping: false, hasReadyFiles: true })).toBe("输入说明（可留空）");
    expect(resolveInputPlaceholder({ transportReady: true, waking: false, sleeping: false, hasReadyFiles: false })).toBe("输入消息或 /");
  });

  test("resolveTransportBanner 与 formatSendFailureNote 输出清晰可读", () => {
    expect(resolveTransportBanner({ conn: "open", deviceOnline: true })).toBeNull();
    expect(resolveTransportBanner({ conn: "open", deviceOnline: false })).toContain("电脑离线");
    expect(resolveTransportBanner({ conn: "connecting", deviceOnline: false })).toContain("网络重连中");

    expect(formatSendFailureNote({ code: "disconnected", message: "网络连接已断开" })).toBe("发送未送达，内容已保留，请稍后重试");
    expect(formatSendFailureNote({ code: "timeout", message: "超时" })).toBe("发送未送达，内容已保留，请稍后重试");
    expect(formatSendFailureNote({ code: "bad_state", message: "会话已结束" })).toBe("会话已结束（内容已保留）");
  });
});

describe("InputBar 事务型发送（Commit-on-Ack）与精简文案渲染", () => {
  afterEach(() => {
    resetStore();
  });

  test("发送失败/断线时 100% 保留草稿与附件；仅 ack.ok === true 时清空", async () => {
    let draft = "请检查 Nginx 配置并重启";
    let attachments = ["/tmp/a.png"];
    let note = "";
    const sendingHistory: boolean[] = [];

    // 1. 断线失败 -> 不清空草稿与附件，解除发送锁并给出保留提示
    const failOutcome = await executeInputSend({
      rawText: draft,
      hasReadyFiles: attachments.length > 0,
      transportReady: true,
      waking: false,
      sleeping: false,
      uploading: false,
      hasFailedAttachments: false,
      force: false,
      buildPayload: (raw) => ({ payload: raw, macroMatched: false }),
      sendRequest: async () => ({ ok: false, code: "disconnected", message: "网络连接已断开" }),
      onSendingChange: (v) => sendingHistory.push(v),
      onNote: (n) => { note = n; },
      onCommitted: () => { draft = ""; attachments = []; },
    });
    expect(failOutcome.status).toBe("failed");
    expect(draft).toBe("请检查 Nginx 配置并重启");
    expect(attachments).toEqual(["/tmp/a.png"]);
    expect(sendingHistory).toEqual([true, false]);
    expect(note).toContain("内容已保留");

    // 2. 重试并收到 ack.ok === true -> 提交并清空草稿与附件
    const okOutcome = await executeInputSend({
      rawText: draft,
      hasReadyFiles: attachments.length > 0,
      transportReady: true,
      waking: false,
      sleeping: false,
      uploading: false,
      hasFailedAttachments: false,
      force: false,
      buildPayload: (raw) => ({ payload: raw, macroMatched: false }),
      sendRequest: async () => ({ ok: true }),
      onSendingChange: (v) => sendingHistory.push(v),
      onNote: (n) => { note = n; },
      onCommitted: () => { draft = ""; attachments = []; note = ""; },
    });
    expect(okOutcome.status).toBe("committed");
    expect(draft).toBe("");
    expect(attachments).toEqual([]);
    expect(note).toBe("");
    expect(sendingHistory).toEqual([true, false, true, false]);
  });

  test("离线态触发发送被门禁直接拦截，零请求发出且草稿完好", async () => {
    let sentCalls = 0;
    let draft = "离线时写好的长消息";
    let note = "";

    const outcome = await executeInputSend({
      rawText: draft,
      hasReadyFiles: false,
      transportReady: false,
      waking: false,
      sleeping: false,
      uploading: false,
      hasFailedAttachments: false,
      force: false,
      buildPayload: (raw) => ({ payload: raw, macroMatched: false }),
      sendRequest: async () => {
        sentCalls++;
        return { ok: true };
      },
      onSendingChange: () => { throw new Error("离线拦截不应进入 sending 状态"); },
      onNote: (n) => { note = n; },
      onCommitted: () => { draft = ""; },
    });

    expect(outcome).toEqual({ status: "blocked", reason: "offline" });
    expect(sentCalls).toBe(0);
    expect(draft).toBe("离线时写好的长消息");
    expect(note).toContain("内容已保留");
  });

  test("InputBar 与 KeyboardPanel 在在线/离线/休眠态正确渲染精简占位文案与门禁态", () => {
    const dummyClient = { request: async () => ({ ok: true }) } as unknown as HubClient;

    store.set({ conn: "closed", deviceOnline: false });
    const offlineHtml = renderToStaticMarkup(createElement(InputBar, {
      sessionId: "s-1",
      client: dummyClient,
      engine: "claude",
      onSlashInteractive: () => undefined,
    }));
    expect(offlineHtml).toContain('placeholder="网络重连中…"');
    expect(offlineHtml).toMatch(/<button[^>]*send-btn[^>]*disabled/);

    store.set({ conn: "open", deviceOnline: true });
    const onlineHtml = renderToStaticMarkup(createElement(InputBar, {
      sessionId: "s-1",
      client: dummyClient,
      engine: "claude",
      onSlashInteractive: () => undefined,
    }));
    expect(onlineHtml).toContain('placeholder="输入消息或 /"');

    const sleepHtml = renderToStaticMarkup(createElement(InputBar, {
      sessionId: "s-1",
      client: dummyClient,
      engine: "agy",
      sleeping: true,
      onSlashInteractive: () => undefined,
    }));
    expect(sleepHtml).toContain('placeholder="发消息自动唤醒"');

    const kbHtml = renderToStaticMarkup(createElement(KeyboardPanel, {
      sessionId: "s-1",
      client: dummyClient,
      ime: undefined,
    }));
    // KeyboardPanel 默认在 shortcut 标签，但应正常受 transportReady 控制且无报错
    expect(kbHtml).toContain("终端键盘");
  });
});
