import type { Block } from "@claudedock/shared";
import { formatDuration } from "./format";

export type SubagentStepEntry = {
  kind: "subagent-entry";
  id: string;
  block: Extract<Block, { kind: "subagent" }>;
  children: Block[];
};

export type StepBlock = Extract<Block, { kind: "tool" | "thinking" }> | SubagentStepEntry;

export type TimelineItem =
  | { type: "block"; block: Block }
  | { type: "subagent-group"; block: Extract<Block, { kind: "subagent" }>; children: Block[] }
  | { type: "step-group"; id: string; blocks: StepBlock[] };

const INTERNAL_USER_PREFIXES = [
  "<task-notification>",
  "<teammate-message",
  "<system-reminder>",
];

/** 识别 Claude Code 内部注入的后台任务回执/系统提醒，不作为用户输入气泡展示 */
export function isInternalUserMessage(text: string): boolean {
  const t = text.trimStart();
  return INTERNAL_USER_PREFIXES.some((p) => t.startsWith(p));
}

/** 识别 Claude Code 内部活动摘要微代理（无 agentType 且无子工具调用），过滤掉避免刷屏 */
export function isNoiseSubagent(block: Extract<Block, { kind: "subagent" }>, children: Block[]): boolean {
  return !block.agentType && children.length === 0;
}

const CAT_LABEL: Record<string, string> = {
  file: "文件",
  search: "搜索",
  shell: "命令",
  mcp: "MCP",
  web: "网页",
  agent: "子任务",
  task: "任务",
  other: "工具",
};

export interface StepGroupSummary {
  status: "running" | "error" | "ok";
  title: string;
  statusText: string;
  toolCount: number;
  thinkingCount: number;
  failedCount: number;
}

/** 纯函数：将连续的 tool / thinking / subagent 汇总为单行摘要 */
export function summarizeStepGroup(blocks: StepBlock[], now = Date.now()): StepGroupSummary {
  const directTools: Extract<Block, { kind: "tool" }>[] = [];
  const subagents: SubagentStepEntry[] = [];
  let thinkingCount = 0;
  let nestedToolCount = 0;
  let nestedDoneCount = 0;

  for (const b of blocks) {
    if (b.kind === "tool") directTools.push(b);
    else if (b.kind === "thinking") thinkingCount++;
    else {
      subagents.push(b);
      for (const c of b.children) {
        if (c.kind === "tool") {
          nestedToolCount++;
          if (c.status !== "running") nestedDoneCount++;
        }
      }
    }
  }

  const runningTools = directTools.filter((t) => t.status === "running");
  const runningSubs = subagents.filter((s) => s.block.status === "running");
  const failed = directTools.filter((t) => t.status === "error" || t.status === "denied");
  const totalSteps = directTools.length + nestedToolCount + (nestedToolCount === 0 ? subagents.length : 0);
  const doneSteps = (directTools.length - runningTools.length)
    + nestedDoneCount
    + (nestedToolCount === 0 ? (subagents.length - runningSubs.length) : 0);

  if (runningTools.length > 0 || runningSubs.length > 0) {
    const latestTool = runningTools[runningTools.length - 1];
    const latestSub = runningSubs[runningSubs.length - 1];
    const pickSub = latestSub && (!latestTool || latestSub.block.startedAt >= latestTool.startedAt);
    const progress = totalSteps > 1 ? `（${doneSteps}/${totalSteps}）` : "";

    if (pickSub && latestSub) {
      const subTools = latestSub.children.filter((c): c is Extract<Block, { kind: "tool" }> => c.kind === "tool");
      const subCur = [...subTools].reverse().find((t) => t.status === "running") ?? subTools[subTools.length - 1];
      const subName = latestSub.block.agentType || "子任务";
      const detail = subCur ? `${subName} · ${subCur.title || subCur.name}` : `子任务 ${subName}`;
      return {
        status: "running",
        title: `执行中${progress} · ${detail}`,
        statusText: `◌ ${formatDuration(Math.max(0, now - latestSub.block.startedAt))}`,
        toolCount: totalSteps,
        thinkingCount,
        failedCount: failed.length,
      };
    }

    const cur = latestTool!;
    const curLabel = cur.title || cur.name;
    return {
      status: "running",
      title: `执行中${progress} · ${curLabel}`,
      statusText: `◌ ${formatDuration(Math.max(0, now - cur.startedAt))}`,
      toolCount: totalSteps,
      thinkingCount,
      failedCount: failed.length,
    };
  }

  if (totalSteps === 0) {
    return {
      status: "ok",
      title: `思考过程（${thinkingCount} 段）`,
      statusText: "✓",
      toolCount: 0,
      thinkingCount,
      failedCount: 0,
    };
  }

  const catCounts = new Map<string, number>();
  let minStart = Infinity;
  let maxEnd = 0;
  let sumDur = 0;
  const recordTool = (t: Extract<Block, { kind: "tool" }>) => {
    const label = CAT_LABEL[t.category] ?? "工具";
    catCounts.set(label, (catCounts.get(label) ?? 0) + 1);
    if (t.startedAt < minStart) minStart = t.startedAt;
    if (t.endedAt !== undefined && t.endedAt > maxEnd) maxEnd = t.endedAt;
    if (t.durationMs !== undefined) sumDur += t.durationMs;
  };
  for (const t of directTools) recordTool(t);
  for (const s of subagents) {
    if (s.block.startedAt < minStart) minStart = s.block.startedAt;
    if (s.block.endedAt !== undefined && s.block.endedAt > maxEnd) maxEnd = s.block.endedAt;
    const subTools = s.children.filter((c): c is Extract<Block, { kind: "tool" }> => c.kind === "tool");
    for (const t of subTools) recordTool(t);
    if (subTools.length === 0) catCounts.set("子任务", (catCounts.get("子任务") ?? 0) + 1);
  }

  const catSummary = [...catCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, n]) => `${k}×${n}`)
    .join("、");
  const spanMs = maxEnd > minStart && Number.isFinite(minStart) ? maxEnd - minStart : sumDur;
  const parts = [catSummary, thinkingCount > 0 ? "含思考" : ""].filter(Boolean).join(" · ");
  const title = `已执行 ${totalSteps} 步${parts ? `（${parts}）` : ""}`;
  const statusText = failed.length > 0
    ? `⚠ ${failed.length} 失败`
    : `✓ ${formatDuration(Math.max(0, spanMs))}`;

  return {
    status: failed.length > 0 ? "error" : "ok",
    title,
    statusText,
    toolCount: totalSteps,
    thinkingCount,
    failedCount: failed.length,
  };
}

/** 判断是否为发送文件工具（保留在顶层展示，不被折叠进 step-group，方便一键点开预览/下载） */
export function isSendFileTool(b: Block): boolean {
  return b.kind === "tool" && (
    b.name === "mcp__claudedock__send_file"
    || b.name === "send_file"
    || b.name === "claudedock_send_file"
    || b.name === "mcp_claudedock_send_file"
    || b.name.endsWith("claudedock_send_file")
    || b.name.endsWith("__send_file")
  );
}

/**
 * 纯函数：时间线分组（统一对齐 agy 与 Claude Code 体验）。
 * - tasks 块不进列表（顶部固定区单独显示最新一块）；
 * - 过滤 Claude 内部注入的 <task-notification> 等非用户输入，以及无 agentType 且无子步骤的内部微代理噪声；
 * - 带 agentId 的 tool 块归入对应 subagent，不在顶层重复显示；
 * - 顶层相邻连续的 tool / thinking / subagent 自动收纳为 1 个 step-group，
 *   send_file 工具、阶段性 assistant 文本、最终回复与真实 user 消息均保留在顶层。
 */
export function buildTimelineItems(blocks: Block[]): TimelineItem[] {
  const subIds = new Set<string>();
  for (const b of blocks) if (b.kind === "subagent") subIds.add(b.agentId);
  const childrenOf = new Map<string, Block[]>();
  for (const b of blocks) {
    if (b.kind === "tool" && b.agentId && subIds.has(b.agentId)) {
      const list = childrenOf.get(b.agentId) ?? [];
      list.push(b);
      childrenOf.set(b.agentId, list);
    }
  }
  const items: TimelineItem[] = [];
  let pendingSteps: StepBlock[] = [];
  const flushSteps = () => {
    if (pendingSteps.length >= 2) {
      items.push({ type: "step-group", id: `sg-${pendingSteps[0]!.id}`, blocks: pendingSteps });
    } else if (pendingSteps.length === 1) {
      const only = pendingSteps[0]!;
      if (only.kind === "subagent-entry") {
        items.push({ type: "subagent-group", block: only.block, children: only.children });
      } else {
        items.push({ type: "block", block: only });
      }
    }
    pendingSteps = [];
  };

  for (const b of blocks) {
    if (b.kind === "tasks") continue;
    if (b.kind === "user" && isInternalUserMessage(b.text)) continue;
    if (b.kind === "tool" && b.agentId && subIds.has(b.agentId)) continue;
    if ((b.kind === "tool" || b.kind === "thinking") && !isSendFileTool(b)) {
      pendingSteps.push(b);
      continue;
    }
    if (b.kind === "subagent") {
      const children = childrenOf.get(b.agentId) ?? [];
      if (isNoiseSubagent(b, children)) continue;
      pendingSteps.push({ kind: "subagent-entry", id: b.id, block: b, children });
      continue;
    }
    flushSteps();
    items.push({ type: "block", block: b });
  }
  flushSteps();
  return items;
}

/** 纯函数：最新 tasks 块（无则 null）。 */
export function latestTasks(blocks: Block[]): Extract<Block, { kind: "tasks" }> | null {
  let found: Extract<Block, { kind: "tasks" }> | null = null;
  for (const b of blocks) if (b.kind === "tasks") found = b;
  return found;
}

/**
 * 纯函数：上一轮 / 下一轮的目标下标。以当前可视区域第一项 visibleStart 为基准：
 * 上一轮 = 在它之前最近的用户块（没有则第一个用户块）；下一轮 = 在它之后最近的用户块（没有则回到底部）。
 */
export function roundTarget(userIdx: number[], visibleStart: number, dir: 1 | -1): number | "bottom" | null {
  if (!userIdx.length) return dir === 1 ? "bottom" : null;
  if (dir === -1) {
    const before = userIdx.filter((i) => i < visibleStart);
    return before.length ? before[before.length - 1]! : userIdx[0]!;
  }
  const after = userIdx.find((i) => i > visibleStart);
  return after ?? "bottom";
}

/** 纯函数：user 块在 items 中的下标列表（上一轮/下一轮定位）。 */
export function userItemIndices(items: TimelineItem[]): number[] {
  const out: number[] = [];
  items.forEach((it, i) => { if (it.type === "block" && it.block.kind === "user") out.push(i); });
  return out;
}
