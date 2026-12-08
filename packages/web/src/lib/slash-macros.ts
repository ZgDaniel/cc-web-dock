import { useSyncExternalStore } from "react";

export interface SlashMacro {
  id: string;
  /** 以 / 开头，例如 /cf、/github、/ssh */
  cmd: string;
  desc: string;
  /** 未传参数时自动填入的默认指令 */
  defaultArgs?: string;
  /** 展开模板，支持 {{args}} 与 {{configPath}} 占位符 */
  template: string;
  enabled: boolean;
  builtin?: boolean;
}

export interface SlashMacroConfig {
  /** 用户自定义的凭据文件路径；留空表示跟随主机默认路径 */
  configPath: string;
  /** 主机通过 devconfig.result 返回的真实默认路径（仅用于默认回显与宏展开兜底） */
  hostDefaultPath?: string;
  macros: SlashMacro[];
}

const MACRO_STORAGE_KEY = "ccd.macros";
export const DEFAULT_DEV_CONFIG_PATH = ((import.meta as { env?: Record<string, string | undefined> }).env?.VITE_DEV_CONFIG_PATH ?? "").trim();
export const FALLBACK_DEV_CONFIG_PATH = "~/.config/cc-web-dock/dev.json";

/**
 * 解析当前生效的凭据文件路径（用于宏展开 `{{configPath}}`）：
 * 优先级：用户自定义 configPath > 主机返回的真实默认路径 > 编译期 VITE_DEV_CONFIG_PATH > 跨平台兜底路径。
 * 保证返回值永不为空字符串，且在不同操作系统主机间切换时优先使用当前在线主机返回的真实路径。
 */
export function resolveEffectiveConfigPath(
  cfg?: Pick<SlashMacroConfig, "configPath" | "hostDefaultPath"> | null,
): string {
  const custom = cfg?.configPath?.trim();
  if (custom) return custom;
  const host = cfg?.hostDefaultPath?.trim();
  if (host) return host;
  if (DEFAULT_DEV_CONFIG_PATH) return DEFAULT_DEV_CONFIG_PATH;
  return FALLBACK_DEV_CONFIG_PATH;
}

export const DEFAULT_BUILTIN_MACROS: SlashMacro[] = [
  {
    id: "builtin-cf",
    cmd: "/cf",
    desc: "Cloudflare DNS / 域名 / 缓存操作",
    defaultArgs: "列出所有已配置的 Cloudflare 域名及概况",
    enabled: true,
    builtin: true,
    template: [
      "请按以下步骤执行 Cloudflare 相关操作：",
      "1. 使用文件读取工具查看 {{configPath}} 中的 cloudflare 配置（token / apiToken 与 zones）",
      "2. 通过 Cloudflare API v4（https://api.cloudflare.com/client/v4，Header Authorization: Bearer <token>）完成操作",
      "3. 根据用户需求匹配对应域名，必要时先通过 GET /zones 查询 zone_id",
      "4. 严格禁止在回复或日志中打印、回显任何完整 API Token 或敏感密钥",
      "5. 操作完成后简要汇报结果",
      "",
      "用户指令：{{args}}",
    ].join("\n"),
  },
  {
    id: "builtin-github",
    cmd: "/github",
    desc: "GitHub 仓库 / 推送 / PR / Release 操作",
    defaultArgs: "列出所有已配置的 GitHub 仓库",
    enabled: true,
    builtin: true,
    template: [
      "请按以下步骤执行 GitHub 相关操作：",
      "1. 使用文件读取工具查看 {{configPath}} 中的 github 配置（token 与仓库列表）",
      "2. 根据用户指令匹配对应仓库（按 name 或 notes 字段），使用读取到的 token 进行 git 或 API 认证",
      "3. 严格禁止在回复中打印、回显任何完整 Token 或凭据内容",
      "4. 操作完成后简要汇报结果",
      "",
      "用户指令：{{args}}",
    ].join("\n"),
  },
  {
    id: "builtin-ssh",
    cmd: "/ssh",
    desc: "SSH 远程服务器命令执行",
    defaultArgs: "列出所有已配置的 SSH 主机",
    enabled: true,
    builtin: true,
    template: [
      "请按以下步骤执行 SSH 远程操作：",
      "1. 使用文件读取工具查看 {{configPath}} 中的 ssh 主机配置",
      "2. 根据用户指令匹配对应主机（按 name 或 description），按主机配置中的认证方式（私钥或密码）执行远程命令",
      "3. 严格禁止在回复中打印任何私钥内容或密码明文",
      "4. 操作完成后简要汇报结果",
      "",
      "用户指令：{{args}}",
    ].join("\n"),
  },
];

export function normalizeMacroCmd(raw: string): string {
  const cleaned = raw.trim().replace(/^\/+/, "").replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase();
  return cleaned ? `/${cleaned}` : "";
}

function defaultState(): SlashMacroConfig {
  return {
    configPath: "",
    hostDefaultPath: "",
    macros: DEFAULT_BUILTIN_MACROS.map((m) => ({ ...m })),
  };
}

function loadMacros(): SlashMacroConfig {
  try {
    const raw = localStorage.getItem(MACRO_STORAGE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw) as Partial<SlashMacroConfig>;
    let configPath = typeof parsed.configPath === "string" ? parsed.configPath.trim() : "";
    if (DEFAULT_DEV_CONFIG_PATH && configPath.endsWith("/cc-web/config/dev.json") && !DEFAULT_DEV_CONFIG_PATH.endsWith("/cc-web/config/dev.json")) {
      configPath = DEFAULT_DEV_CONFIG_PATH;
    }
    const hostDefaultPath = typeof parsed.hostDefaultPath === "string" ? parsed.hostDefaultPath.trim() : "";
    const list = Array.isArray(parsed.macros)
      ? parsed.macros.filter((m): m is SlashMacro =>
        !!m && typeof m.id === "string" && typeof m.cmd === "string" && typeof m.template === "string")
      : DEFAULT_BUILTIN_MACROS.map((m) => ({ ...m }));
    return { configPath, hostDefaultPath, macros: list };
  } catch {
    return defaultState();
  }
}

let state: SlashMacroConfig = loadMacros();
const listeners = new Set<() => void>();

function commit(next: SlashMacroConfig): void {
  state = next;
  try { localStorage.setItem(MACRO_STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  for (const fn of listeners) fn();
}

export function getMacroConfigSnapshot(): SlashMacroConfig {
  return state;
}

export function useMacroConfig(): SlashMacroConfig {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    () => state,
    () => state,
  );
}

export function setMacroConfigPath(path: string): void {
  const trimmed = path.trim();
  commit({ ...state, configPath: trimmed });
}

/** 同步主机通过 devconfig.result 返回的真实默认路径（不覆盖用户已手动填写的自定义路径） */
export function syncHostDevConfigPath(hostPath: string): void {
  const trimmed = hostPath.trim();
  if (!trimmed || state.hostDefaultPath === trimmed) return;
  commit({ ...state, hostDefaultPath: trimmed });
}

export function upsertMacro(input: {
  id?: string;
  cmd: string;
  desc: string;
  defaultArgs?: string;
  template: string;
  enabled?: boolean;
}): { ok: true } | { ok: false; error: string } {
  const cmd = normalizeMacroCmd(input.cmd);
  if (!cmd) return { ok: false, error: "命令名只能包含字母、数字、下划线或连字符（例如 /cf）" };
  if (!input.template.trim()) return { ok: false, error: "展开模板不能为空" };

  const duplicate = state.macros.find((m) => m.cmd.toLowerCase() === cmd && m.id !== input.id);
  if (duplicate) return { ok: false, error: `命令 ${cmd} 已存在` };

  if (input.id) {
    commit({
      ...state,
      macros: state.macros.map((m) => (m.id === input.id ? {
        ...m,
        cmd,
        desc: input.desc.trim() || "自定义快捷指令",
        defaultArgs: input.defaultArgs?.trim() || undefined,
        template: input.template.trim(),
        enabled: input.enabled ?? m.enabled,
      } : m)),
    });
    return { ok: true };
  }

  const id = `macro_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  commit({
    ...state,
    macros: [
      ...state.macros,
      {
        id,
        cmd,
        desc: input.desc.trim() || "自定义快捷指令",
        defaultArgs: input.defaultArgs?.trim() || undefined,
        template: input.template.trim(),
        enabled: input.enabled ?? true,
      },
    ],
  });
  return { ok: true };
}

export function toggleMacroEnabled(id: string): void {
  commit({
    ...state,
    macros: state.macros.map((m) => (m.id === id ? { ...m, enabled: !m.enabled } : m)),
  });
}

export function deleteMacro(id: string): void {
  commit({
    ...state,
    macros: state.macros.filter((m) => m.id !== id),
  });
}

export function resetBuiltinMacros(): void {
  const customOnly = state.macros.filter((m) => !m.builtin);
  commit({
    configPath: state.configPath,
    hostDefaultPath: state.hostDefaultPath,
    macros: [...DEFAULT_BUILTIN_MACROS.map((m) => ({ ...m })), ...customOnly],
  });
}

/**
 * 检查用户输入是否命中已启用的斜杠宏；若命中则返回展开后的指令文本。
 * 展开首行固定带 `[快捷指令 /cmd] <参数>` 标记，便于前端气泡折叠为简洁展示，
 * 同时避免以 `/` 开头而被 CLI 误判为未知原生斜杠命令。
 */
export function expandSlashMacro(raw: string): { matched: true; cmd: string; expanded: string } | { matched: false } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return { matched: false };
  const spaceIdx = trimmed.search(/[\s\n]/);
  const head = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx).trim();

  const macro = state.macros.find((m) => m.enabled && m.cmd.toLowerCase() === head);
  if (!macro) return { matched: false };

  const effectiveArgs = rest || macro.defaultArgs || "";
  const effectivePath = resolveEffectiveConfigPath(state);
  const body = macro.template
    .replaceAll("{{configPath}}", effectivePath)
    .replaceAll("{{args}}", effectiveArgs || "（无附加参数）");

  const headerLine = `[快捷指令 ${macro.cmd}]${effectiveArgs ? ` ${effectiveArgs}` : ""}`;
  return {
    matched: true,
    cmd: macro.cmd,
    expanded: `${headerLine}\n\n${body}`,
  };
}

const PASTED_TAG_DETECT_RE = /<\/?pasted_content(?:\s+[^>]*)?>/i;
const PASTED_OPEN_LINE_RE = /^[ \t]*<pasted_content\b[^>]*>[ \t]*(?:\r?\n|$)/gim;
const PASTED_CLOSE_LINE_RE = /^[ \t]*<\/pasted_content(?:\s+[^>]*)?>[ \t]*(?:\r?\n|$)/gim;
const PASTED_INLINE_RE = /<pasted_content\b[^>]*>|<\/pasted_content(?:\s+[^>]*)?>/gi;

/**
 * 剥离 Claude Code 在终端粘贴多行文本时自动包裹的 `<pasted_content ...>` 与 `</pasted_content ...>` 标签
 * （含闭合标签带属性的形态，如 `</pasted_content id="fbba">`），并去除首尾因标签残留的空行。
 */
export function stripPastedContentTags(text: string): string {
  if (!text || !PASTED_TAG_DETECT_RE.test(text)) return text;
  return text
    .replace(PASTED_OPEN_LINE_RE, "")
    .replace(PASTED_CLOSE_LINE_RE, "")
    .replace(PASTED_INLINE_RE, "")
    .replace(/^(?:[ \t]*\r?\n)+/, "")
    .replace(/(?:\r?\n[ \t]*)+$/, "");
}

export interface ParsedMacroDisplay {
  cmd: string;
  summary: string;
  body: string;
  attachments?: string[];
}

const UPLOAD_HEADER_RE = /^\[已上传文件[^\]]*\][ \t]*\r?\n((?:[ \t]*-[ \t]+[^\r\n]+(?:\r?\n|$))+)(?:[ \t]*\r?\n)?([\s\S]*)$/;
const MACRO_SINGLE_LINE_RE = /^\[快捷指令[ \t]+(\/[a-zA-Z0-9_-]+)\][ \t]*([^\r\n]*)\r?\n[ \t]*\r?\n([\s\S]+)$/;
const MACRO_MULTI_LINE_RE = /^\[快捷指令[ \t]+(\/[a-zA-Z0-9_-]+)\][ \t]*([\s\S]*?)\r?\n[ \t]*\r?\n([\s\S]+)$/;
const MACRO_SINGLE_NL_FALLBACK_RE = /^\[快捷指令[ \t]+(\/[a-zA-Z0-9_-]+)\][ \t]*([^\r\n]*)\r?\n([\s\S]+)$/;

/** 解析用户消息气泡中的快捷指令展开内容，用于气泡简洁折叠展示 */
export function parseMacroDisplay(text: string): ParsedMacroDisplay | null {
  const cleaned = stripPastedContentTags(text).replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  if (!cleaned) return null;

  let attachments: string[] | undefined;
  let rest = cleaned;
  const uploadMatch = UPLOAD_HEADER_RE.exec(rest);
  if (uploadMatch) {
    const items = (uploadMatch[1] ?? "")
      .split(/\r?\n/)
      .map((line) => line.replace(/^[ \t]*-[ \t]+/, "").trim())
      .filter(Boolean);
    if (items.length > 0) {
      attachments = items;
      rest = (uploadMatch[2] ?? "").replace(/^(?:[ \t]*\r?\n)+/, "");
    }
  }

  const m = MACRO_SINGLE_LINE_RE.exec(rest)
    ?? MACRO_MULTI_LINE_RE.exec(rest)
    ?? MACRO_SINGLE_NL_FALLBACK_RE.exec(rest);
  if (!m) return null;

  const body = (m[3] ?? "").trim();
  if (!body) return null;

  return {
    cmd: m[1] ?? "",
    summary: (m[2] ?? "").trim(),
    body,
    ...(attachments?.length ? { attachments } : {}),
  };
}
