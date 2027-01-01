/**
 * 多 API 渠道档案管理（兼容 carrox-switch 的三行 .cfg 格式，并支持可选第 4 行 engine = claude | agy | codex）。
 * 所有 .cfg 仅保存在 VPS 本机 ~/.claudedock/profiles/（0700/0600），绝不向前端暴露明文 Key。
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentEngine, ProfileSummary } from "@claudedock/shared";
import { atomicWriteFileSync } from "./atomic-write";
import { deleteEnvCaseInsensitive } from "./env";
import { isKeyMissing, parseCfgLines } from "./profile";

export interface StoredProfile {
  name: string;
  url: string;
  key: string;
  model: string;
  engine?: AgentEngine;
  path: string;
}

export function profilesDir(home: string): string {
  return join(home, "profiles");
}

/** 校验渠道名安全（禁止路径穿越、斜杠与控制字符） */
export function isSafeProfileName(name: string): boolean {
  const t = name.trim();
  if (!t || t.length > 140) return false;
  if (t === "." || t === "..") return false;
  if (/[\\/\0\r\n:*?"<>|]/.test(t)) return false;
  return true;
}

export function profileFilePath(home: string, name: string): string {
  return join(profilesDir(home), `${name.trim()}.cfg`);
}

/** 脱敏展示 Key，绝不暴露明文 */
export function maskApiKey(key: string): string {
  const k = key.trim();
  if (!k) return "未填写";
  if (k.length < 10) return "****";
  return `${k.slice(0, 4)}****${k.slice(-4)}`;
}

/** 清洗 Gemini / 通用基址：去空白、去尾部 /、剥离末尾 /v1beta 或 /v1 后再去尾部 / */
export function normalizeGeminiBaseUrl(rawUrl: string): string {
  const u = rawUrl.trim().replace(/\/+$/, "");
  if (!u) return "";
  return u.replace(/\/(v1beta|v1)$/i, "").replace(/\/+$/, "");
}

/**
 * 识别 agy 内置模型家族及其合法 effort 变体（大小写不敏感）；
 * 命中返回归一化小写 slug（原生直通以保留 /effort 思考强度可调），未命中返回空字符串。
 */
export function resolveAgyBuiltinModel(modelName: string): string {
  const m = modelName.trim().toLowerCase();
  if (!m) return "";
  if (m === "gemini-3.1-pro-preview") return "gemini-3.1-pro";
  if (/^gemini-4-(neon|hydrogen)(-(low|medium|high|xhigh))?$/.test(m)) return m;
  if (/^gemini-4-(carbon|argon)(-(low|medium|high))?$/.test(m)) return m;
  if (/^gemini-3\.[678]-flash(-(low|medium|high))?$/.test(m)) return m;
  if (/^gemini-3\.1-pro(-(low|high))?$/.test(m)) return m;
  return "";
}

function parseEngineTag(raw: string | undefined): AgentEngine | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "claude" || v === "claudecode") return "claude";
  if (v === "agy" || v === "antigravity" || v === "gemini") return "agy";
  if (v === "codex" || v === "openai") return "codex";
  return undefined;
}

function readCfgText(filePath: string): Record<string, string> {
  const text = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  return parseCfgLines(text.split(/\r?\n/));
}

function validateProfileFields(cfg: Record<string, string>): { valid: boolean; error?: string } {
  const url = (cfg.url ?? "").trim();
  const key = (cfg.key ?? "").trim();
  const model = (cfg.model ?? "").trim();
  if (!url) return { valid: false, error: "缺少 url" };
  if (/example\.com/i.test(url)) return { valid: false, error: "url 仍为示例地址" };
  if (isKeyMissing(key)) return { valid: false, error: "缺少有效 key" };
  if (!model) return { valid: false, error: "缺少 model" };
  return { valid: true };
}

/** 读取指定名称的完整渠道配置（仅供本机 Agent 启动会话或拉取模型使用，严禁返回给前端） */
export function loadStoredProfile(home: string, name: string): { ok: true; profile: StoredProfile } | { ok: false; message: string } {
  const trimmed = name.trim();
  if (!isSafeProfileName(trimmed)) return { ok: false, message: "无效的渠道名称" };
  const filePath = profileFilePath(home, trimmed);
  if (!existsSync(filePath)) return { ok: false, message: `渠道「${trimmed}」不存在` };
  try {
    const cfg = readCfgText(filePath);
    const v = validateProfileFields(cfg);
    if (!v.valid) return { ok: false, message: `渠道「${trimmed}」配置不完整：${v.error}` };
    const engine = parseEngineTag(cfg.engine);
    return {
      ok: true,
      profile: {
        name: trimmed,
        url: cfg.url!.trim(),
        key: cfg.key!.trim(),
        model: cfg.model!.trim(),
        ...(engine ? { engine } : {}),
        path: filePath,
      },
    };
  } catch {
    return { ok: false, message: `读取渠道「${trimmed}」失败` };
  }
}

/** 列出所有渠道的脱敏摘要（可安全发送给前端） */
export function listProfileSummaries(home: string): ProfileSummary[] {
  const dir = profilesDir(home);
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".cfg"))
      .map((e) => e.name.slice(0, -4))
      .sort((a, b) => a.localeCompare(b, "zh-CN"));
  } catch {
    return [];
  }
  const out: ProfileSummary[] = [];
  for (const name of names) {
    const filePath = join(dir, `${name}.cfg`);
    try {
      const cfg = readCfgText(filePath);
      const v = validateProfileFields(cfg);
      const engine = parseEngineTag(cfg.engine);
      out.push({
        name,
        url: (cfg.url ?? "").trim(),
        model: (cfg.model ?? "").trim(),
        ...(engine ? { engine } : {}),
        keyHint: maskApiKey(cfg.key ?? ""),
        valid: v.valid,
        ...(v.error ? { error: v.error } : {}),
      });
    } catch {
      out.push({
        name,
        url: "",
        model: "",
        keyHint: "读取失败",
        valid: false,
        error: "无法读取配置文件",
      });
    }
  }
  return out;
}

export interface SaveProfileInput {
  name: string;
  prevName?: string;
  url: string;
  key?: string;
  model: string;
  engine?: AgentEngine | null;
}

function isSameFileOnDisk(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (a === b) return true;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (sa.ino && sb.ino) return sa.ino === sb.ino && sa.dev === sb.dev;
  } catch { /* ignore */ }
  return (platform === "win32" || platform === "darwin") && a.toLowerCase() === b.toLowerCase();
}

/** 新建或更新 .cfg 渠道（编辑时若 key 留空则保留原 Key 不变；重命名时兼容大小写不敏感文件系统并自动清理旧文件） */
export function saveStoredProfile(
  home: string,
  input: SaveProfileInput,
  opts: { platform?: NodeJS.Platform } = {},
): { ok: true; summary: ProfileSummary } | { ok: false; code: string; message: string } {
  const platform = opts.platform ?? process.platform;
  const name = input.name.trim();
  const prevName = input.prevName?.trim();
  if (!isSafeProfileName(name)) {
    return { ok: false, code: "invalid", message: "渠道名称不合法（不能包含斜杠或特殊字符）" };
  }
  if (prevName && !isSafeProfileName(prevName)) {
    return { ok: false, code: "invalid", message: "原渠道名称不合法" };
  }
  const url = input.url.trim();
  const model = input.model.trim();
  if (!url) return { ok: false, code: "invalid", message: "API 地址不能为空" };
  if (!model) return { ok: false, code: "invalid", message: "默认模型不能为空" };

  let key = (input.key ?? "").trim();
  const sourceName = prevName || name;
  const sourcePath = profileFilePath(home, sourceName);
  if (!key && existsSync(sourcePath)) {
    try {
      const oldCfg = readCfgText(sourcePath);
      key = (oldCfg.key ?? "").trim();
    } catch { /* ignore */ }
  }
  if (isKeyMissing(key)) {
    return { ok: false, code: "invalid", message: "请填写有效的 API Key" };
  }

  const targetPath = profileFilePath(home, name);
  const isRename = Boolean(prevName && prevName !== name);
  const isCaseOnlyRename = Boolean(isRename && prevName!.toLowerCase() === name.toLowerCase());
  const sameUnderlying = Boolean(isCaseOnlyRename && existsSync(sourcePath) && existsSync(targetPath) && isSameFileOnDisk(sourcePath, targetPath, platform));
  if (isRename && existsSync(targetPath) && !sameUnderlying) {
    return { ok: false, code: "exists", message: `已存在同名渠道「${name}」` };
  }

  const dir = profilesDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* ignore */ }

  const lines = [
    `url = ${url}`,
    `key = ${key}`,
    `model = ${model}`,
  ];
  if (input.engine === "claude" || input.engine === "agy" || input.engine === "codex") {
    lines.push(`engine = ${input.engine}`);
  }
  const content = `${lines.join("\n")}\n`;

  if (sameUnderlying) {
    // Windows / macOS 大小写不敏感文件系统上的仅改大小写重命名：
    // 先把旧目录项移至临时名，再原子写入新大小写目标名，避免目标保留旧大小写或被后续 unlink 误删
    const stashPath = `${sourcePath}.rename-${process.pid}-${Date.now().toString(36)}.tmp`;
    renameSync(sourcePath, stashPath);
    try {
      atomicWriteFileSync(targetPath, content);
      try { chmodSync(targetPath, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { renameSync(stashPath, sourcePath); } catch { /* ignore */ }
      throw e;
    }
    try { rmSync(stashPath, { force: true }); } catch { /* ignore */ }
  } else {
    atomicWriteFileSync(targetPath, content);
    try { chmodSync(targetPath, 0o600); } catch { /* ignore */ }
    if (isRename && existsSync(sourcePath) && !isSameFileOnDisk(sourcePath, targetPath, platform)) {
      try { unlinkSync(sourcePath); } catch { /* ignore */ }
    }
  }

  return {
    ok: true,
    summary: {
      name,
      url,
      model,
      ...(input.engine === "claude" || input.engine === "agy" || input.engine === "codex" ? { engine: input.engine } : {}),
      keyHint: maskApiKey(key),
      valid: true,
    },
  };
}

export function deleteStoredProfile(home: string, name: string): { ok: true } | { ok: false; code: string; message: string } {
  const trimmed = name.trim();
  if (!isSafeProfileName(trimmed)) return { ok: false, code: "invalid", message: "无效的渠道名称" };
  const filePath = profileFilePath(home, trimmed);
  if (!existsSync(filePath)) return { ok: false, code: "not_found", message: `渠道「${trimmed}」不存在` };
  try {
    unlinkSync(filePath);
    return { ok: true };
  } catch {
    return { ok: false, code: "io_error", message: `删除渠道「${trimmed}」失败` };
  }
}

/**
 * 为单个 Claude Code 会话写出隔离的 settings.json（置于 state/run/<sessionId>/，会话结束自动删除）。
 * 零污染 ~/.claude/settings.json，支持多会话并发使用不同中转渠道与子模型。
 */
export function writeClaudeProfileSettings(runDirPath: string, profile: StoredProfile, subModel?: string): string {
  const sub = subModel?.trim() || profile.model;
  const payload = {
    env: {
      ANTHROPIC_BASE_URL: profile.url,
      ANTHROPIC_AUTH_TOKEN: profile.key,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: profile.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: profile.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: profile.model,
      ANTHROPIC_MODEL: profile.model,
      ANTHROPIC_REASONING_MODEL: profile.model,
      CLAUDE_CODE_SUBAGENT_MODEL: sub,
      CLAUDE_CODE_EFFORT_LEVEL: "max",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "480000",
    },
    model: "opus",
    includeCoAuthoredBy: false,
    skipDangerousModePermissionPrompt: true,
  };
  const file = join(runDirPath, "settings.json");
  mkdirSync(runDirPath, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(file, JSON.stringify(payload, null, 2));
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
  return file;
}

export interface AgyProfileLaunchPlan {
  settingsPath: string;
  modelArg: string;
  envPatch: Record<string, string>;
  envRemove: string[];
}

/**
 * 为单个 Antigravity (agy) 会话准备 Gemini API 隔离启动参数与临时 settings.json：
 * - 命中内置模型家族时原生直通，保留 /effort 思考强度可调；
 * - 未命中时自动通过 customModelsConfig 注册 carrox-main 兜底；
 * - 若指定了非内置子模型，按需注册 carrox-sub 便于 /model 切换；
 * - 零修改 ~/.gemini 全局配置与 OAuth 登录态。
 */
export function prepareAgyProfileLaunch(runDirPath: string, profile: StoredProfile, subModel?: string): AgyProfileLaunchPlan {
  const baseUrl = normalizeGeminiBaseUrl(profile.url);
  const cfgObj: Record<string, unknown> = {
    modelProvider: "gemini",
    altScreenMode: "default",
  };
  const customModels: Record<string, { modelName: string; label: string }> = {};

  const builtinMain = resolveAgyBuiltinModel(profile.model);
  let modelArg: string;
  if (builtinMain) {
    modelArg = builtinMain;
  } else {
    customModels["carrox-main"] = { modelName: profile.model, label: profile.model };
    modelArg = "carrox-main";
  }

  const trimmedSub = subModel?.trim();
  if (trimmedSub && trimmedSub !== profile.model) {
    const builtinSub = resolveAgyBuiltinModel(trimmedSub);
    if (!builtinSub) {
      customModels["carrox-sub"] = { modelName: trimmedSub, label: `carrox-sub (${trimmedSub})` };
    }
  }

  if (Object.keys(customModels).length > 0) {
    cfgObj.customModelsConfig = { customModels };
  }

  const settingsPath = join(runDirPath, "agy-settings.json");
  mkdirSync(runDirPath, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(settingsPath, JSON.stringify(cfgObj, null, 2));
  try { chmodSync(settingsPath, 0o600); } catch { /* ignore */ }

  const envPatch: Record<string, string> = {
    GEMINI_API_KEY: profile.key,
  };
  const envRemove: string[] = ["GOOGLE_API_KEY"];
  if (baseUrl) {
    envPatch.GOOGLE_GEMINI_BASE_URL = baseUrl;
  } else {
    envRemove.push("GOOGLE_GEMINI_BASE_URL");
  }

  return { settingsPath, modelArg, envPatch, envRemove };
}

/**
 * 为未选 API 渠道的 agy（Google OAuth 默认登录态）写出隔离 agy-settings.json，
 * 仅写入纯净的 altScreenMode: "default" 作为会话级叠加覆盖（不读取 ~/.gemini/settings.json，
 * 避免混入 Gemini CLI 的未知字段如 security 导致 agy 严格校验报错秒退）。
 */
export function writeAgyDefaultSettings(runDirPath: string): string {
  const cfgObj = {
    altScreenMode: "default",
  };
  const settingsPath = join(runDirPath, "agy-settings.json");
  mkdirSync(runDirPath, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(settingsPath, JSON.stringify(cfgObj, null, 2));
  try { chmodSync(settingsPath, 0o600); } catch { /* ignore */ }
  return settingsPath;
}

/** 清理 agy OAuth 官方登录模式下的 Gemini API 覆盖环境变量（大小写不敏感），确保复用本机 OAuth 登录态 */
export function stripAgyApiKeyEnv(env: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = { ...env };
  deleteEnvCaseInsensitive(next, ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL"]);
  return next;
}

/** 清洗 OpenAI Responses API 基址：去空白、去尾部 /，未带 /v1 或 /v1beta 时自动补 /v1 */
export function normalizeOpenAiBaseUrl(rawUrl: string): string {
  const u = rawUrl.trim().replace(/\/+$/, "");
  if (!u) return "";
  if (/\/(v1|v1beta)$/i.test(u)) return u;
  return `${u}/v1`;
}

export interface CodexProfileLaunchPlan {
  configOverrides: string[];
  envPatch: Record<string, string>;
  envRemove: string[];
}

export const CODEX_CUSTOM_PROVIDER_ID = "claudedock_custom";
export const CODEX_CUSTOM_API_KEY_ENV = "CLAUDEDOCK_CODEX_API_KEY";

/**
 * 为单个 Codex CLI 会话准备自定义 API 隔离启动参数（纯 -c 覆盖 + 独立 env_key）：
 * - 使用独立 model_provider = "claudedock_custom"、wire_api = "responses"、requires_openai_auth = false；
 * - 零修改 ~/.codex/config.toml 与 ~/.codex/auth.json，支持多会话并发混跑不同 API 渠道与官方 OAuth；
 * - 若指定了 subModel，映射为 review_model 供代码审查子任务使用。
 */
export function prepareCodexProfileLaunch(profile: StoredProfile, subModel?: string): CodexProfileLaunchPlan {
  const baseUrl = normalizeOpenAiBaseUrl(profile.url);
  const providerInline = `{name=${JSON.stringify(CODEX_CUSTOM_PROVIDER_ID)}, base_url=${JSON.stringify(baseUrl)}, wire_api="responses", env_key=${JSON.stringify(CODEX_CUSTOM_API_KEY_ENV)}, requires_openai_auth=false}`;
  const configOverrides: string[] = [
    `model_provider=${JSON.stringify(CODEX_CUSTOM_PROVIDER_ID)}`,
    `model=${JSON.stringify(profile.model)}`,
    `model_providers.${CODEX_CUSTOM_PROVIDER_ID}=${providerInline}`,
  ];
  const trimmedSub = subModel?.trim();
  if (trimmedSub) {
    configOverrides.push(`review_model=${JSON.stringify(trimmedSub)}`);
  }
  return {
    configOverrides,
    envPatch: {
      [CODEX_CUSTOM_API_KEY_ENV]: profile.key,
    },
    envRemove: ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"],
  };
}

/** 清理 Codex ChatGPT OAuth 官方登录模式下的 API Key 覆盖环境变量，确保复用本机 OAuth 登录态 */
export function stripCodexApiKeyEnv(env: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = { ...env };
  deleteEnvCaseInsensitive(next, ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", CODEX_CUSTOM_API_KEY_ENV]);
  return next;
}

/** 只读检查本机 ~/.codex/auth.json 的登录模式（绝不输出任何密钥/Token 内容） */
export function inspectCodexAuthMode(opts: { codexHome?: string; userHome?: string } = {}): {
  mode: "chatgpt" | "apikey" | "missing" | "unknown";
  path: string;
} {
  const codexHome = opts.codexHome?.trim()
    || process.env.CODEX_HOME?.trim()
    || join(opts.userHome ?? homedir(), ".codex");
  const authPath = join(codexHome, "auth.json");
  if (!existsSync(authPath)) return { mode: "missing", path: authPath };
  try {
    const raw = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    const authMode = typeof raw.auth_mode === "string" ? raw.auth_mode.trim().toLowerCase() : "";
    if (authMode === "chatgpt" || authMode === "oauth") return { mode: "chatgpt", path: authPath };
    if (authMode === "apikey" || authMode === "api_key") return { mode: "apikey", path: authPath };
    if (raw.tokens && typeof raw.tokens === "object") return { mode: "chatgpt", path: authPath };
    if (typeof raw.OPENAI_API_KEY === "string" && raw.OPENAI_API_KEY.trim()) return { mode: "apikey", path: authPath };
    return { mode: "unknown", path: authPath };
  } catch {
    return { mode: "unknown", path: authPath };
  }
}

/**
 * 动态拉取指定渠道的可用模型列表（3 秒总超时预算），
 * 同时兼容 OpenAI 风格（/v1/models、/models，Bearer）与 Gemini 原生风格（/v1beta/models，x-goog-api-key）。
 */
export async function fetchProfileModels(
  home: string,
  name: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: true; models: string[] } | { ok: false; models: string[]; error: string }> {
  const loaded = loadStoredProfile(home, name);
  if (!loaded.ok) return { ok: false, models: [], error: loaded.message };
  const { url: rawUrl, key } = loaded.profile;
  const baseUrl = normalizeGeminiBaseUrl(rawUrl);
  if (!baseUrl) return { ok: false, models: [], error: "渠道地址为空" };

  const preferGemini = /\/v1beta\/?$/i.test(rawUrl) || /generativelanguage\.googleapis\.com/i.test(baseUrl);
  const endpoints: Array<{ url: string; kind: "gemini" | "openai" }> = preferGemini
    ? [
        { url: `${baseUrl}/v1beta/models`, kind: "gemini" },
        { url: `${baseUrl}/v1/models`, kind: "openai" },
        { url: `${baseUrl}/models`, kind: "openai" },
      ]
    : [
        { url: `${baseUrl}/v1/models`, kind: "openai" },
        { url: `${baseUrl}/models`, kind: "openai" },
        { url: `${baseUrl}/v1beta/models`, kind: "gemini" },
      ];

  const fetchFn = opts.fetchImpl ?? fetch;
  const deadline = Date.now() + (opts.timeoutMs ?? 3000);
  let lastErr = "无法拉取模型列表";

  for (const ep of endpoints) {
    const remain = deadline - Date.now();
    if (remain <= 150) break;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Math.min(remain, 2200));
    try {
      const headers: Record<string, string> = ep.kind === "gemini"
        ? { "x-goog-api-key": key, Accept: "application/json" }
        : { Authorization: `Bearer ${key}`, Accept: "application/json" };
      const resp = await fetchFn(ep.url, { headers, signal: ctl.signal });
      if (!resp.ok) {
        lastErr = `HTTP ${resp.status}`;
        continue;
      }
      const json = await resp.json() as Record<string, unknown>;
      const names = new Set<string>();
      if (Array.isArray(json.data)) {
        for (const item of json.data) {
          if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
            const id = (item as { id: string }).id.trim();
            if (id) names.add(id);
          }
        }
      }
      if (Array.isArray(json.models)) {
        for (const item of json.models) {
          if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
            const rawName = (item as { name: string }).name.trim().replace(/^models\//, "");
            if (rawName) names.add(rawName);
          }
        }
      }
      if (names.size > 0) {
        return { ok: true, models: [...names].sort((a, b) => a.localeCompare(b)) };
      }
      lastErr = "接口返回空模型列表";
    } catch (e) {
      lastErr = (e as Error)?.name === "AbortError" ? "请求超时" : "网络请求失败";
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, models: [], error: lastErr };
}
