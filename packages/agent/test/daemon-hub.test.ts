import { test, expect, afterAll } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { decrypt, parseAgentMsg, type Block } from "@claudedock/shared";
import { createHub } from "../../hub/src/hub";
import { HubLink } from "../src/daemon/hub-link";
import { tmpDir, cleanupDir, waitFor } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));
const DEVICE_TOKEN = "test-device-token-1234567890";

function startHub(onFrame?: (d: "in" | "out", k: "agent" | "browser", data: string) => void) {
  const dir = tmpDir("hub-link"); dirs.push(dir);
  const web = join(dir, "web"); mkdirSync(web, { recursive: true });
  return createHub({ port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), webRoot: web, deviceToken: DEVICE_TOKEN, onFrame });
}
function makeLink(hubPort: number, opts: { deviceKey?: string; e2e?: boolean } = {}) {
  return new HubLink({
    hubUrl: `ws://127.0.0.1:${hubPort}/agent`,
    deviceId: "pc-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", deviceToken: DEVICE_TOKEN,
    deviceKey: opts.deviceKey ?? "a".repeat(64), accessToken: "b".repeat(64),
    e2eKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", e2e: opts.e2e ?? false,
    name: "test-pc", reconnectBaseMs: 100, reconnectMaxMs: 500,
    onBrowserMsg: () => {},
  });
}
// e2eKey 需要合法 32B b64u：用固定 43 字符
const E2E_KEY = Buffer.alloc(32, 7).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

test("连上真实 Hub、浏览器收到 online、重连、加密帧无明文 type", async () => {
  const frames: string[] = [];
  const hub = startHub((d, k, data) => frames.push(data));
  const link = new HubLink({
    hubUrl: `ws://127.0.0.1:${hub.port}/agent`, deviceId: "pc-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    deviceToken: DEVICE_TOKEN, deviceKey: "a".repeat(64), accessToken: "b".repeat(64),
    e2eKey: E2E_KEY, e2e: true, name: "test-pc", reconnectBaseMs: 100, reconnectMaxMs: 500,
    onBrowserMsg: () => {},
  });
  link.connect();
  await waitFor(() => link.state === "connected", 8000);
  // 浏览器连接
  const browserGot: string[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`);
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("ws err")); setTimeout(() => rej(new Error("timeout")), 5000); });
  ws.send(JSON.stringify({ t: "auth", accessToken: "b".repeat(64) }));
  ws.onmessage = (ev) => browserGot.push(String(ev.data));
  await waitFor(() => browserGot.some((s) => s.includes('"authed"')), 8000);
  // daemon 向浏览器发加密消息
  await link.sendToBrowser("*", { type: "snapshot", v: 1, device: { name: "test-pc", workDirs: [], allowAnyDir: false }, sessions: [] });
  await waitFor(() => browserGot.some((s) => s.includes("from_agent")), 8000);
  const frame = browserGot.find((s) => s.includes("from_agent"))!;
  const data = (JSON.parse(frame) as { data: string }).data;
  const env = JSON.parse(data) as Record<string, unknown>;
  expect(Object.keys(env).sort()).toEqual(["ct", "e", "iv"]);
  expect(data.includes('"type"')).toBe(false);
  expect(frames.length).toBeGreaterThan(0);
  ws.close();
  // Hub 同端口重启后自动重连
  const samePort = hub.port;
  hub.stop();
  await Bun.sleep(300);
  expect(link.state).not.toBe("error");
  const dir2 = tmpDir("hub-link2"); dirs.push(dir2);
  const web2 = join(dir2, "web"); mkdirSync(web2, { recursive: true });
  const hub2 = createHub({ port: samePort, host: "127.0.0.1", dataDir: join(dir2, "data"), webRoot: web2, deviceToken: DEVICE_TOKEN });
  try {
    await waitFor(() => link.state === "connected", 10000);
    expect(link.state).toBe("connected");
  } finally { link.stop(); hub2.stop(); }
});

test("设备密钥错误时停止重连进入 error", async () => {
  const hub = startHub();
  const good = makeLink(hub.port, {});
  good.connect();
  await waitFor(() => good.state === "connected", 8000);
  good.stop();
  const bad = makeLink(hub.port, { deviceKey: "c".repeat(64) });
  try {
    bad.connect();
    await waitFor(() => bad.state === "error", 8000);
    expect(bad.errorReason).toContain("4003");
    await Bun.sleep(400);
    expect(bad.state).toBe("error");
  } finally { bad.stop(); hub.stop(); }
});

test("P18-S11：发往浏览器的消息先按网页同一份格式校验，不合规的不发送", async () => {
  const hub = startHub(() => {});
  const link = makeLink(hub.port);
  link.connect();
  await waitFor(() => link.state === "connected", 8000);
  const got: string[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`);
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("ws err")); setTimeout(() => rej(new Error("timeout")), 5000); });
  ws.send(JSON.stringify({ t: "auth", accessToken: "b".repeat(64) }));
  ws.onmessage = (ev) => got.push(String(ev.data));
  await waitFor(() => got.some((s) => s.includes('"authed"')), 8000);
  try {
    // 行宽超过 cols 的终端帧（格式不合规）：不发送
    const bad = { type: "terminal.frame", v: 1, sessionId: "11111111-1111-4111-8111-111111111111", viewId: "b1", epoch: "e1", frameId: 1, baseFrameId: 0, cols: 20, rows: 10, buffer: "normal", scrollMode: "none", viewportY: 0, historyRows: 0, reading: false, applicationCursorKeys: false, bracketedPaste: false, cursor: { x: 0, y: 0, visible: false },
      lines: Array.from({ length: 10 }, (_, row) => ({ row, cells: [["x", "#ffffff", "#000000", 0, row === 0 ? 21 : 20]] })) };
    await link.sendToBrowser("*", bad as never);
    await link.sendToBrowser("*", { type: "snapshot", v: 1, device: { name: "test-pc", workDirs: [], allowAnyDir: false }, sessions: [] });
    await waitFor(() => got.filter((s) => s.includes("from_agent")).length >= 1, 8000);
    await Bun.sleep(300);
    const frames = got.filter((s) => s.includes("from_agent"));
    expect(frames.length).toBe(1);
    expect(frames[0]).toContain("snapshot");
  } finally { ws.close(); link.stop(); hub.stop(); }
});

test("超大 blocks 同步载荷（明文 > 1MB）经 HubLink 自动分片加密传输，不触发 Hub 1MB 丢帧", async () => {
  const deviceId = "pc-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const hub = startHub();
  const link = new HubLink({
    hubUrl: `ws://127.0.0.1:${hub.port}/agent`,
    deviceId,
    deviceToken: DEVICE_TOKEN,
    deviceKey: "a".repeat(64),
    accessToken: "b".repeat(64),
    e2eKey: E2E_KEY,
    e2e: true,
    name: "test-pc",
    reconnectBaseMs: 100,
    reconnectMaxMs: 500,
    onBrowserMsg: () => {},
  });
  link.connect();
  await waitFor(() => link.state === "connected", 8000);

  const got: string[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`);
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("ws err")); setTimeout(() => rej(new Error("timeout")), 5000); });
  ws.send(JSON.stringify({ t: "auth", accessToken: "b".repeat(64) }));
  ws.onmessage = (ev) => got.push(String(ev.data));
  await waitFor(() => got.some((s) => s.includes('"authed"')), 8000);

  try {
    // 构造 30 个 45KB assistant 块（总计 > 1.3MB 明文，未分片经 base64url 后 > 1.8MB 必然触发 Hub frame too large）
    const bigBlocks: Block[] = Array.from({ length: 30 }, (_, i) => ({
      id: `a-${i + 1}`,
      seq: i + 1,
      order: i + 1,
      ts: 1000 + i,
      kind: "assistant",
      markdown: `block-${i + 1}-` + "x".repeat(45 * 1024),
      final: true,
    }));
    await link.sendToBrowser("*", {
      type: "blocks",
      v: 1,
      sessionId: "22222222-2222-4222-8222-222222222222",
      reset: true,
      blocks: bigBlocks,
    });

    const receivedBlocks: Block[] = [];
    const resetFlags: boolean[] = [];
    await waitFor(async () => {
      const frames = got.filter((s) => s.includes('"from_agent"'));
      if (frames.length < 2) return false;
      let count = 0;
      for (const f of frames) {
        const data = (JSON.parse(f) as { data: string }).data;
        const plain = await decrypt(E2E_KEY, deviceId, data);
        const parsed = parseAgentMsg(plain);
        if (parsed.ok && parsed.data.type === "blocks") count += parsed.data.blocks.length;
      }
      return count === bigBlocks.length;
    }, 10000);

    for (const f of got.filter((s) => s.includes('"from_agent"'))) {
      const data = (JSON.parse(f) as { data: string }).data;
      const plain = await decrypt(E2E_KEY, deviceId, data);
      const parsed = parseAgentMsg(plain);
      expect(parsed.ok).toBe(true);
      if (parsed.ok && parsed.data.type === "blocks") {
        resetFlags.push(parsed.data.reset);
        receivedBlocks.push(...parsed.data.blocks);
      }
    }
    expect(resetFlags.length).toBeGreaterThanOrEqual(4);
    expect(resetFlags[0]).toBe(true);
    expect(resetFlags.slice(1).every((r) => r === false)).toBe(true);
    expect(receivedBlocks.map((b) => b.id)).toEqual(bigBlocks.map((b) => b.id));
  } finally {
    ws.close();
    link.stop();
    hub.stop();
  }
});
