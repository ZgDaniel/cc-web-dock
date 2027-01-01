import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { CodexNotFoundError, resolveCodex } from "../src/codex-path";
import { DEFAULT_CONFIG, parseConfig } from "../src/config";
import { defaultCheckCodex, windowTitle, CODEX_NOT_FOUND_MESSAGE } from "../src/daemon/launcher";
import {
  CODEX_CUSTOM_API_KEY_ENV,
  CODEX_CUSTOM_PROVIDER_ID,
  inspectCodexAuthMode,
  listProfileSummaries,
  loadStoredProfile,
  normalizeOpenAiBaseUrl,
  prepareCodexProfileLaunch,
  saveStoredProfile,
  stripCodexApiKeyEnv,
} from "../src/profiles-store";
import { ArtifactTracker } from "../src/session/artifacts";
import { BlockEngine } from "../src/session/block-engine";
import {
  buildCodexArgs,
  buildCodexHookConfigArgs,
  buildCodexMcpConfigArgs,
  CODEX_HOOK_EVENTS,
  codexHookStdoutResponse,
} from "../src/session/codex-adapter";
import { parseSessionArgs, trustOptionArrowKey } from "../src/session/host";
import { JsonlReader } from "../src/session/jsonl-reader";
import { checkResumeAvailable, findSessionTranscript } from "../src/session/resume-check";
import { ScreenModel } from "../src/session/screen-model";
import { formatTool } from "../src/session/tool-format";

const temps: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("Codex CLI path resolution & config", () => {
  test("resolveCodex respects env override, config path, PATH, and Windows .cmd wrapping", () => {
    expect(resolveCodex({ codexCmd: ["/custom/codex"], runVersion: () => "0.159.2" })).toEqual({
      cmd: ["/custom/codex"],
      version: "0.159.2",
    });
    expect(resolveCodex({
      configCodexPath: "C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.cmd",
      platform: "win32",
      runVersion: () => undefined,
    }).cmd).toEqual(["cmd.exe", "/d", "/s", "/c", "C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.cmd"]);

    expect(resolveCodex({
      platform: "linux",
      where: (n) => (n === "codex" ? ["/usr/bin/codex"] : []),
      runVersion: () => undefined,
    }).cmd).toEqual(["/usr/bin/codex"]);

    expect(() => resolveCodex({
      platform: "linux",
      where: () => [],
      exists: () => false,
      userProfile: "/nonexistent-home",
      runVersion: () => undefined,
    })).toThrow(CodexNotFoundError);
  });

  test("config accepts defaultEngine=codex and strips duplicate bypass flag in codexArgs", () => {
    const cfg = parseConfig({
      defaultEngine: "codex",
      codexPath: "/usr/bin/codex",
      codexArgs: ["--dangerously-bypass-approvals-and-sandbox", "--search"],
    });
    expect(cfg.defaultEngine).toBe("codex");
    expect(cfg.codexPath).toBe("/usr/bin/codex");
    expect(cfg.codexArgs).toEqual(["--search"]);
  });

  test("launcher helpers format Codex window title and detect missing codex", () => {
    expect(windowTitle("/home/dan/plan/app", "", "codex")).toBe("Codex · app");
    const err = defaultCheckCodex(
      { ...DEFAULT_CONFIG, codexPath: "/definitely/missing/codex" },
      { platform: "linux", existsFn: () => false },
    );
    expect(err).toBe(CODEX_NOT_FOUND_MESSAGE);
  });

  test("parseSessionArgs and trustOptionArrowKey support codex", () => {
    const parsed = parseSessionArgs({ "host-id": "h1", cwd: "/tmp", engine: "codex", profile: "my-openai" });
    expect(parsed?.engine).toBe("codex");
    expect(parsed?.profile).toBe("my-openai");
    expect(trustOptionArrowKey(true, "codex")).toBe("up");
    expect(trustOptionArrowKey(false, "codex")).toBe("down");
  });
});

describe("Codex profiles, custom API isolation, and OAuth helpers", () => {
  test("normalizeOpenAiBaseUrl appends /v1 when missing and preserves existing /v1", () => {
    expect(normalizeOpenAiBaseUrl("https://api.example.com")).toBe("https://api.example.com/v1");
    expect(normalizeOpenAiBaseUrl("https://api.example.com/")).toBe("https://api.example.com/v1");
    expect(normalizeOpenAiBaseUrl("https://api.example.com/v1")).toBe("https://api.example.com/v1");
    expect(normalizeOpenAiBaseUrl("https://api.example.com/v1/")).toBe("https://api.example.com/v1");
    expect(normalizeOpenAiBaseUrl("https://proxy.example.com/openai/v1")).toBe("https://proxy.example.com/openai/v1");
  });

  test("saveStoredProfile / loadStoredProfile / listProfileSummaries support engine=codex", () => {
    const home = makeTmp("cd-codex-prof-");
    const saved = saveStoredProfile(home, {
      name: "MyCodex",
      url: "https://relay.custom-api.test",
      key: "sk-codex-secret-123456",
      model: "gpt-5.4",
      engine: "codex",
    });
    expect(saved.ok).toBe(true);
    if (saved.ok) expect(saved.summary.engine).toBe("codex");

    const loaded = loadStoredProfile(home, "MyCodex");
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.profile.engine).toBe("codex");
      const plan = prepareCodexProfileLaunch(loaded.profile, "gpt-5.4-mini");
      expect(plan.envPatch).toEqual({ [CODEX_CUSTOM_API_KEY_ENV]: "sk-codex-secret-123456" });
      expect(plan.envRemove).toEqual(["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"]);
      expect(plan.configOverrides).toContain(`model_provider="${CODEX_CUSTOM_PROVIDER_ID}"`);
      expect(plan.configOverrides).toContain('model="gpt-5.4"');
      expect(plan.configOverrides).toContain('review_model="gpt-5.4-mini"');
      const providerLine = plan.configOverrides.find((c) => c.startsWith(`model_providers.${CODEX_CUSTOM_PROVIDER_ID}=`));
      expect(providerLine).toContain('base_url="https://relay.custom-api.test/v1"');
      expect(providerLine).toContain('wire_api="responses"');
      expect(providerLine).toContain('requires_openai_auth=false');
      expect(providerLine).toContain(`env_key="${CODEX_CUSTOM_API_KEY_ENV}"`);
    }

    const list = listProfileSummaries(home);
    expect(list.length).toBe(1);
    expect(list[0]?.engine).toBe("codex");
  });

  test("stripCodexApiKeyEnv removes OpenAI API key overrides case-insensitively", () => {
    const cleaned = stripCodexApiKeyEnv({
      PATH: "/usr/bin",
      openai_api_key: "sk-bad",
      CODEX_API_KEY: "sk-bad2",
      OPENAI_BASE_URL: "https://bad.example/v1",
      CLAUDEDOCK_CODEX_API_KEY: "sk-bad3",
      HOME: "/home/demo",
    });
    expect(cleaned).toEqual({ PATH: "/usr/bin", HOME: "/home/demo" });
  });

  test("inspectCodexAuthMode identifies chatgpt, apikey, and missing modes", () => {
    const dir = makeTmp("cd-codex-auth-");
    expect(inspectCodexAuthMode({ codexHome: dir }).mode).toBe("missing");

    writeFileSync(join(dir, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-x" }));
    expect(inspectCodexAuthMode({ codexHome: dir }).mode).toBe("apikey");

    writeFileSync(join(dir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "tok" } }));
    expect(inspectCodexAuthMode({ codexHome: dir }).mode).toBe("chatgpt");
  });
});

describe("Codex adapter: hooks, MCP, CLI args, and stdout responses", () => {
  test("buildCodexHookConfigArgs generates inline -c entries for all 12 events", () => {
    const args = buildCodexHookConfigArgs({ selfCmd: ["/usr/local/bin/claudedock"], platform: "linux" });
    expect(args.length).toBe(CODEX_HOOK_EVENTS.length * 2);
    const joined = args.join("\n");
    for (const ev of CODEX_HOOK_EVENTS) {
      expect(joined).toContain(`hooks.${ev}=[`);
      expect(joined).toContain(`--engine' 'codex' '--event' '${ev}' '--from-env`);
    }
    expect(joined).toContain('matcher=".*"');
    expect(joined).toContain("timeout=600");
  });

  test("buildCodexMcpConfigArgs mounts claudedock mcp-bridge via -c", () => {
    const args = buildCodexMcpConfigArgs({ selfCmd: ["/usr/local/bin/claudedock"] });
    expect(args[0]).toBe("-c");
    expect(args[1]).toBe('mcp_servers.claudedock={command="/usr/local/bin/claudedock", args=["mcp-bridge", "--from-env"]}');
  });

  test("buildCodexArgs builds fresh, resume, and continue-last invocations correctly", () => {
    const fresh = buildCodexArgs({
      codexCmd: ["codex"],
      continueLast: false,
      configOverrides: ["-c", 'model_provider="openai"'],
      codexArgs: ["--search", "--no-alt-screen"],
    });
    expect(fresh).toEqual([
      "codex",
      "--no-alt-screen",
      "--no-daemon",
      "--dangerously-bypass-approvals-and-sandbox",
      "--dangerously-bypass-hook-trust",
      "-c",
      "check_for_update_on_startup=false",
      "-c",
      "disable_paste_burst=true",
      "-c",
      'model_provider="openai"',
      "--search",
    ]);

    const resumed = buildCodexArgs({
      codexCmd: ["codex"],
      continueLast: false,
      resumeId: "01a22578-b8cf-7ce1-93a1-c8375ce34377",
      configOverrides: [],
      codexArgs: [],
    });
    expect(resumed[1]).toBe("resume");
    expect(resumed[resumed.length - 1]).toBe("01a22578-b8cf-7ce1-93a1-c8375ce34377");

    const cont = buildCodexArgs({
      codexCmd: ["codex"],
      continueLast: true,
      configOverrides: [],
      codexArgs: [],
    });
    expect(cont[1]).toBe("resume");
    expect(cont[cont.length - 1]).toBe("--last");
  });

  test("codexHookStdoutResponse strips unsupported PermissionRequest fields and defaults others to {}", () => {
    const permResp = codexHookStdoutResponse("PermissionRequest", JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedPermissions: [{ type: "setMode", mode: "acceptEdits" }],
          updatedInput: { cmd: "ls" },
          interrupt: true,
          message: "ok",
        },
      },
    }));
    expect(JSON.parse(permResp)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow", message: "ok" },
      },
    });
    expect(codexHookStdoutResponse("PreToolUse", '{"decision":"ask"}')).toBe("{}");
    expect(codexHookStdoutResponse("Stop", "")).toBe("{}");
  });
});

describe("Codex rollout JSONL, resume check, tool formatting, Interrupt, and DSR", () => {
  test("JsonlReader reads Codex rollout thinking, assistant messages, token usage, context window, and history", () => {
    const dir = makeTmp("cd-codex-jsonl-");
    const file = join(dir, "rollout-2026-12-17T10-00-00-01a22578-b8cf-7ce1-93a1-c8375ce34377.jsonl");
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { id: "01a22578-b8cf-7ce1-93a1-c8375ce34377" } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.4", model_context_window: 950000 } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", model_context_window: 950000 } }),
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "检查一下构建脚本" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "agent_reasoning", text: "Checking package.json scripts" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "我先看看 package.json。" } }),
      // 0.159.2 item_completed duplicate text should be deduplicated
      JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "i1", content: [{ type: "text", text: "我先看看 package.json。" }] } } }),
      JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 12989 }, model_context_window: 950000 } } }),
    ];
    writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

    const reader = new JsonlReader(file);
    const res = reader.readNew();
    expect(reader.lastModel).toBe("gpt-5.4");
    expect(reader.lastContextTokens).toBe(12989);
    expect(reader.lastContextWindow).toBe(950000);
    expect(res.thinking.map((t) => t.text)).toEqual(["Checking package.json scripts"]);
    expect(res.assistantTexts.map((a) => a.text)).toEqual(["我先看看 package.json。"]);

    const hist = new JsonlReader(file).readHistory(20);
    expect(hist.map((h) => [h.kind, h.text])).toEqual([
      ["user", "检查一下构建脚本"],
      ["assistant", "我先看看 package.json。"],
    ]);
  });

  test("findSessionTranscript and checkResumeAvailable locate Codex rollouts via sqlite and directory fallback", () => {
    const fakeHome = makeTmp("cd-codex-resume-");
    const codexDir = join(fakeHome, ".codex");
    const dayDir = join(codexDir, "sessions", "2026", "12", "17");
    mkdirSync(dayDir, { recursive: true });
    const rid1 = "01a22578-b8cf-7ce1-93a1-c8375ce34377";
    const rollout1 = join(dayDir, `rollout-2026-12-17T12-00-00-${rid1}.jsonl`);
    writeFileSync(rollout1, '{"type":"session_meta"}\n', "utf8");

    const prevCodexHome = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    try {
      // Directory scan fallback (no sqlite yet)
      expect(findSessionTranscript("codex", rid1, "/tmp", { userHome: fakeHome })).toBe(rollout1);
      expect(checkResumeAvailable("codex", rid1, "/tmp", { userHome: fakeHome })).toEqual({ ok: true, transcriptPath: rollout1 });
      expect(checkResumeAvailable("codex", "missing-session-id-9999", "/tmp", { userHome: fakeHome }).ok).toBe(false);

      // SQLite fast path
      const rid2 = "01a22578-0000-7ce1-93a1-c8375ce30002";
      const rollout2 = join(codexDir, "custom-rollout.jsonl");
      writeFileSync(rollout2, '{"type":"session_meta"}\n', "utf8");
      const db = new Database(join(codexDir, "state_5.sqlite"));
      db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
      db.run("INSERT INTO threads (id, rollout_path) VALUES (?, ?)", [rid2, rollout2]);
      db.close();
      expect(findSessionTranscript("codex", rid2, "/tmp", { userHome: fakeHome })).toBe(rollout2);
    } finally {
      if (prevCodexHome !== undefined) process.env.CODEX_HOME = prevCodexHome;
    }
  });

  test("formatTool parses Codex exec_command, apply_patch diff, request_user_input, and update_plan", () => {
    const sh = formatTool("exec_command", { cmd: "bun test packages/agent", workdir: "/repo" }, "/repo");
    expect(sh.category).toBe("shell");
    expect(sh.title).toBe("bun test packages/agent");

    const patch = formatTool("apply_patch", {
      input: "*** Begin Patch\n*** Update File: /repo/src/a.ts\n@@\n-const a = 1;\n+const a = 2;\n*** End Patch",
    }, "/repo");
    expect(patch.category).toBe("file");
    expect(patch.title).toBe("src/a.ts");
    expect(patch.diff).toEqual([{ path: "src/a.ts", before: "const a = 1;", after: "const a = 2;" }]);

    const ask = formatTool("request_user_input", { questions: [{ question: "选择哪种方案？" }] });
    expect(ask.title).toContain("提问：选择哪种方案？");

    const plan = formatTool("update_plan", { plan: [] });
    expect(plan.category).toBe("task");
  });

  test("BlockEngine handles Codex Interrupt hook by closing running tools and returning to idle", () => {
    const engine = new BlockEngine({ cwd: "/repo" });
    engine.handleEvent("SessionStart", { session_id: "s1", source: "startup" }, 1000);
    engine.handleEvent("UserPromptSubmit", { session_id: "s1", prompt: "run build" }, 1010);
    engine.handleEvent("PreToolUse", { session_id: "s1", tool_use_id: "t1", tool_name: "exec_command", tool_input: { cmd: "sleep 30" } }, 1020);
    expect(engine.state.phase).toBe("tool");
    expect(engine.state.activeTools).toBe(1);

    engine.handleEvent("Interrupt", { session_id: "s1" }, 1500);
    expect(engine.state.phase).toBe("idle");
    expect(engine.state.activeTools).toBe(0);
    const toolBlock = engine.store.all().find((b) => b.kind === "tool");
    expect(toolBlock?.kind === "tool" && toolBlock.status).toBe("error");
  });

  test("ScreenModel forwards DSR cursor query replies via onTerminalReply when not in mouse mode", async () => {
    const replies: string[] = [];
    const screen = new ScreenModel(80, 24, false, (d) => replies.push(d));
    screen.push("\x1b[6n");
    await screen.flush();
    screen.dispose();
    expect(replies.some((r) => /^\x1b\[\d+;\d+R$/.test(r))).toBe(true);
  });

  test("ArtifactTracker captures Codex apply_patch, exec embedded patch, Markdown relative links, and backtick files", () => {
    const home = makeTmp("cd-codex-art-home-");
    const cwd = makeTmp("cd-codex-art-cwd-");
    mkdirSync(join(home, "state"), { recursive: true });
    mkdirSync(join(cwd, "00_论文构想"), { recursive: true });
    const f1 = join(cwd, "00_论文构想", "01_立论与提纲.md");
    const f2 = join(cwd, "00_论文构想", "14_有机统一.md");
    const f3 = join(cwd, "PROJECT.md");
    const f4 = join(cwd, "00_论文构想", "带空格 稿件.md");
    writeFileSync(f1, "# 1");
    writeFileSync(f2, "# 2");
    writeFileSync(f3, "# 3");
    writeFileSync(f4, "# 4");

    const tracker = new ArtifactTracker({ home, cwd, sessionId: "s-codex", sessionTitle: "codex · s" });
    tracker.observeToolResult("apply_patch", {
      input: "*** Begin Patch\n*** Add File: 00_论文构想/01_立论与提纲.md\n+# 1\n*** End Patch",
    }, { ok: true });
    tracker.observeToolResult("exec", "text(await tools.apply_patch(`*** Begin Patch\n*** Update File: 00_论文构想/14_有机统一.md\n@@\n+# 2\n*** End Patch`))", "");
    tracker.observeFinalMessage(
      "已更新 [立论与提纲](00_论文构想/01_立论与提纲.md#L10)、[草稿](00_论文构想/%E5%B8%A6%E7%A9%BA%E6%A0%BC%20%E7%A8%BF%E4%BB%B6.md) 与 `PROJECT.md`，参考 [外链](https://example.com/doc.pdf)。",
    );

    const byName = new Map(tracker.all().map((a) => [a.name, a]));
    expect(byName.get("01_立论与提纲.md")?.action).toBe("created");
    expect(byName.get("14_有机统一.md")?.action).toBe("modified");
    expect(byName.get("PROJECT.md")?.action).toBe("mentioned");
    expect(byName.get("带空格 稿件.md")?.action).toBe("mentioned");
    expect(byName.has("doc.pdf")).toBe(false);

    // 冷会话历史回填同样应提取助手回复中引用的文件
    const rollout = join(home, "rollout-history.jsonl");
    writeFileSync(rollout, [
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "总结一下" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "已保存至 [第14篇](00_论文构想/14_有机统一.md#L5)。" } }),
    ].join("\n") + "\n");
    const histTracker = new ArtifactTracker({ home, cwd, sessionId: "s-hist", sessionTitle: "codex · h" });
    const engine = new BlockEngine({ cwd, artifacts: histTracker });
    engine.seedHistoryFromTranscript(rollout, "sid-1");
    expect(histTracker.all().some((a) => a.name === "14_有机统一.md")).toBe(true);
  });
});
