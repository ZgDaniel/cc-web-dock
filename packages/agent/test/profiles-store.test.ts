import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deleteStoredProfile,
  fetchProfileModels,
  listProfileSummaries,
  loadStoredProfile,
  maskApiKey,
  normalizeGeminiBaseUrl,
  prepareAgyProfileLaunch,
  resolveAgyBuiltinModel,
  saveStoredProfile,
  stripAgyApiKeyEnv,
  writeClaudeProfileSettings,
} from "../src/profiles-store";

const dirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) {
    try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("profiles-store", () => {
  test("saves, masks, updates keeping key, renames, and deletes .cfg profiles safely", () => {
    const home = makeTmp("cd-prof-");

    const r1 = saveStoredProfile(home, {
      name: "Relay-Opus",
      url: "https://relay.test",
      key: "sk-secret-1234567890",
      model: "claude-opus-4-6",
      engine: "claude",
    });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.summary.keyHint).toBe("sk-s****7890");
      expect(r1.summary.engine).toBe("claude");
    }

    // 脱敏列表不含明文 Key
    const list = listProfileSummaries(home);
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain("sk-secret-1234567890");

    // 编辑时不填 Key -> 保留原 Key，并改名 + 改为通用（engine = null）
    const r2 = saveStoredProfile(home, {
      name: "Relay-Universal",
      prevName: "Relay-Opus",
      url: "https://relay2.test",
      model: "claude-sonnet-4-6",
      engine: null,
    });
    expect(r2.ok).toBe(true);
    const loaded = loadStoredProfile(home, "Relay-Universal");
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.profile.key).toBe("sk-secret-1234567890");
      expect(loaded.profile.engine).toBeUndefined();
    }
    expect(loadStoredProfile(home, "Relay-Opus").ok).toBe(false);

    // 路径穿越拒绝
    expect(saveStoredProfile(home, { name: "../evil", url: "https://a.test", key: "sk-1234567890", model: "m" }).ok).toBe(false);

    // 删除
    expect(deleteStoredProfile(home, "Relay-Universal").ok).toBe(true);
    expect(listProfileSummaries(home)).toHaveLength(0);
    expect(maskApiKey("short")).toBe("****");
  });

  test("normalizeGeminiBaseUrl & resolveAgyBuiltinModel preserve /effort for builtin models and fallback customModels", () => {
    expect(normalizeGeminiBaseUrl("https://api.relay.test/v1beta/")).toBe("https://api.relay.test");
    expect(normalizeGeminiBaseUrl("https://api.relay.test/v1")).toBe("https://api.relay.test");

    expect(resolveAgyBuiltinModel("gemini-4-neon-high")).toBe("gemini-4-neon-high");
    expect(resolveAgyBuiltinModel("gemini-3.1-pro-preview")).toBe("gemini-3.1-pro");
    expect(resolveAgyBuiltinModel("custom-vendor-model")).toBe("");

    const runDir = makeTmp("cd-run-");
    // 1. 内置模型直通 + 非内置子模型按需注册 carrox-sub
    const builtinPlan = prepareAgyProfileLaunch(
      runDir,
      { name: "g", url: "https://g.test/v1beta", key: "sk-test-12345678", model: "gemini-4-neon-high", path: "/x" },
      "my-fast-sub",
    );
    expect(builtinPlan.modelArg).toBe("gemini-4-neon-high");
    expect(builtinPlan.envPatch.GOOGLE_GEMINI_BASE_URL).toBe("https://g.test");
    expect(builtinPlan.envPatch.GEMINI_API_KEY).toBe("sk-test-12345678");
    const cfg1 = JSON.parse(readFileSync(builtinPlan.settingsPath, "utf8"));
    expect(cfg1.modelProvider).toBe("gemini");
    expect(cfg1.customModelsConfig.customModels["carrox-main"]).toBeUndefined();
    expect(cfg1.customModelsConfig.customModels["carrox-sub"].modelName).toBe("my-fast-sub");

    // 2. 非内置主模型回退 carrox-main
    const customPlan = prepareAgyProfileLaunch(
      runDir,
      { name: "c", url: "https://g.test/v1", key: "sk-test-12345678", model: "my-custom-gemini", path: "/x" },
    );
    expect(customPlan.modelArg).toBe("carrox-main");
    const cfg2 = JSON.parse(readFileSync(customPlan.settingsPath, "utf8"));
    expect(cfg2.customModelsConfig.customModels["carrox-main"].modelName).toBe("my-custom-gemini");

    // OAuth 模式清理环境变量
    const cleaned = stripAgyApiKeyEnv({ GEMINI_API_KEY: "x", GOOGLE_API_KEY: "y", GOOGLE_GEMINI_BASE_URL: "z", PATH: "/bin" });
    expect(cleaned).toEqual({ PATH: "/bin" });
  });

  test("writeClaudeProfileSettings writes isolated settings.json with subagent model", () => {
    const runDir = makeTmp("cd-cc-run-");
    const p = writeClaudeProfileSettings(
      runDir,
      { name: "cc", url: "https://cc.test", key: "sk-cc-1234567890", model: "opus-5.5", path: "/x" },
      "haiku-fast",
    );
    const json = JSON.parse(readFileSync(p, "utf8"));
    expect(json.env.ANTHROPIC_BASE_URL).toBe("https://cc.test");
    expect(json.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-cc-1234567890");
    expect(json.env.ANTHROPIC_MODEL).toBe("opus-5.5");
    expect(json.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("haiku-fast");
  });

  test("fetchProfileModels supports both OpenAI and Gemini model list endpoints", async () => {
    const home = makeTmp("cd-models-");
    saveStoredProfile(home, { name: "g-relay", url: "https://g.test/v1beta", key: "sk-1234567890", model: "gemini-4-neon" });
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL) => {
      const u = String(input);
      calls.push(u);
      return new Response(JSON.stringify({
        models: [{ name: "models/gemini-4-neon" }, { name: "models/gemini-3.8-flash" }],
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const r = await fetchProfileModels(home, "g-relay", { fetchImpl: fakeFetch });
    expect(r.ok).toBe(true);
    expect(calls[0]).toBe("https://g.test/v1beta/models");
    expect(r.models).toEqual(["gemini-3.8-flash", "gemini-4-neon"]);
  });
});
