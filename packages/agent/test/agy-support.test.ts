import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyNotFoundError, resolveAgy } from "../src/agy-path";
import { handleMcpMessage } from "../src/mcp-bridge";
import { AgyHookAdapter, agyHookStdoutResponse, extractAgyUserText } from "../src/session/agy-adapter";
import { buildAgyHooksJson, ensureAgyBridgePlugin } from "../src/session/agy-plugin";
import { ArtifactTracker } from "../src/session/artifacts";
import { BlockEngine } from "../src/session/block-engine";
import { buildAgyArgs, parseSessionArgs } from "../src/session/host";
import { JsonlReader } from "../src/session/jsonl-reader";
import { formatTool, isSendFileToolName, isTaskTool } from "../src/session/tool-format";

describe("agy-path", () => {
  test("resolves env override, config path, and PATH", () => {
    const r1 = resolveAgy({ agyCmd: ["/custom/agy"], runVersion: () => "1.5.25" });
    expect(r1).toEqual({ cmd: ["/custom/agy"], version: "1.5.25" });

    const r2 = resolveAgy({ agyCmd: [], configAgyPath: "/opt/agy", runVersion: () => undefined });
    expect(r2).toEqual({ cmd: ["/opt/agy"] });

    const r3 = resolveAgy({ agyCmd: [], where: (n) => (n === "agy" ? ["/home/u/.local/bin/agy"] : []), platform: "linux", runVersion: () => "1.5.25" });
    expect(r3).toEqual({ cmd: ["/home/u/.local/bin/agy"], version: "1.5.25" });

    expect(() => resolveAgy({ agyCmd: [], where: () => [], exists: () => false, platform: "linux", userProfile: "/none" })).toThrow(AgyNotFoundError);
  });
});

describe("agy-plugin", () => {
  test("creates global plugin with hooks, script, and mcp_config", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "cd-agy-plug-"));
    try {
      const p = ensureAgyBridgePlugin({ selfCmd: ["/usr/local/bin/claudedock"], userHome: fakeHome, platform: "linux" });
      expect(existsSync(p.pluginJsonPath)).toBe(true);
      expect(existsSync(p.hooksJsonPath)).toBe(true);
      expect(existsSync(p.mcpConfigPath)).toBe(true);
      expect(existsSync(join(p.dir, "hook.sh"))).toBe(true);

      const hooks = JSON.parse(readFileSync(p.hooksJsonPath, "utf8")) as Record<string, Record<string, unknown>>;
      expect(hooks["claudedock-bridge"]?.PreToolUse).toBeDefined();
      expect(hooks["claudedock-bridge"]?.Stop).toBeDefined();

      const mcp = JSON.parse(readFileSync(p.mcpConfigPath, "utf8")) as { mcpServers: { claudedock: { command: string; args: string[] } } };
      expect(mcp.mcpServers.claudedock.command).toBe("/usr/local/bin/claudedock");
      expect(mcp.mcpServers.claudedock.args).toEqual(["mcp-bridge", "--from-env"]);

      const winHooks = buildAgyHooksJson("win32");
      expect(JSON.stringify(winHooks)).toContain("hook.cmd PreToolUse");
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe("agy-adapter & jsonl-reader & block-engine", () => {
  test("extractAgyUserText strips USER_REQUEST tags", () => {
    const raw = "<USER_REQUEST>\n帮我检查一下日志\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>";
    expect(extractAgyUserText(raw)).toBe("帮我检查一下日志");
    expect(extractAgyUserText("plain prompt")).toBe("plain prompt");
  });

  test("agyHookStdoutResponse returns valid decisions", () => {
    expect(JSON.parse(agyHookStdoutResponse("PreToolUse", "{}"))).toEqual({ decision: "ask" });
    expect(JSON.parse(agyHookStdoutResponse("PreToolUse", '{"decision":"deny","reason":"no"}'))).toEqual({ decision: "deny", reason: "no" });
    expect(JSON.parse(agyHookStdoutResponse("Stop", "{}"))).toEqual({ decision: "stop" });
    expect(JSON.parse(agyHookStdoutResponse("PostToolUse", "{}"))).toEqual({});
  });

  test("translates full agy turn and captures transcript_full.jsonl thinking, text, tools, and tasks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cd-agy-turn-"));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      const tp = join(dir, "transcript_full.jsonl");
      const sampleFile = join(work, "out.txt");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(home, { recursive: true });
      mkdirSync(work, { recursive: true });
      writeFileSync(sampleFile, "hello\n", "utf8");
      writeFileSync(tp, [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n列出目录\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", thinking: "先执行 ls 命令", model: "gemini-4-neon-high" }),
      ].join("\n") + "\n", "utf8");

      const adapter = new AgyHookAdapter({ continueLast: false });
      const artifacts = new ArtifactTracker({ home, cwd: work, sessionId: "s1", sessionTitle: "demo" });
      const engine = new BlockEngine({ cwd: work, artifacts });

      const dispatch = (ev: string, body: Record<string, unknown>, ts: number) => {
        for (const t of adapter.translate(ev, body)) engine.handleEvent(t.event, t.body, ts);
      };

      const base = { conversationId: "c1", rootConversationId: "c1", transcriptPath: tp, modelName: "gemini-4-neon-high", cwd: work };
      dispatch("SessionStart", { ...base, lastUserInput: "列出目录" }, 1000);
      expect(engine.state.phase).toBe("idle");
      expect(engine.model).toBe("gemini-4-neon-high");

      dispatch("PreInvocation", { ...base, invocationNum: 0, initialNumSteps: 1, lastUserInput: "列出目录" }, 1010);
      expect(engine.state.phase).toBe("thinking");

      dispatch("PreToolUse", { ...base, stepIdx: 2, toolCall: { id: "call_1", name: "run_command", args: { CommandLine: "ls -la", toolSummary: "List dir" } } }, 1020);
      expect(engine.state.phase).toBe("tool");

      dispatch("PostToolUse", { ...base, stepIdx: 2, error: "", result: "Command exited with code 0.\nhello", toolCall: { id: "call_1", name: "run_command", args: { CommandLine: "ls -la" } } }, 1030);

      dispatch("PreToolUse", { ...base, stepIdx: 3, toolCall: { id: "call_2", name: "update_steps", args: { steps: [{ title: "检查目录", status: "done" }, { title: "输出结果", status: "in_progress" }] } } }, 1040);
      dispatch("PostToolUse", { ...base, stepIdx: 3, error: "", result: "OK", toolCall: { id: "call_2", name: "update_steps", args: {} } }, 1050);

      dispatch("PreToolUse", { ...base, stepIdx: 4, toolCall: { id: "call_3", name: "write_file", args: { Path: sampleFile, Content: "hello\n" } } }, 1060);
      dispatch("PostToolUse", { ...base, stepIdx: 4, error: "", result: "Wrote file", toolCall: { id: "call_3", name: "write_file", args: { Path: sampleFile, Content: "hello\n" } } }, 1070);

      // 追加最终回复到 transcript
      writeFileSync(tp, readFileSync(tp, "utf8") + JSON.stringify({ step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", content: "目录检查完成！" }) + "\n", "utf8");
      dispatch("Stop", { ...base, terminationReason: "NO_TOOL_CALL", error: "", fullyIdle: true }, 1080);

      expect(engine.state.phase).toBe("idle");
      const all = engine.store.all();
      expect(all.some((b) => b.kind === "user" && b.text === "列出目录")).toBe(true);
      expect(all.some((b) => b.kind === "thinking" && b.text === "先执行 ls 命令")).toBe(true);
      expect(all.some((b) => b.kind === "tool" && b.name === "run_command" && b.category === "shell" && b.status === "ok")).toBe(true);
      expect(all.some((b) => b.kind === "tasks" && b.items.length === 2 && b.items[0]?.status === "completed")).toBe(true);
      expect(all.some((b) => b.kind === "assistant" && b.markdown === "目录检查完成！" && b.final === true)).toBe(true);
      expect(artifacts.all().some((a) => a.name === "out.txt" && a.action === "created")).toBe(true);

      // 历史回放（--continue）
      const reader = new JsonlReader(tp);
      const hist = reader.readHistory(20);
      expect(hist.map((h) => `${h.kind}:${h.text}`)).toEqual(["user:列出目录", "assistant:目录检查完成！"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("formats agy tools and diffs properly", () => {
    expect(isTaskTool("update_steps")).toBe(true);
    expect(isSendFileToolName("claudedock_send_file")).toBe(true);
    expect(isSendFileToolName("mcp_claudedock_send_file")).toBe(true);

    const editFmt = formatTool("edit_file", { Path: "/tmp/a.ts", Target: "old", Replacement: "new" });
    expect(editFmt.category).toBe("file");
    expect(editFmt.diff).toEqual([{ path: "/tmp/a.ts", before: "old", after: "new" }]);

    const cmdFmt = formatTool("run_command", { CommandLine: "echo hi", toolSummary: "Print hi" });
    expect(cmdFmt.category).toBe("shell");
    expect(cmdFmt.title).toBe("echo hi");

    expect(buildAgyArgs({ agyCmd: ["agy"], continueLast: true, agyArgs: ["--model", "gemini-4-neon-high", "--dangerously-skip-permissions"] }))
      .toEqual(["agy", "--continue", "--dangerously-skip-permissions", "--model", "gemini-4-neon-high"]);
    expect(parseSessionArgs({ "host-id": "h1", cwd: "/tmp", engine: "agy" })?.engine).toBe("agy");
  });

  test("mcp-bridge returns empty tools when inactive (--from-env without session id)", async () => {
    const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { home: "/tmp", sessionId: "", inactive: true });
    expect((res?.result as { tools: unknown[] }).tools).toEqual([]);
  });

  test("subagent transcript never hijacks main session & reactive wakeup does not duplicate user bubble", () => {
    const dir = mkdtempSync(join(tmpdir(), "cd-agy-sub-"));
    try {
      const mainTp = join(dir, "main_transcript.jsonl");
      const subTp = join(dir, "sub_transcript.jsonl");
      writeFileSync(mainTp, "", "utf8");
      writeFileSync(subTp, JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "调研结果已通过 send_message 发送给调用方。" }) + "\n", "utf8");

      const engine = new BlockEngine({ cwd: dir });
      const adapter = new AgyHookAdapter();
      const dispatch = (event: string, body: Record<string, unknown>, ts: number) => {
        for (const ev of adapter.translate(event, body)) engine.handleEvent(ev.event, ev.body, ts);
      };

      const mainBase = { conversationId: "root-1", rootConversationId: "root-1", transcriptPath: mainTp, modelName: "gemini-4-neon", cwd: dir };
      const subBase = { conversationId: "sub-99", rootConversationId: "root-1", transcriptPath: subTp, modelName: "gemini-4-neon", cwd: dir };
      const userRaw = "<USER_REQUEST>\n调研这两个问题\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-06T19:20:36+08:00.\n</ADDITIONAL_METADATA>";

      dispatch("SessionStart", mainBase, 1000);
      dispatch("PreInvocation", { ...mainBase, invocationNum: 0, initialNumSteps: 10, lastUserInput: userRaw }, 1010);
      // 子代理启动、执行工具并结束，带子代理自己的 transcriptPath
      dispatch("SessionStart", subBase, 1020);
      dispatch("PreToolUse", { ...subBase, stepIdx: 1, toolCall: { id: "sub_call_1", name: "read_file", args: { Path: "/tmp/x" } } }, 1030);
      dispatch("PostToolUse", { ...subBase, stepIdx: 1, error: "", result: "ok", toolCall: { id: "sub_call_1", name: "read_file", args: { Path: "/tmp/x" } } }, 1040);
      dispatch("Stop", { ...subBase, terminationReason: "NO_TOOL_CALL" }, 1050);

      // 主会话收到子代理汇报被唤醒：initialNumSteps 增长，但 lastUserInput 完全一致
      dispatch("PreInvocation", { ...mainBase, invocationNum: 0, initialNumSteps: 14, lastUserInput: userRaw }, 1060);
      engine.readJsonlNow();

      const all = engine.store.all();
      expect(all.filter((b) => b.kind === "user")).toHaveLength(1);
      expect(all.some((b) => b.kind === "assistant" && b.markdown.includes("send_message"))).toBe(false);
      expect(engine.transcriptPath).toBe(mainTp);

      // 中断后回到空闲态
      dispatch("PreToolUse", { ...mainBase, stepIdx: 15, toolCall: { id: "main_call_1", name: "run_command", args: { CommandLine: "sleep 60" } } }, 1070);
      expect(engine.state.phase).toBe("tool");
      engine.markInterruptedToIdle(true);
      expect(engine.state.phase).toBe("idle");
      expect(engine.state.activeTools).toBe(0);
      const toolB = engine.store.all().find((b) => b.kind === "tool" && b.toolUseId === "main_call_1");
      expect(toolB?.kind === "tool" && toolB.status === "error" && toolB.error === "已中断").toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
