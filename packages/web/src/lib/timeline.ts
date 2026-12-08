import type { Block } from "@claudedock/shared";
import { formatDuration, isInternalUserMessage } from "./format";

export { isInternalUserMessage };

export type AssistantBlockData = Extract<Block, { kind: "assistant" }>;
export type ToolBlockData = Extract<Block, { kind: "tool" }>;
export type ThinkingBlockData = Extract<Block, { kind: "thinking" }>;
export type SubagentBlockData = Extract<Block, { kind: "subagent" }>;

export type SubagentStepEntry = {
  kind: "subagent-entry";
  id: string;
  block: SubagentBlockData;
  children: Block[];
};

export type StepBlock = Extract<Block, { kind: "tool" | "thinking" }> | SubagentStepEntry;

export type AssistantTurnSegment =
  | { kind: "assistant"; block: AssistantBlockData }
  | { kind: "tool"; block: ToolBlockData }
  | { kind: "thinking"; block: ThinkingBlockData }
  | { kind: "subagent-group"; id: string; block: SubagentBlockData; children: Block[] }
  | { kind: "step-group"; id: string; blocks: StepBlock[] };

export interface AssistantTurnItem {
  type: "assistant-turn";
  /** 稳定键：以本轮首个有效块 id 派生，确保增量流式更新不触发组件重建 */
  id: string;
  segments: AssistantTurnSegment[];
  /** 该轮最后一块的时间戳 */
  ts: number;
  /** 该轮是否存在 status === "running" 的工具或子代理 */
  hasRunning: boolean;
  /** 本轮最后一个有效 segment 是否为 assistant 且 final === true */
  lastAssistantFinal: boolean;
  /** 该轮是否包含助手正文文本（用于区分「回复完成」与「执行完成」） */
  hasAssistantText: boolean;
  /** 该轮全部助手正文拼接的完整 Markdown（用于整轮一键复制与产物匹配） */
  allAssistantMarkdown: string;
}

export type TimelineItem =
  | { type: "block"; block: Block }
  | AssistantTurnItem;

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
 * 纯函数：时间线单轮一体化聚合（统一对齐 agy 与 Claude Code 体验）。
 * - tasks 块不进列表（顶部固定区单独显示最新一块）；
 * - 过滤 Claude 内部注入的 <task-notification> 等非用户输入，以及无 agentType 且无子步骤的内部微代理噪声；
 * - 带 agentId 的 tool 块归入对应 subagent，不在顶层重复显示；
 * - 同一助手回复轮次内相邻的 assistant / tool / thinking / subagent（含 send_file）
 *   聚合成 1 个 `assistant-turn` 一体化卡片；由 user / command / compact / notice / decision 切分边界；
 * - 轮次内部保留按时间顺序排列的 segments：相邻 >= 2 个非 send_file 的 tool / thinking / subagent
 *   收纳为 `step-group`，单个步骤保留原段，`send_file` 保持独立文件卡片段不被折叠。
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
  let turnFirstId: string | null = null;
  let turnSegments: AssistantTurnSegment[] = [];
  let pendingSteps: StepBlock[] = [];
  let turnLastTs = 0;
  let turnHasRunning = false;
  let turnLastAssistantFinal = false;
  let turnAssistantTexts: string[] = [];

  const flushSteps = () => {
    if (pendingSteps.length >= 2) {
      turnSegments.push({ kind: "step-group", id: `sg-${pendingSteps[0]!.id}`, blocks: pendingSteps });
    } else if (pendingSteps.length === 1) {
      const only = pendingSteps[0]!;
      if (only.kind === "subagent-entry") {
        turnSegments.push({ kind: "subagent-group", id: only.id, block: only.block, children: only.children });
      } else if (only.kind === "tool") {
        turnSegments.push({ kind: "tool", block: only });
      } else {
        turnSegments.push({ kind: "thinking", block: only });
      }
    }
    pendingSteps = [];
  };

  const flushTurn = () => {
    flushSteps();
    if (turnSegments.length > 0 && turnFirstId !== null) {
      items.push({
        type: "assistant-turn",
        id: `turn-${turnFirstId}`,
        segments: turnSegments,
        ts: turnLastTs,
        hasRunning: turnHasRunning,
        lastAssistantFinal: turnLastAssistantFinal,
        hasAssistantText: turnAssistantTexts.length > 0,
        allAssistantMarkdown: turnAssistantTexts.join("\n\n"),
      });
    }
    turnFirstId = null;
    turnSegments = [];
    turnLastTs = 0;
    turnHasRunning = false;
    turnLastAssistantFinal = false;
    turnAssistantTexts = [];
  };

  const touchTurn = (id: string, ts: number) => {
    if (turnFirstId === null) turnFirstId = id;
    if (ts) turnLastTs = ts;
  };

  for (const b of blocks) {
    if (b.kind === "tasks") continue;
    if (b.kind === "user" && isInternalUserMessage(b.text)) continue;
    if (b.kind === "tool" && b.agentId && subIds.has(b.agentId)) continue;

    if (b.kind === "assistant") {
      touchTurn(b.id, b.ts);
      flushSteps();
      turnSegments.push({ kind: "assistant", block: b });
      turnLastAssistantFinal = b.final;
      if (b.markdown.trim().length > 0) turnAssistantTexts.push(b.markdown);
      continue;
    }

    if (b.kind === "tool") {
      touchTurn(b.id, b.ts);
      turnLastAssistantFinal = false;
      if (b.status === "running") turnHasRunning = true;
      if (isSendFileTool(b)) {
        flushSteps();
        turnSegments.push({ kind: "tool", block: b });
      } else {
        pendingSteps.push(b);
      }
      continue;
    }

    if (b.kind === "thinking") {
      touchTurn(b.id, b.ts);
      turnLastAssistantFinal = false;
      pendingSteps.push(b);
      continue;
    }

    if (b.kind === "subagent") {
      const children = childrenOf.get(b.agentId) ?? [];
      if (isNoiseSubagent(b, children)) continue;
      touchTurn(b.id, b.ts);
      turnLastAssistantFinal = false;
      if (b.status === "running" || children.some((c) => c.kind === "tool" && c.status === "running")) {
        turnHasRunning = true;
      }
      pendingSteps.push({ kind: "subagent-entry", id: b.id, block: b, children });
      continue;
    }

    // 轮次边界块：user / command / compact / notice / decision
    flushTurn();
    items.push({ type: "block", block: b });
  }
  flushTurn();
  return items;
}

/** 计算最后一个且其后无新 user 块的 assistant-turn 下标（无则返回 -1） */
export function activeAssistantTurnIndex(items: TimelineItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.type === "block" && it.block.kind === "user") return -1;
    if (it.type === "assistant-turn") return i;
  }
  return -1;
}

/** 纯函数：判定一体化助手轮次卡片底部的统一状态文案 */
export function assistantTurnStatusLabel(
  turn: Pick<AssistantTurnItem, "hasRunning" | "lastAssistantFinal" | "hasAssistantText">,
  opts: { isLastTurn: boolean; sessionBusy: boolean; sessionPhaseKnown?: boolean },
): { running: boolean; label: string } {
  const doneLabel = turn.hasAssistantText ? "回复完成" : "执行完成";
  if (!opts.isLastTurn) return { running: false, label: doneLabel };
  if (opts.sessionPhaseKnown !== false && !opts.sessionBusy) {
    return { running: false, label: doneLabel };
  }
  if (opts.sessionBusy) {
    return !turn.lastAssistantFinal
      ? { running: true, label: "生成中…" }
      : { running: false, label: doneLabel };
  }
  return turn.hasRunning && !turn.lastAssistantFinal
    ? { running: true, label: "生成中…" }
    : { running: false, label: doneLabel };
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
