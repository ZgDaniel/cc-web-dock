import type { Block, Phase, SessionState, SessionSummary } from "@claudedock/shared";
import { shortDirLabel } from "./path-utils";
import { stripPastedContentTags } from "./slash-macros";

export const PHASE_LABEL: Record<Phase, string> = {
  starting: "启动中", idle: "空闲", thinking: "思考中", tool: "执行工具",
  waiting_decision: "等待你确认", waiting_input: "等待输入", compacting: "压缩上下文", ended: "已结束",
};

/** 纯函数：毫秒 -> 紧凑时长（<60s 秒、<60m 分秒、否则时分）。 */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** 紧凑格式化 token 数（如 142K、1M、94.5K），用于上下文窗口水位详情 */
export function formatTokensCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m >= 100 ? Math.round(m) : Math.round(m * 10) / 10}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}K`;
  }
  return String(Math.round(n));
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 纯函数：顶栏紧凑状态文案（详细工具名放到 tooltip，避免超长命令挤掉上下文水位与渠道徽章）。 */
export function stateLine(state: SessionState, now: number): string {
  const waited = formatDuration(now - state.since);
  if (state.phase === "waiting_decision") return `待确认 ${waited}`;
  if (state.phase === "tool") {
    return state.activeTools > 1 ? `执行中 (${state.activeTools}) ${waited}` : `执行中 ${waited}`;
  }
  if (state.phase === "thinking") return `思考中 ${waited}`;
  if (state.phase === "compacting") return `压缩中 ${waited}`;
  if (state.phase === "idle") return "空闲";
  if (state.phase === "ended") return "已结束";
  return `${PHASE_LABEL[state.phase]} ${waited}`;
}

/** 纯函数：新建会话面板的目录提示。工作目录只在电脑上配置（用户 2026-11-23 确认）；一个都没有时提示先去电脑配置。 */
export function newSessionHint(device: { workDirs: string[]; allowAnyDir: boolean } | null): { canOpen: boolean; hint: string | null } {
  if (!device) return { canOpen: false, hint: "电脑离线，暂时无法新建会话" };
  if (device.workDirs.length || device.allowAnyDir) return { canOpen: true, hint: null };
  return { canOpen: false, hint: "还没有可用的工作目录，请先在服务端配置 workDirs。" };
}

/** 纯函数：首页待处理数。本地卡片与服务端汇总描述的是同一批选择，取较大者而不是相加。 */
export function pendingCount(localCards: number, summaryPending: number | undefined): number {
  return Math.max(localCards, summaryPending ?? 0);
}

export const CLOSED_NOTE_MS = 8000;
/** 纯函数：某会话最近（8 秒内）由电脑处理掉的选择，用于在选择区显示"已在电脑上处理"。 */
export function recentPcClosed(
  notes: Record<string, { by: string; at: number; sessionId?: string; title?: string }>,
  sessionId: string, now: number,
): { decisionId: string; text: string }[] {
  return Object.entries(notes)
    .filter(([, n]) => n.sessionId === sessionId && n.by === "pc" && now - n.at < CLOSED_NOTE_MS)
    .sort((a, b) => a[1].at - b[1].at)
    .map(([decisionId, n]) => ({ decisionId, text: n.title ? `已在电脑上处理：${n.title}` : "已在电脑上处理" }));
}

/** 纯函数：时间线中选择记录的状态文案。 */
export function decisionRecordLabel(status: string, by: string | undefined): string {
  if (status === "cancelled" && by === "pc") return "已在电脑上处理";
  const label = ({ pending: "待处理", allowed: "已允许", denied: "已拒绝", answered: "已回答", cancelled: "已撤销", timeout: "已超时" } as Record<string, string>)[status] ?? status;
  const who = by === "phone" ? "（手机）" : by === "pc" ? "（电脑）" : "";
  return `${label}${who}`;
}

export const CATEGORY_ICON: Record<string, string> = {
  shell: "⌘", file: "📄", search: "🔍", web: "🌐", mcp: "🧩", agent: "🤖", task: "☑", other: "•",
};

/** 纯函数：是否处于手机浏览器的"桌面版网站"模式——排版宽度明显大于屏幕宽度（电脑浏览器中排版宽度不会超过屏幕宽度） */
export function isDesktopSiteMode(innerWidth: number, screenWidth: number): boolean {
  return screenWidth > 0 && screenWidth < 760 && innerWidth > screenWidth * 1.5;
}

/** 纯函数：输入框内容从 prev 变为 next 是否只是在末尾多了一个回车（手机输入法按回车）→ 视为发送 */
export function enterSubmitted(prev: string, next: string): boolean {
  return next.length === prev.length + 1 && next.endsWith("\n") && next.slice(0, -1) === prev && prev.trim().length > 0;
}

/** 纯函数：终端画面字号——按列数撑满宽度、按行数不超过高度，最大 16px；不设下限，保证不截断（P18-S3） */
export function terminalFontSize(widthPx: number, heightPx: number, cols: number, rows: number): number {
  return Math.min(16, (widthPx - 4) / (cols * 0.6), (heightPx - 4) / (rows * 1.32));
}

/**
 * 纯函数：终端面板尺寸。目标字号 13px（P18-S9：由 14px 调小，手机竖屏约 48 列，Claude 的窄屏布局少折行）：
 * 字宽≈13*0.62，行高≈13*1.4；cols 40..100，rows 12..50。
 */
export function computeTermSize(widthPx: number, heightPx: number): { cols: number; rows: number } {
  const cellW = 13 * 0.62;
  const cellH = 13 * 1.4;
  const cols = Math.min(100, Math.max(40, Math.floor(widthPx / cellW)));
  const rows = Math.min(50, Math.max(12, Math.floor(heightPx / cellH)));
  return { cols, rows };
}

/**
 * P18-S8：选择卡片的参数紧凑显示。参数是不超过 8 个简单值的对象时，返回"名: 值"行
 * （只有一个参数时只返回值本身）；否则（嵌套对象、被截断等）返回 null，按原 JSON 显示。
 */
export function compactInput(preview: string): string | null {
  let v: unknown;
  try { v = JSON.parse(preview); } catch { return null; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 8) return null;
  if (!entries.every(([, x]) => x === null || ["string", "number", "boolean"].includes(typeof x))) return null;
  if (entries.length === 1) return String(entries[0]![1]);
  return entries.map(([k, x]) => `${k}: ${String(x)}`).join("\n");
}

const INTERNAL_USER_PREFIXES = [
  "<task-notification>",
  "<teammate-message",
  "<system-reminder>",
];

/** 识别 Claude Code 内部注入的后台任务回执/系统提醒，不作为用户输入气泡或会话标题展示 */
export function isInternalUserMessage(text: string): boolean {
  const t = text.trimStart();
  return INTERNAL_USER_PREFIXES.some((p) => t.startsWith(p));
}

/** 清理会话主题文本：剥离 `<pasted_content>`、手机上传文件头与快捷指令外壳、压缩空白并截断 */
export function cleanTopic(raw: string | undefined): string | null {
  if (!raw) return null;
  let s = stripPastedContentTags(raw).trim();
  if (!s || isInternalUserMessage(s)) return null;
  if (s.startsWith("[已上传文件")) {
    const sep = s.match(/\r?\n[ \t]*\r?\n/);
    if (sep && sep.index !== undefined) s = s.slice(sep.index + sep[0].length).trim();
  }
  const macroMatch = s.match(/^\[快捷指令\s+(\/[a-zA-Z0-9_-]+)\][ \t]*/);
  if (macroMatch) {
    const rest = s.slice(macroMatch[0].length).split(/\r?\n[ \t]*\r?\n/)[0]?.trim() ?? "";
    s = rest ? `${macroMatch[1]} ${rest}` : macroMatch[1]!;
  }
  s = s.replace(/\s+/g, " ").trim();
  if (!s) return null;
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

/**
 * 提取会话的主展示主题（类 Claude /resume）：
 * 1) 优先用服务端同步的 summary.topic（来自 Claude 原生 JSONL summary 或首条提问）；
 * 2) 兜底从本地缓存的 blocks 中找第一条非斜杠命令的用户提问；
 * 3) 空会话时返回 null，由调用方显示目录名。
 */
export function sessionDisplayTopic(summary: SessionSummary | undefined, blocks?: Block[]): string | null {
  const fromSummary = cleanTopic(summary?.topic);
  if (fromSummary) return fromSummary;
  if (blocks?.length) {
    for (const b of blocks) {
      if (b.kind === "user" && !b.text.trim().startsWith("/")) {
        const t = cleanTopic(b.text);
        if (t) return t;
      }
    }
  }
  return null;
}

/** 提取目录末段名（Windows 盘符根如 C:\ 原样保留，绝不返回空字符串） */
export function dirShortName(cwd: string | undefined): string {
  return shortDirLabel(cwd);
}

/** 提取 URL 主机名用于紧凑展示 */
export function shortHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}
