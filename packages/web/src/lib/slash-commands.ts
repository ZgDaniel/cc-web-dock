import type { AgentEngine } from "@claudedock/shared";
import type { SlashMacro } from "./slash-macros";

export interface SlashCommandItem {
  cmd: string;
  desc: string;
  engines?: AgentEngine[];
  /** 需要交互式菜单展示时可提示在终端查看 */
  interactive?: boolean;
  /** 是否为前端展开的快捷指令宏 */
  isMacro?: boolean;
}

export const SLASH_COMMANDS: SlashCommandItem[] = [
  { cmd: "/compact", desc: "压缩当前上下文，释放对话窗口空间" },
  { cmd: "/clear", desc: "清空当前对话上下文，重新开始" },
  { cmd: "/new", desc: "开启新对话上下文（Codex）", engines: ["codex"] },
  { cmd: "/model", desc: "切换或查看当前模型", interactive: true },
  { cmd: "/plan", desc: "进入规划模式，先出方案再执行" },
  { cmd: "/review", desc: "对当前改动发起代码审查（Codex）", engines: ["codex"] },
  { cmd: "/diff", desc: "查看当前 Git 变更差异（Codex）", engines: ["codex"] },
  { cmd: "/permissions", desc: "查看或调整权限与沙箱策略（Codex）", engines: ["codex"], interactive: true },
  { cmd: "/help", desc: "查看当前引擎可用命令与说明" },
  { cmd: "/goal", desc: "开启持续推进模式，直到目标完成", engines: ["agy"] },
  { cmd: "/boost", desc: "深度思考、规划与严格验证模式", engines: ["agy"] },
  { cmd: "/grill-me", desc: "通过提问对齐方案与设计细节", engines: ["agy"] },
  { cmd: "/cost", desc: "查看当前会话的 Token 与费用统计", engines: ["claude"] },
  { cmd: "/status", desc: "查看当前会话状态与配置信息" },
  { cmd: "/mcp", desc: "查看已挂载的 MCP 工具服务", interactive: true },
  { cmd: "/init", desc: "为当前工作区生成项目指南" },
];

export function filterSlashCommands(
  input: string,
  engine?: AgentEngine,
  macros: SlashMacro[] = [],
): SlashCommandItem[] {
  if (!input.startsWith("/")) return [];
  // 一旦包含空格或换行，说明用户已开始写参数，收起补全菜单
  if (/[\s\n]/.test(input)) return [];
  const q = input.toLowerCase();

  const seen = new Set<string>();
  const results: SlashCommandItem[] = [];

  for (const m of macros) {
    if (!m.enabled) continue;
    const key = m.cmd.toLowerCase();
    if (seen.has(key) || !key.startsWith(q)) continue;
    seen.add(key);
    results.push({ cmd: m.cmd, desc: m.desc, isMacro: true });
  }

  for (const item of SLASH_COMMANDS) {
    const key = item.cmd.toLowerCase();
    if (seen.has(key)) continue;
    if (engine && item.engines && !item.engines.includes(engine)) continue;
    if (!key.startsWith(q)) continue;
    seen.add(key);
    results.push(item);
  }

  return results;
}
