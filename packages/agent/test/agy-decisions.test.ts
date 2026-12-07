import { describe, expect, test } from "bun:test";
import type { Decision } from "@claudedock/shared";
import { AgyDecisionBridge, buildAgyAskQuestionSteps, parseAgyAskQuestions } from "../src/session/agy-decisions";
import { BlockEngine } from "../src/session/block-engine";
import { DecisionManager, type DecisionBy, type DecisionOutcome } from "../src/session/decisions";

describe("parseAgyAskQuestions", () => {
  test("parses questions array, single-question root object, string options, and double-encoded JSON", () => {
    const arr = parseAgyAskQuestions({
      questions: [
        {
          question: "选择目标环境",
          header: "部署",
          options: [
            { label: "Staging", description: "测试环境" },
            { title: "Production", preview: "prod.conf" },
          ],
        },
      ],
    });
    expect(arr).toEqual([
      {
        question: "选择目标环境",
        header: "部署",
        multiSelect: false,
        options: [
          { label: "Staging", description: "测试环境" },
          { label: "Production", preview: "prod.conf" },
        ],
      },
    ]);

    const singleDouble = parseAgyAskQuestions(JSON.stringify(JSON.stringify({
      prompt: "启用哪些模块？",
      multi_select: true,
      choices: ["Web", "CLI", "Hub"],
    })));
    expect(singleDouble).toEqual([
      {
        question: "启用哪些模块？",
        multiSelect: true,
        options: [{ label: "Web" }, { label: "CLI" }, { label: "Hub" }],
      },
    ]);

    expect(parseAgyAskQuestions({ args: JSON.stringify({ question: "确认继续？", options: ["是", "否"] }) })).toEqual([
      { question: "确认继续？", multiSelect: false, options: [{ label: "是" }, { label: "否" }] },
    ]);

    expect(parseAgyAskQuestions({})).toBeNull();
    expect(parseAgyAskQuestions({ questions: [] })).toBeNull();
  });
});

describe("buildAgyAskQuestionSteps", () => {
  test("builds PTY steps for single select preset, custom input, multi-select, and multi-question summary", () => {
    const singleQ = [
      { question: "Env?", multiSelect: false, options: [{ label: "Dev" }, { label: "Staging" }, { label: "Prod" }] },
    ];
    // 1. 单选预设选项（第 3 项 -> 2 次下移 + 回车）
    expect(buildAgyAskQuestionSteps(singleQ, { "Env?": ["prod"] })).toEqual(["\x1b[B", "\x1b[B", "\r"]);
    // 2. Application cursor mode 下使用 \x1bOB
    expect(buildAgyAskQuestionSteps(singleQ, { "Env?": ["Staging"] }, true)).toEqual(["\x1bOB", "\r"]);
    // 3. 单选自定义文本（下移至第 options.length 项，输入文本 + 回车）
    expect(buildAgyAskQuestionSteps(singleQ, { "Env?": ["Canary"] })).toEqual(["\x1b[B", "\x1b[B", "\x1b[B", "Canary", "\r"]);
    // 4. 多行自定义文本采用 bracketed paste
    expect(buildAgyAskQuestionSteps(singleQ, { "Env?": ["line1\nline2"] })).toEqual(["\x1b[B", "\x1b[B", "\x1b[B", "\x1b[200~line1\nline2\x1b[201~", "\r"]);

    // 5. 多选 + 自定义输入 + 多题汇总回车
    const multiQs = [
      { question: "Features?", multiSelect: true, options: [{ label: "A" }, { label: "B" }, { label: "C" }] },
      { question: "Confirm?", multiSelect: false, options: [{ label: "Yes" }, { label: "No" }] },
    ];
    const steps = buildAgyAskQuestionSteps(multiQs, {
      "Features?": ["C", "A", "Extra"],
      "Confirm?": ["Yes"],
    });
    // 第一题：index 0 (space), 移到 index 2 (down, down, space), 移到底部 index 3 (down, "Extra"), 回车确认第一题
    // 第二题：index 0 (回车)
    // 多题汇总页：末尾追加一次回车
    expect(steps).toEqual([" ", "\x1b[B", "\x1b[B", " ", "\x1b[B", "Extra", "\r", "\r", "\r"]);
  });
});

describe("AgyDecisionBridge", () => {
  function setupBridge() {
    const engine = new BlockEngine({ cwd: "/tmp/proj" });
    const opened: Decision[] = [];
    const closed: Array<{ id: string; outcome: DecisionOutcome; by: DecisionBy }> = [];
    const writes: string[] = [];
    let stateChanges = 0;

    const decisions = new DecisionManager({
      engine,
      cwd: "/tmp/proj",
      onDecisionOpen: (d) => opened.push(d),
      onDecisionClosed: (id, outcome, by) => closed.push({ id, outcome, by }),
    });
    const bridge = new AgyDecisionBridge({
      decisions,
      writePty: (d) => writes.push(d),
      stepDelayMs: 0,
      onStateChange: () => { stateChanges++; },
    });
    return { engine, decisions, bridge, opened, closed, writes, getStateChanges: () => stateChanges };
  }

  test("phone answer writes PTY steps and closes decision as answered/phone", async () => {
    const { decisions, bridge, opened, closed, writes } = setupBridge();

    // 子代理或非提问工具直接忽略
    expect(bridge.handlePreToolUse({ tool_name: "run_command", tool_input: { CommandLine: "ls" } })).toBeNull();
    expect(bridge.handlePreToolUse({ agent_id: "sub-1", tool_name: "ask_question", tool_input: { question: "x", options: ["a"] } })).toBeNull();

    const id = bridge.handlePreToolUse({
      tool_name: "ask_question",
      tool_use_id: "call_q1",
      tool_input: JSON.stringify({
        questions: [{ question: "选择方案", options: [{ label: "方案A" }, { label: "方案B" }] }],
      }),
    });
    expect(id).toBeTruthy();
    expect(bridge.activeCount).toBe(1);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.kind).toBe("question");
    expect(opened[0]!.viaTerminal).toBe(true);
    expect(opened[0]!.questions?.[0]?.question).toBe("选择方案");

    // 同一 tool_use_id 重复触发返回原卡片，不重复创建
    const dupId = bridge.handlePreToolUse({
      tool_name: "ask_question",
      tool_use_id: "call_q1",
      tool_input: { question: "选择方案", options: ["方案A", "方案B"] },
    });
    expect(dupId).toBe(id);
    expect(opened).toHaveLength(1);

    // 空回答被拒绝
    expect(decisions.respond(id!, { action: "answer", answers: { "选择方案": ["  "] } })).toEqual({ ok: false, code: "invalid" });

    // 正常作答
    const res = decisions.respond(id!, { action: "answer", answers: { "选择方案": ["方案B"] } });
    expect(res).toEqual({ ok: true });
    await Bun.sleep(10);
    expect(writes).toEqual(["\x1b[B", "\r"]);
    expect(bridge.activeCount).toBe(0);
    expect(closed).toEqual([{ id: id!, outcome: "answered", by: "phone" }]);
  });

  test("phone deny writes Esc; PC answer (PostToolUse) closes card as cancelled/pc; Stop & dispose clean up", async () => {
    const { decisions, bridge, closed, writes } = setupBridge();

    // 1. 手机点拒绝 -> 写入 Esc
    const id1 = bridge.handlePreToolUse({
      tool_name: "ask_question",
      tool_use_id: "call_deny",
      tool_input: { question: "是否继续", options: ["继续", "取消"] },
    });
    expect(decisions.respond(id1!, { action: "deny" })).toEqual({ ok: true });
    await Bun.sleep(10);
    expect(writes).toEqual(["\x1b"]);
    expect(closed.at(-1)).toEqual({ id: id1!, outcome: "denied", by: "phone" });

    // 2. 电脑端先作答 -> PostToolUse 到达自动关闭卡片并记为 cancelled/pc，不写 PTY
    const id2 = bridge.handlePreToolUse({
      tool_name: "ask_question",
      tool_use_id: "call_pc",
      tool_input: { question: "PC 先答", options: ["A", "B"] },
    });
    expect(bridge.handlePostToolUse({ tool_name: "ask_question", tool_use_id: "call_pc" })).toBe(true);
    expect(bridge.activeCount).toBe(0);
    expect(writes).toEqual(["\x1b"]);
    expect(closed.at(-1)).toEqual({ id: id2!, outcome: "cancelled", by: "pc" });

    // 3. Stop 清理遗留卡片（SubagentStop 不清理）
    const id3 = bridge.handlePreToolUse({
      tool_name: "ask_question",
      tool_use_id: "call_stop",
      tool_input: { question: "等待中", options: ["1", "2"] },
    });
    bridge.handleSessionSignal("SubagentStop", { agent_id: "sub-2" });
    expect(bridge.activeCount).toBe(1);
    bridge.handleSessionSignal("Stop", {});
    expect(bridge.activeCount).toBe(0);
    expect(closed.at(-1)).toEqual({ id: id3!, outcome: "cancelled", by: "pc" });

    // 4. dispose 清理并拒绝后续新卡片
    const id4 = bridge.handlePreToolUse({
      tool_name: "ask_question",
      tool_use_id: "call_dispose",
      tool_input: { question: "退出前", options: ["ok"] },
    });
    bridge.dispose();
    expect(closed.at(-1)).toEqual({ id: id4!, outcome: "cancelled", by: "system" });
    expect(bridge.handlePreToolUse({ tool_name: "ask_question", tool_input: { question: "after", options: ["x"] } })).toBeNull();
  });
});
