import { test, expect } from "bun:test";
import { BlockStore, chunkBlocksForSend } from "../src/session/block-store";
import type { Block } from "@claudedock/shared";

function user(id: string, text: string): Omit<Extract<Block, { kind: "user" }>, "seq" | "order"> {
  return { id, ts: 1000, kind: "user", text, origin: "pc" };
}
test("seq/order 分配与更新保留 order", () => {
  const s = new BlockStore();
  const a = s.upsert(user("a", "hi"));
  const b = s.upsert(user("b", "yo"));
  expect(a.seq).toBe(1); expect(a.order).toBe(1);
  expect(b.seq).toBe(2); expect(b.order).toBe(2);
  const a2 = s.upsert(user("a", "hi2"));
  expect(a2.seq).toBe(3); expect(a2.order).toBe(1);
  expect(s.lastSeq).toBe(3);
  expect(s.all().map((x) => x.id)).toEqual(["a", "b"]);
});
test("since 增量与 reset 判定", () => {
  const s = new BlockStore({ maxBlocks: 3 });
  for (let i = 1; i <= 5; i++) s.upsert(user(`b${i}`, `t${i}`));
  // 已淘汰 b1(seq1),b2(seq2)
  expect(s.size).toBe(3);
  const inc = s.since(3);
  expect(inc.reset).toBe(false);
  expect(inc.blocks.map((b) => b.seq)).toEqual([4, 5]);
  const rst = s.since(1);
  expect(rst.reset).toBe(true);
  expect(rst.blocks.map((b) => b.id)).toEqual(["b3", "b4", "b5"]);
  expect(s.since(5).blocks).toEqual([]);
});
test("完整结果 LRU 淘汰与总量上限", () => {
  const s = new BlockStore({ maxFullBytes: 10 });
  s.putFull("a", "12345");
  s.putFull("b", "12345");
  expect(s.getFull("a")).toBe("12345"); // touch a，b 变最旧
  s.putFull("c", "12345");
  expect(s.getFull("b")).toBeUndefined();
  expect(s.getFull("a")).toBe("12345");
  expect(s.getFull("c")).toBe("12345");
  expect(s.fullTotalBytes).toBe(10);
});

test("clear 清空块与完整结果，并让旧 lastSeq 命中 reset=true", () => {
  const s = new BlockStore();
  s.upsert(user("u1", "old 1"));
  s.upsert(user("u2", "old 2"));
  s.putFull("u1", "full payload");
  const preClearSeq = s.lastSeq;
  expect(preClearSeq).toBe(2);

  s.clear();
  expect(s.size).toBe(0);
  expect(s.getFull("u1")).toBeUndefined();
  expect(s.fullTotalBytes).toBe(0);

  const notice = s.upsert({ id: "n-clear-1", ts: 2000, kind: "notice", level: "info", text: "会话已清空" });
  expect(notice.order).toBe(1);
  expect(notice.seq).toBeGreaterThan(preClearSeq);

  // 持有清空前 lastSeq（含精确等于 preClearSeq 和 0）的离线浏览器均收到 reset=true
  expect(s.since(preClearSeq)).toEqual({ reset: true, blocks: [notice] });
  expect(s.since(0)).toEqual({ reset: true, blocks: [notice] });

  // 已同步清空后状态的浏览器继续走增量
  expect(s.since(notice.seq)).toEqual({ reset: false, blocks: [] });
  const next = s.upsert(user("u3", "after clear"));
  expect(s.since(notice.seq)).toEqual({ reset: false, blocks: [next] });
});

test("chunkBlocksForSend 按字节上限拆批且 reset=true 时按 seq 升序保序续传", () => {
  expect(chunkBlocksForSend([], true)).toEqual([{ reset: true, blocks: [] }]);
  expect(chunkBlocksForSend([], false)).toEqual([{ reset: false, blocks: [] }]);

  const s = new BlockStore();
  // 先插入 b1(order=1), b2(order=2), b3(order=3)，再更新 b1 使其 order=1 但 seq=4（模拟运行中工具块后更新）
  s.upsert({ id: "b1", ts: 1, kind: "assistant", markdown: "A".repeat(900), final: false });
  s.upsert({ id: "b2", ts: 2, kind: "assistant", markdown: "B".repeat(900), final: true });
  s.upsert({ id: "b3", ts: 3, kind: "assistant", markdown: "C".repeat(900), final: true });
  s.upsert({ id: "b1", ts: 4, kind: "assistant", markdown: "A".repeat(900), final: true });

  const chunks = chunkBlocksForSend(s.all(), true, 1200);
  expect(chunks.length).toBeGreaterThanOrEqual(2);
  expect(chunks[0]!.reset).toBe(true);
  for (let i = 1; i < chunks.length; i++) expect(chunks[i]!.reset).toBe(false);

  // 全部块按 seq 升序分布，中途断开重连 since(lastSeq) 不会漏块
  const flatSeqs = chunks.flatMap((c) => c.blocks.map((b) => b.seq));
  expect(flatSeqs).toEqual([...flatSeqs].sort((a, b) => a - b));
  expect(new Set(chunks.flatMap((c) => c.blocks.map((b) => b.id)))).toEqual(new Set(["b1", "b2", "b3"]));
});
