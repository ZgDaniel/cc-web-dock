import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyNotFoundError, resolveAgy, wrapWinBatchCmd } from "../src/agy-path";
import { DEFAULT_CONFIG } from "../src/config";
import { defaultCheckAgy } from "../src/daemon/launcher";
import { deleteEnvCaseInsensitive } from "../src/env";
import { handleMcpMessage } from "../src/mcp-bridge";
import { AgyHookAdapter, agyHookStdoutResponse, extractAgyUserText, resolveAgyTranscriptPath } from "../src/session/agy-adapter";
import { buildAgyHookScriptCmd, buildAgyHookScriptSh, buildAgyHooksJson, ensureAgyBridgePlugin } from "../src/session/agy-plugin";
import { ArtifactTracker } from "../src/session/artifacts";
import { BlockEngine } from "../src/session/block-engine";
import { buildAgyArgs, buildClaudeEnv, NESTED_ENV, parseSessionArgs, trustOptionArrowKey } from "../src/session/host";
import { JsonlReader } from "../src/session/jsonl-reader";
import { formatTool, isSendFileToolName, isTaskTool, unwrapAgyArgs } from "../src/session/tool-format";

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

      const winHooks = buildAgyHooksJson("win32", ["C:\\Program Files\\Claude Dock\\claudedock.exe"]);
      const winJson = JSON.stringify(winHooks);
      expect(winJson).not.toContain("hook.cmd");
      expect(winJson).toContain('\\"C:\\\\Program Files\\\\Claude Dock\\\\claudedock.exe\\" hook-forward --engine agy --event PreToolUse --from-env');

      const shScript = buildAgyHookScriptSh(["/usr/local/bin/claudedock"]);
      expect(shScript).toContain('echo "{}"');
      expect(shScript).not.toContain('"decision":"ask"');

      const cmdScript = buildAgyHookScriptCmd(["C:\\Program Files\\Claude Dock\\claudedock.exe"]);
      expect(cmdScript).toContain("chcp 65001 >nul");
      expect(cmdScript).toContain("echo {}");
      expect(cmdScript).not.toContain('"decision":"ask"');
      expect(cmdScript).toContain('"C:\\Program Files\\Claude Dock\\claudedock.exe" hook-forward');
      expect(cmdScript).not.toContain('\\"');
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("hook-forward --engine agy --from-env returns safe defaults when CLAUDEDOCK_HOOK_URL is unset", () => {
    const mainTs = join(import.meta.dir, "..", "src", "main.ts");
    const cleanEnv = { ...process.env };
    deleteEnvCaseInsensitive(cleanEnv, ["CLAUDEDOCK_HOOK_URL"]);

    const pre = Bun.spawnSync([process.execPath, mainTs, "hook-forward", "--engine", "agy", "--event", "PreToolUse", "--from-env"], {
      env: cleanEnv,
      stdin: new TextEncoder().encode("{}"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(pre.exitCode).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(pre.stdout))).toEqual({});

    const post = Bun.spawnSync([process.execPath, mainTs, "hook-forward", "--engine", "agy", "--event", "PostToolUse", "--from-env"], {
      env: cleanEnv,
      stdin: new TextEncoder().encode("{}"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(post.exitCode).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(post.stdout))).toEqual({});
  });
});

describe("Windows agy path, env & trust direction", () => {
  test("Windows resolveAgy prioritizes .exe over .cmd over bare shim, wraps .cmd/.bat, and scans AppData", () => {
    expect(wrapWinBatchCmd("C:\\npm\\agy.cmd", "win32")).toEqual(["cmd.exe", "/d", "/s", "/c", "C:\\npm\\agy.cmd"]);
    expect(wrapWinBatchCmd("C:\\bin\\agy.exe", "win32")).toEqual(["C:\\bin\\agy.exe"]);

    // 1. where("agy.exe") 优先于 where("agy.cmd")
    const rExe = resolveAgy({
      agyCmd: [],
      platform: "win32",
      where: (n) => (n === "agy.exe" ? ["C:\\Tools\\agy.exe"] : n === "agy.cmd" ? ["C:\\npm\\agy.cmd"] : []),
      runVersion: () => "1.6.0",
    });
    expect(rExe).toEqual({ cmd: ["C:\\Tools\\agy.exe"], version: "1.6.0" });

    // 2. where("agy") 返回无后缀 npm bash shim + agy.cmd 时，跳过 shim 选 agy.cmd 并包装 cmd.exe
    const rShim = resolveAgy({
      agyCmd: [],
      platform: "win32",
      where: (n) => (n === "agy" ? ["C:\\Users\\u\\AppData\\Roaming\\npm\\agy", "C:\\Users\\u\\AppData\\Roaming\\npm\\agy.cmd"] : []),
      runVersion: () => undefined,
    });
    expect(rShim).toEqual({ cmd: ["cmd.exe", "/d", "/s", "/c", "C:\\Users\\u\\AppData\\Roaming\\npm\\agy.cmd"] });

    // 3. PATH 为空时扫描 %LOCALAPPDATA% / %APPDATA% 常见路径
    const appDataCmd = "C:\\Users\\demo\\AppData\\Roaming\\npm\\agy.cmd";
    const rScan = resolveAgy({
      agyCmd: [],
      platform: "win32",
      where: () => [],
      userProfile: "C:\\Users\\demo",
      localAppData: "C:\\Users\\demo\\AppData\\Local",
      appData: "C:\\Users\\demo\\AppData\\Roaming",
      exists: (p) => p === appDataCmd,
      runVersion: () => undefined,
    });
    expect(rScan).toEqual({ cmd: ["cmd.exe", "/d", "/s", "/c", appDataCmd] });

    // 4. defaultCheckAgy 正确解包 cmd.exe /d /s /c 校验 r.cmd[4]
    const cfg = { ...DEFAULT_CONFIG, agyPath: appDataCmd };
    expect(defaultCheckAgy(cfg, { platform: "win32", existsFn: (p) => p === appDataCmd })).toBeNull();
    expect(defaultCheckAgy(cfg, { platform: "win32", existsFn: () => false })).toContain("agy_not_found");
  });

  test("deleteEnvCaseInsensitive & NESTED_ENV strip mixed-case agy/claude markers; trustOptionArrowKey reverses for agy", () => {
    expect(NESTED_ENV).toContain("ANTIGRAVITY_CONVERSATION_ID");
    expect(NESTED_ENV).toContain("AGY_SESSION_ID");

    const cleaned = buildClaudeEnv({
      ClaudeCode: "1",
      antigravity_conversation_id: "conv-1",
      Agy_Session_Id: "sess-1",
      USER_CUSTOM: "keep",
    }, { EXTRA: "yes" });
    expect(cleaned).toEqual({ USER_CUSTOM: "keep", EXTRA: "yes" });

    expect(trustOptionArrowKey(true, "claude")).toBe("down");
    expect(trustOptionArrowKey(false, "claude")).toBe("up");
    expect(trustOptionArrowKey(true, "agy")).toBe("up");
    expect(trustOptionArrowKey(false, "agy")).toBe("down");
  });
});

describe("agy-adapter & jsonl-reader & block-engine", () => {
  test("extractAgyUserText strips USER_REQUEST tags", () => {
    const raw = "<USER_REQUEST>\n帮我检查一下日志\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>";
    expect(extractAgyUserText(raw)).toBe("帮我检查一下日志");
    expect(extractAgyUserText("plain prompt")).toBe("plain prompt");
  });

  test("agyHookStdoutResponse returns valid decisions", () => {
    expect(JSON.parse(agyHookStdoutResponse("PreToolUse", "{}"))).toEqual({ decision: "allow" });
    expect(JSON.parse(agyHookStdoutResponse("PreToolUse", "not-json"))).toEqual({ decision: "allow" });
    expect(JSON.parse(agyHookStdoutResponse("PreToolUse", '{"decision":"deny","reason":"no"}'))).toEqual({ decision: "deny", reason: "no" });
    expect(JSON.parse(agyHookStdoutResponse("Stop", "{}"))).toEqual({ decision: "stop" });
    expect(JSON.parse(agyHookStdoutResponse("Stop", "not-json"))).toEqual({ decision: "stop" });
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

  test("unwrapAgyArgs, multi_replace_file_content diff, AbsolutePath artifacts, and jsonl-reader agy aliases", () => {
    // 1. 双重 JSON 编码与包装键解包
    const doubleEncoded = JSON.stringify(JSON.stringify({ CommandLine: "echo double" }));
    expect(unwrapAgyArgs(doubleEncoded)).toEqual({ CommandLine: "echo double" });
    expect(unwrapAgyArgs({ args: JSON.stringify({ Command: "git status" }) })).toEqual({ Command: "git status" });
    expect(unwrapAgyArgs({ input: JSON.stringify({ cmd: "bun test" }) })).toEqual({ cmd: "bun test" });

    const cmdFmt = formatTool("run_command", doubleEncoded);
    expect(cmdFmt.category).toBe("shell");
    expect(cmdFmt.title).toBe("echo double");

    const askFmt = formatTool("ask_question", JSON.stringify({ question: "部署到哪个环境？", options: ["staging", "prod"] }));
    expect(askFmt.title).toBe("提问：部署到哪个环境？");

    const multiDiff = formatTool("multi_replace_file_content", {
      TargetFile: "/proj/a.ts",
      ReplacementChunks: [
        { TargetContent: "foo", ReplacementContent: "bar" },
        { Target: "baz", Replacement: "qux" },
      ],
    }, "/proj");
    expect(multiDiff.category).toBe("file");
    expect(multiDiff.title).toBe("a.ts");
    expect(multiDiff.diff).toEqual([
      { path: "a.ts", before: "foo", after: "bar" },
      { path: "a.ts", before: "baz", after: "qux" },
    ]);

    // 2. ArtifactTracker 支持双重编码参数与 AbsolutePath
    const dir = mkdtempSync(join(tmpdir(), "cd-agy-art-"));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(home, { recursive: true });
      mkdirSync(work, { recursive: true });
      const createdFile = join(work, "generated.md");
      writeFileSync(createdFile, "# hi\n", "utf8");

      const tracker = new ArtifactTracker({ home, cwd: work, sessionId: "s1", sessionTitle: "demo" });
      tracker.observeToolResult("write_to_file", JSON.stringify({ AbsolutePath: createdFile, CodeContent: "# hi\n" }), "OK");
      expect(tracker.all().some((a) => a.path === createdFile && a.action === "created")).toBe(true);

      // 3. JsonlReader 同批次无 step_index 两条 PLANNER_RESPONSE 不覆盖 messageId，且兼容别名与无 source USER_INPUT
      const tp = join(dir, "transcript.jsonl");
      writeFileSync(tp, [
        JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>\n无 source 用户提问\n</USER_REQUEST>" }),
        JSON.stringify({ type: "CONVERSATION_TITLE", title: "自动标题测试" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          thought: "思考片段1",
          response: "回复片段1",
          modelName: "gemini-4-neon",
          usage: { inputTokens: 120, cacheReadTokens: 30 },
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          response: "回复片段2",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          stepIdx: 9,
          content: "带 stepIdx 的回复",
        }),
      ].join("\n") + "\n", "utf8");

      const reader = new JsonlReader(tp);
      const res = reader.readNew();
      expect(reader.sessionSummary).toBe("自动标题测试");
      expect(reader.lastModel).toBe("gemini-4-neon");
      expect(reader.lastContextTokens).toBe(150);
      expect(res.thinking).toHaveLength(1);
      expect(res.thinking[0]!.text).toBe("思考片段1");
      expect(res.assistantTexts).toHaveLength(3);
      // 两条无 step_index 的记录必须具有互不相同的 messageId
      expect(res.assistantTexts[0]!.messageId).not.toBe(res.assistantTexts[1]!.messageId);
      expect(res.assistantTexts[0]!.text).toBe("回复片段1");
      expect(res.assistantTexts[1]!.text).toBe("回复片段2");
      expect(res.assistantTexts[2]!.messageId).toBe("agy-step-9");
      expect(res.assistantTexts[2]!.text).toBe("带 stepIdx 的回复");

      const hist = new JsonlReader(tp).readHistory(10);
      expect(hist[0]).toEqual({ kind: "user", text: "无 source 用户提问" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agy resume 后 /clear 检测、网页本地清屏衔接、transcript_full 归一化与回合内排队提问不吞消息", () => {
    const dir = mkdtempSync(join(tmpdir(), "cd-agy-clear-"));
    try {
      const logsDir = join(dir, "logs");
      mkdirSync(logsDir, { recursive: true });
      const compactTp = join(logsDir, "transcript.jsonl");
      const fullTp = join(logsDir, "transcript_full.jsonl");
      writeFileSync(compactTp, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "截断版", truncated_fields: ["content"] }) + "\n", "utf8");
      // 尚未存在 transcript_full.jsonl 时回退 compact
      expect(resolveAgyTranscriptPath(compactTp)).toBe(compactTp);
      writeFileSync(fullTp, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "完整未截断回复" }) + "\n", "utf8");
      // 存在同目录 transcript_full.jsonl 时自动归一到完整文件
      expect(resolveAgyTranscriptPath(compactTp)).toBe(fullTp);

      // 1. 唤醒冷会话（带 initialRootConvId）后在终端执行 /clear：agy 直到下一条提问才发 SessionStart(newId)
      const adapter1 = new AgyHookAdapter({ continueLast: true, initialRootConvId: "conv-old" });
      const evClear = adapter1.translate("SessionStart", {
        conversationId: "conv-new",
        rootConversationId: "conv-new",
        transcriptPath: compactTp,
      });
      expect(evClear).toHaveLength(1);
      expect(evClear[0]?.event).toBe("SessionStart");
      expect(evClear[0]?.body.source).toBe("clear");
      expect(evClear[0]?.body.transcript_path).toBe(fullTp);

      // 回合中排队发送的新提问（invocationNum > 0 且 lastUserInput 变化）不得被吞掉
      const ev1 = adapter1.translate("PreInvocation", {
        conversationId: "conv-new",
        rootConversationId: "conv-new",
        invocationNum: 0,
        lastUserInput: "<USER_REQUEST>\n第一句\n</USER_REQUEST>",
      });
      expect(ev1).toHaveLength(1);
      // 同一步重复 lastUserInput 去重
      expect(adapter1.translate("PreInvocation", {
        conversationId: "conv-new",
        rootConversationId: "conv-new",
        invocationNum: 1,
        lastUserInput: "<USER_REQUEST>\n第一句\n</USER_REQUEST>",
      })).toHaveLength(0);
      // 排队追问 invocationNum=2 且内容变化 -> 正常生成 UserPromptSubmit
      const evQueued = adapter1.translate("PreInvocation", {
        conversationId: "conv-new",
        rootConversationId: "conv-new",
        invocationNum: 2,
        lastUserInput: "<USER_REQUEST>\n排队追问\n</USER_REQUEST>",
      });
      expect(evQueued).toHaveLength(1);
      expect(evQueued[0]?.body.prompt).toBe("排队追问");

      // 2. 网页端主动发送 /clear 后 noteLocalClear：后续新会话 SessionStart 作为 startup 衔接，不重复 clear
      const adapter2 = new AgyHookAdapter({ continueLast: true, initialRootConvId: "conv-a" });
      adapter2.noteLocalClear();
      const evAfterLocal = adapter2.translate("SessionStart", {
        conversationId: "conv-b",
        rootConversationId: "conv-b",
        transcriptPath: fullTp,
      });
      expect(evAfterLocal[0]?.body.source).toBe("startup");

      // 3. BlockEngine.syncTranscriptContext 在无翻译事件时也能绑定 transcript 并无缝升级到 full
      const engine = new BlockEngine({ cwd: dir });
      engine.syncTranscriptContext({ sessionId: "conv-b", transcriptPath: compactTp, model: "gemini-4-neon" });
      engine.readJsonlNow();
      expect(engine.store.all().find((b) => b.kind === "assistant")?.markdown).toBe("截断版");
      // 升级到 transcript_full.jsonl：原位更新为完整版而不新增重复块
      engine.syncTranscriptContext({ sessionId: "conv-b", transcriptPath: fullTp });
      engine.readJsonlNow();
      const asstBlocks = engine.store.all().filter((b) => b.kind === "assistant");
      expect(asstBlocks).toHaveLength(1);
      expect(asstBlocks[0]?.kind === "assistant" && asstBlocks[0].markdown).toBe("完整未截断回复");
      engine.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
