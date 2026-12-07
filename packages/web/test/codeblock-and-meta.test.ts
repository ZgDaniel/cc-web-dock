import { describe, expect, test } from "bun:test";
import { createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Block } from "@claudedock/shared";
import { AssistantBlock, CodeBlock, MARKDOWN_COMPONENTS, REMARK_PLUGINS } from "../src/components/chat/blocks";
import { cleanTopic, dirShortName, formatTokensCompact, shortHost, stateLine } from "../src/lib/format";
import { createGroup, togglePinDir } from "../src/lib/session-meta";
import { buildTimelineItems, summarizeStepGroup } from "../src/lib/timeline";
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

describe("Claude 时间线收纳、子代理过滤与顶栏状态对齐", () => {
  test("过滤 <task-notification> 伪用户气泡与无 agentType 噪声微代理，并将工具+子代理统一折叠为 1 个 step-group", () => {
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
    expect(items.length).toBe(3);
    expect(items[0]?.type).toBe("block");
    expect(items[1]?.type).toBe("step-group");
    expect(items[2]?.type).toBe("block");

    if (items[1]?.type === "step-group") {
      expect(items[1].blocks.some((b) => b.kind === "subagent-entry" && b.id === "s-real")).toBe(true);
      expect(items[1].blocks.some((b) => b.id === "s-noise")).toBe(false);
      const summary = summarizeStepGroup(items[1].blocks, 6000);
      expect(summary.status).toBe("ok");
      expect(summary.toolCount).toBe(3);
      expect(summary.title).toContain("已执行 3 步");
    }
  });

  test("顶栏 stateLine 紧凑显示不输出超长原始命令，cleanTopic 剥离快捷指令外壳与内部通知", () => {
    const line = stateLine({ phase: "tool", since: 1000, activeTools: 3, label: "ls -lh /very/long/command/path" }, 17000);
    expect(line).toBe("执行中 (3) 16s");
    expect(line).not.toContain("/very/long/command/path");

    expect(cleanTopic("[快捷指令 /github] 参考 claude-dock 写 README\n\n请按以下步骤执行")).toBe("/github 参考 claude-dock 写 README");
    expect(cleanTopic("<task-notification>\n<task-id>abc</task-id>")).toBeNull();
  });
});
