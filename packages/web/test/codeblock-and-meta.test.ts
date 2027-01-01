import { describe, expect, test } from "bun:test";
import { createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Block } from "@claudedock/shared";
import { AssistantBlock, AssistantTurnBlock, CodeBlock, MARKDOWN_COMPONENTS, matchMentionedArtifacts, REMARK_PLUGINS, UserBlock } from "../src/components/chat/blocks";
import { cleanTopic, dirShortName, formatTokensCompact, shortHost, stateLine } from "../src/lib/format";
import type { HubClient } from "../src/lib/hub-client";
import { createGroup, togglePinDir } from "../src/lib/session-meta";
import { parseMacroDisplay, stripPastedContentTags } from "../src/lib/slash-macros";
import { activeAssistantTurnIndex, assistantTurnStatusLabel, buildTimelineItems, summarizeStepGroup } from "../src/lib/timeline";
import { store } from "../src/state/store";

describe("CodeBlock 与 Markdown 稳定性回归", () => {
  test("MARKDOWN_COMPONENTS 与 REMARK_PLUGINS 为稳定顶层引用并区分行内/块级代码", () => {
    expect(Array.isArray(REMARK_PLUGINS)).toBe(true);
    expect(REMARK_PLUGINS.length).toBeGreaterThan(0);
    expect(typeof MARKDOWN_COMPONENTS.code).toBe("function");
    expect(typeof MARKDOWN_COMPONENTS.pre).toBe("function");
    expect(typeof MARKDOWN_COMPONENTS.table).toBe("function");

    const codeRenderer = MARKDOWN_COMPONENTS.code as (props: { children?: unknown; className?: string }) => unknown;
    const inlineEl = codeRenderer({ children: "const x = 1;" });
    expect(isValidElement(inlineEl)).toBe(true);
    if (isValidElement(inlineEl)) {
      expect(inlineEl.type).toBe("code");
      expect((inlineEl.props as { className?: string }).className).toBe("inline-code");
    }

    const blockEl = codeRenderer({ className: "language-ts", children: "const a = 1;\n" });
    expect(isValidElement(blockEl)).toBe(true);
    if (isValidElement(blockEl)) {
      expect(blockEl.type).toBe(CodeBlock);
      expect((blockEl.props as { code?: string; lang?: string }).code).toBe("const a = 1;");
      expect((blockEl.props as { code?: string; lang?: string }).lang).toBe("ts");
    }
  });

  test("AssistantBlock 正确渲染代码块操作栏与表格容器", () => {
    const block: Extract<Block, { kind: "assistant" }> = {
      id: "a1",
      seq: 1,
      order: 0,
      ts: 1700000000000,
      kind: "assistant",
      markdown: "```ts\nconst longLine = 'a'.repeat(100);\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n",
      final: true,
    };
    const html = renderToStaticMarkup(createElement(AssistantBlock, { block, engine: "agy" }));
    expect(html).toContain('class="codewrap"');
    expect(html).toContain('class="codebar"');
    expect(html).toContain(">换行<");
    expect(html).toContain(">复制<");
    expect(html).toContain('class="md-table-wrap"');
  });

  test("matchMentionedArtifacts 兼容相对路径链接、文件名与 URL 百分号编码", () => {
    const items = [
      {
        path: "/repo/00_论文构想/01_立论与提纲.md",
        name: "01_立论与提纲.md",
        dir: "/repo/00_论文构想",
        dirLabel: "./00_论文构想",
        ext: ".md",
        size: 100,
        mtime: 1000,
        action: "created" as const,
        scope: "cwd" as const,
        sessionId: "s1",
        sessionTitle: "repo · s1",
        exists: true,
      },
      {
        path: "/repo/draft/带空格 稿件.md",
        name: "带空格 稿件.md",
        dir: "/repo/draft",
        dirLabel: "./draft",
        ext: ".md",
        size: 200,
        mtime: 2000,
        action: "mentioned" as const,
        scope: "cwd" as const,
        sessionId: "s1",
        sessionTitle: "repo · s1",
        exists: true,
      },
    ];
    const md = "见 [立论](00_论文构想/01_立论与提纲.md#L5) 与 [草稿](draft/%E5%B8%A6%E7%A9%BA%E6%A0%BC%20%E7%A8%BF%E4%BB%B6.md)。";
    const matched = matchMentionedArtifacts(md, items);
    expect(matched.map((m) => m.name)).toEqual(["01_立论与提纲.md", "带空格 稿件.md"]);
  });
});

describe("格式化与工作区单真相源更新", () => {
  test("shortHost / dirShortName / formatTokensCompact 边界行为", () => {
    expect(shortHost("https://api.example.com/v1/messages")).toBe("api.example.com");
    expect(shortHost("not-a-url")).toBe("not-a-url");
    expect(dirShortName("/workspace/demo-app/")).toBe("demo-app");
    expect(formatTokensCompact(142500)).toBe("143K");
    expect(formatTokensCompact(1_000_000)).toBe("1M");
  });

  test("接入服务端 workspace 后，分组与置顶目录直接乐观更新 store.workspace", () => {
    store.set({
      workspace: {
        version: 1,
        updatedAt: Date.now(),
        groups: [],
        sessions: {},
        pinnedDirs: [],
        recentDirs: [],
      },
    });
    const gid = createGroup("核心项目");
    expect(gid).toBeTruthy();
    expect(store.getSnapshot().workspace?.groups.some((g) => g.id === gid && g.name === "核心项目")).toBe(true);

    togglePinDir("/workspace/demo-app");
    expect(store.getSnapshot().workspace?.pinnedDirs).toContain("/workspace/demo-app");

    togglePinDir("/workspace/demo-app");
    expect(store.getSnapshot().workspace?.pinnedDirs).not.toContain("/workspace/demo-app");
  });
});

describe("Claude 时间线单轮一体化聚合、粘贴标签净化与指令宏解析", () => {
  test("过滤 <task-notification> 伪用户气泡与无 agentType 噪声微代理，并聚合为单轮 assistant-turn", () => {
    const blocks: Block[] = [
      { id: "u1", seq: 1, order: 1, ts: 1000, kind: "user", text: "[快捷指令 /github] 写一份 README", origin: "phone" },
      { id: "t1", seq: 2, order: 2, ts: 1100, kind: "tool", toolUseId: "tu1", name: "Agent", category: "agent", title: "探查代码", inputPreview: "{}", status: "ok", startedAt: 1100, endedAt: 1200, durationMs: 100, hasFull: false },
      { id: "s-real", seq: 3, order: 3, ts: 1200, kind: "subagent", agentId: "a-real", agentType: "Explore", status: "done", startedAt: 1200, endedAt: 5000, finalText: "done" },
      { id: "t-child", seq: 4, order: 4, ts: 1300, kind: "tool", toolUseId: "tu2", name: "Read", category: "file", title: "README.md", inputPreview: "{}", status: "ok", startedAt: 1300, endedAt: 1400, durationMs: 100, hasFull: false, agentId: "a-real" },
      { id: "s-noise", seq: 5, order: 5, ts: 1500, kind: "subagent", agentId: "a-noise", status: "done", startedAt: 1500, endedAt: 1550, finalText: "Reading styles.css" },
      { id: "u-internal", seq: 6, order: 6, ts: 5100, kind: "user", text: "<task-notification>\n<task-id>a-real</task-id>\n</task-notification>", origin: "pc" },
      { id: "t2", seq: 7, order: 7, ts: 5200, kind: "tool", toolUseId: "tu3", name: "Bash", category: "shell", title: "bun test", inputPreview: "{}", status: "ok", startedAt: 5200, endedAt: 5400, durationMs: 200, hasFull: false },
      { id: "a1", seq: 8, order: 8, ts: 6000, kind: "assistant", markdown: "已写好 README。", final: true },
    ];

    const items = buildTimelineItems(blocks);
    expect(items.length).toBe(2);
    expect(items[0]?.type).toBe("block");
    expect(items[1]?.type).toBe("assistant-turn");

    if (items[1]?.type === "assistant-turn") {
      expect(items[1].segments.length).toBe(2);
      expect(items[1].segments[0]?.kind).toBe("step-group");
      expect(items[1].segments[1]?.kind).toBe("assistant");
      expect(items[1].ts).toBe(6000);
      expect(items[1].hasRunning).toBe(false);
      expect(items[1].lastAssistantFinal).toBe(true);
      expect(items[1].hasAssistantText).toBe(true);
      expect(items[1].allAssistantMarkdown).toBe("已写好 README。");

      const firstSeg = items[1].segments[0];
      if (firstSeg?.kind === "step-group") {
        expect(firstSeg.blocks.some((b) => b.kind === "subagent-entry" && b.id === "s-real")).toBe(true);
        expect(firstSeg.blocks.some((b) => b.id === "s-noise")).toBe(false);
        const summary = summarizeStepGroup(firstSeg.blocks, 6000);
        expect(summary.status).toBe("ok");
        expect(summary.toolCount).toBe(3);
        expect(summary.title).toContain("已执行 3 步");
      }
    }
  });

  test("交替「文字→工具→文字→工具→send_file→总结」合为 1 张 assistant-turn，且 user/decision/notice 正确切分", () => {
    const blocks: Block[] = [
      { id: "u1", seq: 1, order: 1, ts: 1000, kind: "user", text: "检查域名并发送报告", origin: "phone" },
      { id: "a1", seq: 2, order: 2, ts: 1100, kind: "assistant", markdown: "我先读取配置。", final: false },
      { id: "t1", seq: 3, order: 3, ts: 1200, kind: "tool", toolUseId: "tu1", name: "Read", category: "file", title: "读取 dev.json", inputPreview: "{}", status: "ok", startedAt: 1200, endedAt: 1250, durationMs: 50, hasFull: false },
      { id: "t2", seq: 4, order: 4, ts: 1300, kind: "tool", toolUseId: "tu2", name: "Bash", category: "shell", title: "查询 DNS", inputPreview: "{}", status: "ok", startedAt: 1300, endedAt: 1500, durationMs: 200, hasFull: false },
      { id: "a2", seq: 5, order: 5, ts: 1600, kind: "assistant", markdown: "已查到记录，现在生成报告。", final: false },
      { id: "t3", seq: 6, order: 6, ts: 1700, kind: "tool", toolUseId: "tu3", name: "mcp__claudedock__send_file", category: "mcp", title: "发送文件", inputPreview: '{"paths":["/home/dev/report.md"]}', status: "ok", startedAt: 1700, endedAt: 1750, durationMs: 50, hasFull: false },
      { id: "a3", seq: 7, order: 7, ts: 1800, kind: "assistant", markdown: "全部完成，报告已发送。", final: true },
      { id: "d1", seq: 8, order: 8, ts: 1900, kind: "decision", decisionId: "dec1", summary: "允许执行命令", status: "allowed", by: "phone" },
      { id: "n1", seq: 9, order: 9, ts: 2000, kind: "notice", level: "info", text: "已切换分支" },
      { id: "u2", seq: 10, order: 10, ts: 2100, kind: "user", text: "继续下一步", origin: "phone" },
      { id: "t4", seq: 11, order: 11, ts: 2200, kind: "tool", toolUseId: "tu4", name: "Bash", category: "shell", title: "bun test", inputPreview: "{}", status: "ok", startedAt: 2200, endedAt: 2400, durationMs: 200, hasFull: false },
    ];

    const items = buildTimelineItems(blocks);
    expect(items.map((i) => (i.type === "assistant-turn" ? "assistant-turn" : i.block.kind))).toEqual([
      "user",
      "assistant-turn",
      "decision",
      "notice",
      "user",
      "assistant-turn",
    ]);

    const turn1 = items[1];
    expect(turn1?.type).toBe("assistant-turn");
    if (turn1?.type === "assistant-turn") {
      expect(turn1.segments.map((s) => s.kind)).toEqual(["assistant", "step-group", "assistant", "tool", "assistant"]);
      expect(turn1.allAssistantMarkdown).toBe("我先读取配置。\n\n已查到记录，现在生成报告。\n\n全部完成，报告已发送。");
      // 历史轮次即使 sessionBusy=true 也不显示「生成中…」
      expect(assistantTurnStatusLabel(turn1, { isLastTurn: false, sessionBusy: true })).toEqual({ running: false, label: "回复完成" });
    }

    const turn2 = items[5];
    expect(activeAssistantTurnIndex(items)).toBe(5);
    if (turn2?.type === "assistant-turn") {
      // 纯工具末轮：空闲时显示「执行完成」，会话活跃时显示「生成中…」
      expect(assistantTurnStatusLabel(turn2, { isLastTurn: true, sessionBusy: false })).toEqual({ running: false, label: "执行完成" });
      expect(assistantTurnStatusLabel(turn2, { isLastTurn: true, sessionBusy: true })).toEqual({ running: true, label: "生成中…" });
    }

    // 若最后追加了新的 user 块，前面所有 assistant-turn 都不再是活跃末轮
    const withNewUser = buildTimelineItems([
      ...blocks,
      { id: "u3", seq: 12, order: 12, ts: 2500, kind: "user", text: "再来一轮", origin: "phone" },
    ]);
    expect(activeAssistantTurnIndex(withNewUser)).toBe(-1);
  });

  test("AssistantTurnBlock 渲染单一头像、单卡片、单一状态栏与复制按钮", () => {
    const blocks: Block[] = [
      { id: "a1", seq: 1, order: 1, ts: 1000, kind: "assistant", markdown: "先看下配置。", final: false },
      { id: "t1", seq: 2, order: 2, ts: 1100, kind: "tool", toolUseId: "tu1", name: "Read", category: "file", title: "读取配置", inputPreview: "{}", status: "ok", startedAt: 1100, endedAt: 1150, durationMs: 50, hasFull: false },
      { id: "t2", seq: 3, order: 3, ts: 1200, kind: "tool", toolUseId: "tu2", name: "Bash", category: "shell", title: "校验服务", inputPreview: "{}", status: "ok", startedAt: 1200, endedAt: 1300, durationMs: 100, hasFull: false },
      { id: "a2", seq: 4, order: 4, ts: 1400, kind: "assistant", markdown: "检查完毕，一切正常。", final: true },
    ];
    const items = buildTimelineItems(blocks);
    const turn = items[0];
    expect(turn?.type).toBe("assistant-turn");
    if (turn?.type === "assistant-turn") {
      const dummyClient = { request: async () => ({ ok: true }) } as unknown as HubClient;
      const html = renderToStaticMarkup(createElement(AssistantTurnBlock, {
        item: turn,
        sessionId: "sess-1",
        client: dummyClient,
        engine: "claude",
        isLastTurn: true,
        sessionBusy: false,
      }));
      expect((html.match(/class="msg-avatar-wrap"/g) ?? []).length).toBe(1);
      expect((html.match(/class="blk-meta turn-meta"/g) ?? []).length).toBe(1);
      expect(html).toContain("回复完成");
      expect(html).not.toContain("生成中…");
      expect(html).toContain('class="turn-copy-btn"');
    }
  });

  test("assistantTurnStatusLabel 在空闲态不被残留 running 工具/子代理锁死，并正确处理运行态、首帧未知态与后续新步骤", () => {
    // 1. 残留 running 工具 + 最后有定稿正文，但会话已明确回到空闲态（sessionBusy: false, sessionPhaseKnown: true）
    const staleToolWithFinal = buildTimelineItems([
      { id: "t-stale", seq: 1, order: 1, ts: 1000, kind: "tool", toolUseId: "tu-s", name: "Bash", category: "shell", title: "后台任务", inputPreview: "{}", status: "running", startedAt: 1000, hasFull: false },
      { id: "a-final", seq: 2, order: 2, ts: 1500, kind: "assistant", markdown: "处理完成。", final: true },
    ])[0];
    expect(staleToolWithFinal?.type).toBe("assistant-turn");
    if (staleToolWithFinal?.type === "assistant-turn") {
      expect(staleToolWithFinal.hasRunning).toBe(true);
      expect(staleToolWithFinal.lastAssistantFinal).toBe(true);
      expect(assistantTurnStatusLabel(staleToolWithFinal, { isLastTurn: true, sessionBusy: false, sessionPhaseKnown: true })).toEqual({
        running: false,
        label: "回复完成",
      });
      // 兼容缺省 sessionPhaseKnown（默认 true）
      expect(assistantTurnStatusLabel(staleToolWithFinal, { isLastTurn: true, sessionBusy: false })).toEqual({
        running: false,
        label: "回复完成",
      });
      // 首帧未知态时，因已定稿 lastAssistantFinal=true，也不误显「生成中…」
      expect(assistantTurnStatusLabel(staleToolWithFinal, { isLastTurn: true, sessionBusy: false, sessionPhaseKnown: false })).toEqual({
        running: false,
        label: "回复完成",
      });

      const dummyClient = { request: async () => ({ ok: true }) } as unknown as HubClient;
      const html = renderToStaticMarkup(createElement(AssistantTurnBlock, {
        item: staleToolWithFinal,
        sessionId: "sess-idle",
        client: dummyClient,
        engine: "claude",
        isLastTurn: true,
        sessionBusy: false,
        sessionPhaseKnown: true,
      }));
      expect(html).toContain("回复完成");
      expect(html).not.toContain("生成中…");
    }

    // 2. 残留 running 子代理 + 未定稿正文（lastAssistantFinal: false），会话空闲仍必须返回「回复完成」
    const staleSubWithoutFinal = buildTimelineItems([
      { id: "s-stale", seq: 1, order: 1, ts: 1000, kind: "subagent", agentId: "ag-1", agentType: "Explore", status: "running", startedAt: 1000 },
      { id: "a-draft", seq: 2, order: 2, ts: 1200, kind: "assistant", markdown: "这是最终答复文本。", final: false },
    ])[0];
    expect(staleSubWithoutFinal?.type).toBe("assistant-turn");
    if (staleSubWithoutFinal?.type === "assistant-turn") {
      expect(staleSubWithoutFinal.hasRunning).toBe(true);
      expect(staleSubWithoutFinal.lastAssistantFinal).toBe(false);
      // 会话明确空闲：无论 lastAssistantFinal 是 true 还是 false，都返回回复完成
      expect(assistantTurnStatusLabel(staleSubWithoutFinal, { isLastTurn: true, sessionBusy: false, sessionPhaseKnown: true })).toEqual({
        running: false,
        label: "回复完成",
      });
      // 会话运行中且未定稿：返回「生成中…」
      expect(assistantTurnStatusLabel(staleSubWithoutFinal, { isLastTurn: true, sessionBusy: true, sessionPhaseKnown: true })).toEqual({
        running: true,
        label: "生成中…",
      });
      // 首帧未知态（尚未收到 session.state）且 hasRunning && !lastAssistantFinal：返回「生成中…」
      expect(assistantTurnStatusLabel(staleSubWithoutFinal, { isLastTurn: true, sessionBusy: false, sessionPhaseKnown: false })).toEqual({
        running: true,
        label: "生成中…",
      });
    }

    // 3. assistant(final: true) 之后紧跟新 tool(running)：lastAssistantFinal 必须重置为 false，运行态返回「生成中…」
    const finalThenNewTool = buildTimelineItems([
      { id: "a-mid", seq: 1, order: 1, ts: 1000, kind: "assistant", markdown: "我先定稿一段，再跑一个工具。", final: true },
      { id: "t-next", seq: 2, order: 2, ts: 1100, kind: "tool", toolUseId: "tu-next", name: "Bash", category: "shell", title: "执行校验", inputPreview: "{}", status: "running", startedAt: 1100, hasFull: false },
    ])[0];
    expect(finalThenNewTool?.type).toBe("assistant-turn");
    if (finalThenNewTool?.type === "assistant-turn") {
      expect(finalThenNewTool.hasRunning).toBe(true);
      expect(finalThenNewTool.lastAssistantFinal).toBe(false);
      expect(assistantTurnStatusLabel(finalThenNewTool, { isLastTurn: true, sessionBusy: true, sessionPhaseKnown: true })).toEqual({
        running: true,
        label: "生成中…",
      });
      expect(assistantTurnStatusLabel(finalThenNewTool, { isLastTurn: true, sessionBusy: false, sessionPhaseKnown: true })).toEqual({
        running: false,
        label: "回复完成",
      });
    }

    // 4. assistant(final: true) 之后紧跟 thinking / subagent 也会重置 lastAssistantFinal
    const finalThenThinking = buildTimelineItems([
      { id: "a-t1", seq: 1, order: 1, ts: 1000, kind: "assistant", markdown: "阶段回复", final: true },
      { id: "th-1", seq: 2, order: 2, ts: 1100, kind: "thinking", text: "继续思考下一步" },
    ])[0];
    expect(finalThenThinking?.type).toBe("assistant-turn");
    if (finalThenThinking?.type === "assistant-turn") {
      expect(finalThenThinking.lastAssistantFinal).toBe(false);
      expect(assistantTurnStatusLabel(finalThenThinking, { isLastTurn: true, sessionBusy: true })).toEqual({
        running: true,
        label: "生成中…",
      });
    }
  });

  test("stripPastedContentTags 正确剥离带属性闭合标签、前导空行与多块粘贴", () => {
    const wrapped = '\n\n<pasted_content id="fbba">\n第一行内容\n第二行内容\n</pasted_content id="fbba">\n';
    expect(stripPastedContentTags(wrapped)).toBe("第一行内容\n第二行内容");

    const multi = [
      "请对比两段：",
      '<pasted_content id="a1">',
      "段落 A",
      '</pasted_content id="a1">',
      '<pasted_content id="b2">',
      "段落 B",
      "</pasted_content>",
    ].join("\n");
    expect(stripPastedContentTags(multi)).toBe("请对比两段：\n段落 A\n段落 B");

    const plain = "普通消息\n\n保留原始空行";
    expect(stripPastedContentTags(plain)).toBe(plain);
  });

  test("parseMacroDisplay 兼容 <pasted_content> 包裹、上传文件前缀与多行参数宏", () => {
    const pastedCf = [
      "",
      '<pasted_content id="fbba">',
      "[快捷指令 /cf] 查 example.com 的 DNS 记录",
      "",
      "请按以下步骤执行 Cloudflare 相关操作：",
      "1. 查看 /home/dev/dev.json",
      '</pasted_content id="fbba">',
    ].join("\n");
    const parsedCf = parseMacroDisplay(pastedCf);
    expect(parsedCf).toEqual({
      cmd: "/cf",
      summary: "查 example.com 的 DNS 记录",
      body: "请按以下步骤执行 Cloudflare 相关操作：\n1. 查看 /home/dev/dev.json",
    });

    const withAttachments = [
      '<pasted_content id="att1">',
      "[已上传文件，已保存到本机，请直接读取查看]",
      "- /home/dev/shot.png (image/png, 42 KB)",
      "- /home/dev/notes.txt",
      "",
      "[快捷指令 /cf] 核对以下域名：",
      "1. example.com",
      "2. app.example.com",
      "",
      "请按以下步骤执行 Cloudflare 相关操作：",
      "1. 查看配置",
      '</pasted_content id="att1">',
    ].join("\n");
    const parsedAtt = parseMacroDisplay(withAttachments);
    expect(parsedAtt).toEqual({
      cmd: "/cf",
      summary: "核对以下域名：\n1. example.com\n2. app.example.com",
      body: "请按以下步骤执行 Cloudflare 相关操作：\n1. 查看配置",
      attachments: ["/home/dev/shot.png (image/png, 42 KB)", "/home/dev/notes.txt"],
    });

    // UserBlock 渲染不残留 <pasted_content 且展示胶囊与附件
    const macroHtml = renderToStaticMarkup(createElement(UserBlock, {
      block: { id: "u-m", seq: 1, order: 1, ts: 1000, kind: "user", text: withAttachments, origin: "phone" },
    }));
    expect(macroHtml).not.toContain("pasted_content");
    expect(macroHtml).toContain('class="macro-pill">/cf<');
    expect(macroHtml).toContain("shot.png");
    expect(macroHtml).toContain("查看展开指令");

    const plainHtml = renderToStaticMarkup(createElement(UserBlock, {
      block: { id: "u-p", seq: 2, order: 2, ts: 1000, kind: "user", text: '\n<pasted_content id="x1">\n普通粘贴文本\n</pasted_content id="x1">', origin: "pc" },
    }));
    expect(plainHtml).not.toContain("pasted_content");
    expect(plainHtml).toContain("普通粘贴文本");
  });

  test("顶栏 stateLine 紧凑显示不输出超长原始命令，cleanTopic 剥离粘贴标签、快捷指令外壳与内部通知", () => {
    const line = stateLine({ phase: "tool", since: 1000, activeTools: 3, label: "ls -lh /very/long/command/path" }, 17000);
    expect(line).toBe("执行中 (3) 16s");
    expect(line).not.toContain("/very/long/command/path");

    expect(cleanTopic("[快捷指令 /github] 参考 claude-dock 写 README\n\n请按以下步骤执行")).toBe("/github 参考 claude-dock 写 README");
    expect(cleanTopic('\n\n<pasted_content id="fbba">\n[快捷指令 /cf] 检查 example.com\n\n请按以下步骤执行\n</pasted_content id="fbba">')).toBe("/cf 检查 example.com");
    expect(cleanTopic('<pasted_content id="p1">\n排查 nginx 502\n</pasted_content id="p1">')).toBe("排查 nginx 502");
    expect(cleanTopic("<task-notification>\n<task-id>abc</task-id>")).toBeNull();
  });
});
