/**
 * 会话产物自动追踪器（R12 / D21）：
 * - 强信号：Write / Edit / MultiEdit / NotebookEdit 工具调用中的 file_path；
 * - 弱信号：Bash / PowerShell / MCP 输出与 Stop 最终回复中提取到的本地绝对路径，
 *   经 existsSync + statSync 校验真实存在且为文件后自动收录；
 * - 无论文件落在当前项目 cwd 还是任意外部文件夹，均自动归类并实时推送。
 */
import { existsSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, normalize, relative, resolve } from "node:path";
import type { ArtifactAction, ArtifactItem, ArtifactScope } from "@claudedock/shared";
import { isHardBlocked, isSameOrInside, resolveSafeRealPath } from "../daemon/files/policy";
import { uploadsDir } from "../paths";
import { unwrapAgyArgs } from "./tool-format";

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell", "run_command", "exec", "exec_command", "shell_command", "shell"]);
// 匹配 Windows 盘符绝对路径（含常见扩展名），兼容带空格或中文的路径片段（遇到引号/反引号/尖括号/换行/竖线停止）
const WIN_PATH_RE = /[A-Za-z]:[\\/][^<>:"|?*\r\n`()\[\]]+?\.[A-Za-z0-9]{1,12}(?=[\s"'`)\],;，。！？：；]|$)/g;
// 匹配 POSIX 绝对路径（Linux/macOS，至少两级目录如 /home/user/report.md）
const POSIX_PATH_RE = /(?:^|[\s"'`(\[,;，。！？：；])(\/(?:[^<>:"|?*\s\r\n`()\[\],;，。！？：；]+\/)+[^<>:"|?*\s\r\n`()\[\],;，。！？：；]+\.[A-Za-z0-9]{1,12})(?=[\s"'`)\],;，。！？：；]|$)/g;
// 匹配 Markdown 链接目标：[label](target)（支持相对路径、file:// URL、带 #L / #page 锚点）
const MD_LINK_RE = /\[[^\]\r\n]*\]\(([^)\r\n]+)\)/g;
// 匹配行内反引号中的相对路径或文件名（如 `PROJECT.md`、`00_论文构想/01_立论.md#L12`）
const BACKTICK_PATH_RE = /`([^`\r\n]{1,260}\.[A-Za-z0-9]{1,12})(?:#[^\s`]+)?`/g;
// 忽略系统目录里偶然出现在错误堆栈中的系统文件
const SYSTEM_PREFIXES = [
  "c:\\windows\\", "c:\\program files\\", "c:\\program files (x86)\\",
  "/usr/", "/bin/", "/sbin/", "/lib/", "/lib64/", "/etc/", "/proc/", "/sys/", "/dev/",
];

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 将 Markdown 链接目标规范化为本地候选路径（跳过 http/https 等外部链接，剥离 file:// 与 #锚点） */
function normalizeMarkdownLinkTarget(raw: string): string | null {
  let t = raw.trim();
  if (!t) return null;
  if (t.startsWith("<") && t.endsWith(">")) {
    t = t.slice(1, -1).trim();
  } else {
    // 去掉 Markdown 链接末尾可选的 "title" / 'title'
    const titleM = t.match(/^(\S+)\s+["'][^"']*["']$/);
    if (titleM?.[1]) t = titleM[1];
  }
  if (!t || t.startsWith("#")) return null;
  if (/^(?:https?|mailto|tel|data|javascript|blob|ws|wss):/i.test(t)) return null;
  if (/^file:\/\//i.test(t)) {
    t = t.replace(/^file:\/\/(?:localhost)?/i, "");
    if (/^\/[A-Za-z]:[\\/]/.test(t)) t = t.slice(1);
  }
  const hashIdx = t.indexOf("#");
  if (hashIdx >= 0) t = t.slice(0, hashIdx);
  const queryIdx = t.indexOf("?");
  if (queryIdx >= 0) t = t.slice(0, queryIdx);
  t = t.trim();
  if (!t) return null;
  try { t = decodeURIComponent(t); } catch { /* keep raw */ }
  return t;
}

/** 从 Codex apply_patch 补丁文本（含 exec 内嵌 tools.apply_patch）中提取新增/修改/移动的文件路径 */
function extractPatchTargets(text: string): Array<{ path: string; action: ArtifactAction }> {
  if (!text || !text.includes("*** ")) return [];
  const out: Array<{ path: string; action: ArtifactAction }> = [];
  for (const line of text.split(/\r?\n/)) {
    const addM = line.match(/^\*\*\*\s+Add\s+File:\s+(.+)$/);
    if (addM?.[1]) {
      const p = addM[1].trim();
      if (p) out.push({ path: p, action: "created" });
      continue;
    }
    const updM = line.match(/^\*\*\*\s+(?:Update\s+File|Move\s+to):\s+(.+)$/);
    if (updM?.[1]) {
      const p = updM[1].trim();
      if (p) out.push({ path: p, action: "modified" });
    }
  }
  return out;
}

function normKey(p: string): string {
  const n = normalize(resolve(p)).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n.toLowerCase() : n;
}

export interface ArtifactTrackerOptions {
  home: string;
  cwd: string;
  sessionId: string;
  sessionTitle: string;
  onChange?: (changed: ArtifactItem[]) => void;
}

export class ArtifactTracker {
  private opts: ArtifactTrackerOptions;
  private items = new Map<string, ArtifactItem>();

  constructor(opts: ArtifactTrackerOptions) {
    this.opts = opts;
  }

  all(): ArtifactItem[] {
    return [...this.items.values()].sort((a, b) => b.mtime - a.mtime);
  }

  /** 刷新已记录条目的文件元信息（size / mtime / exists） */
  refreshAll(): ArtifactItem[] {
    for (const [k, item] of this.items.entries()) {
      try {
        const st = statSync(item.path);
        if (st.isFile()) {
          this.items.set(k, { ...item, size: st.size, mtime: st.mtimeMs, exists: true });
        } else {
          this.items.set(k, { ...item, exists: false });
        }
      } catch {
        this.items.set(k, { ...item, exists: false });
      }
    }
    return this.all();
  }

  private classifyScope(absPath: string): { scope: ArtifactScope; dirLabel: string } {
    const dir = dirname(absPath);
    const upRoot = resolveSafeRealPath(uploadsDir(this.opts.home)) ?? normalize(resolve(uploadsDir(this.opts.home)));
    if (isSameOrInside(absPath, upRoot)) {
      return { scope: "uploads", dirLabel: "上传收件箱" };
    }
    const cwdReal = resolveSafeRealPath(this.opts.cwd) ?? normalize(resolve(this.opts.cwd));
    if (isSameOrInside(absPath, cwdReal)) {
      const relDir = relative(cwdReal, dir);
      return { scope: "cwd", dirLabel: relDir ? `./${relDir.replace(/\\/g, "/")}` : "项目根目录" };
    }
    return { scope: "external", dirLabel: basename(dir) || dir };
  }

  recordFile(rawPath: string, action: ArtifactAction, toolName?: string): ArtifactItem | null {
    const candidate = rawPath.trim().replace(/^["'`]+|["'`]+$/g, "");
    if (!candidate) return null;
    const abs = isAbsolute(candidate) ? candidate : resolve(this.opts.cwd, candidate);
    const resolved = resolveSafeRealPath(abs);
    if (!resolved) return null;
    if (isHardBlocked(resolved, this.opts.home)) return null;
    const low = resolved.toLowerCase();
    if (action === "mentioned" && SYSTEM_PREFIXES.some((p) => low.startsWith(p))) return null;
    if (!existsSync(resolved)) return null;
    let st;
    try { st = statSync(resolved); } catch { return null; }
    if (!st.isFile()) return null;

    const key = normKey(resolved);
    const prev = this.items.get(key);
    // 强信号（created / modified）优先级高于 mentioned，不被弱信号降级
    const mergedAction: ArtifactAction = prev
      ? (prev.action === "created" ? "created" : (action === "mentioned" ? prev.action : action))
      : action;
    const { scope, dirLabel } = this.classifyScope(resolved);
    const item: ArtifactItem = {
      path: resolved,
      name: basename(resolved),
      dir: dirname(resolved),
      dirLabel,
      ext: extname(resolved).toLowerCase(),
      size: st.size,
      mtime: st.mtimeMs,
      action: mergedAction,
      scope,
      ...(toolName ? { toolName } : prev?.toolName ? { toolName: prev.toolName } : {}),
      sessionId: this.opts.sessionId,
      sessionTitle: this.opts.sessionTitle,
      exists: true,
    };
    const changed = !prev || prev.size !== item.size || prev.mtime !== item.mtime || prev.action !== item.action || prev.scope !== item.scope;
    this.items.set(key, item);
    if (this.items.size > 300) {
      // 最多保留最近 300 条产物
      const sorted = this.all();
      this.items.clear();
      for (const s of sorted.slice(0, 250)) this.items.set(normKey(s.path), s);
    }
    return changed ? item : null;
  }

  /** 从任意文本中提取真实存在的本地文件路径（绝对路径、Markdown 相对/file:// 链接、反引号相对路径） */
  extractFromText(text: string, toolName?: string): ArtifactItem[] {
    if (!text) return [];
    const changed: ArtifactItem[] = [];
    const seen = new Set<string>();
    const sample = text.length > 65536 ? text.slice(0, 65536) : text;
    let m: RegExpExecArray | null;
    const tryAdd = (raw: string) => {
      const cleaned = raw.trim();
      if (!cleaned) return;
      const k = process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
      if (seen.has(k)) return;
      seen.add(k);
      const item = this.recordFile(cleaned, "mentioned", toolName);
      if (item) changed.push(item);
    };
    WIN_PATH_RE.lastIndex = 0;
    while ((m = WIN_PATH_RE.exec(sample)) !== null && changed.length < 20) {
      tryAdd(m[0]);
    }
    if (process.platform !== "win32" && changed.length < 20) {
      POSIX_PATH_RE.lastIndex = 0;
      while ((m = POSIX_PATH_RE.exec(sample)) !== null && changed.length < 20) {
        if (m[1]) tryAdd(m[1]);
      }
    }
    if (changed.length < 20) {
      MD_LINK_RE.lastIndex = 0;
      while ((m = MD_LINK_RE.exec(sample)) !== null && changed.length < 20) {
        if (!m[1]) continue;
        const target = normalizeMarkdownLinkTarget(m[1]);
        if (target) tryAdd(target);
      }
    }
    if (changed.length < 20) {
      BACKTICK_PATH_RE.lastIndex = 0;
      while ((m = BACKTICK_PATH_RE.exec(sample)) !== null && changed.length < 20) {
        const raw = m[1]?.trim();
        if (!raw || raw.startsWith("-") || /^(?:https?|mailto):/i.test(raw)) continue;
        tryAdd(raw);
      }
    }
    if (changed.length) {
      try { this.opts.onChange?.(changed); } catch { /* ignore */ }
    }
    return changed;
  }

  /** 在 PostToolUse 阶段捕获工具写入/修改/生成的产物 */
  observeToolResult(toolName: string, toolInput: unknown, toolResponse: unknown): ArtifactItem[] {
    const changed: ArtifactItem[] = [];
    const input = unwrapAgyArgs(toolInput);
    if (toolName === "apply_patch") {
      const patchText = typeof toolInput === "string"
        ? toolInput
        : (typeof input.input === "string" ? input.input : (typeof input.patch === "string" ? input.patch : ""));
      for (const target of extractPatchTargets(patchText)) {
        const item = this.recordFile(target.path, target.action, toolName);
        if (item) changed.push(item);
      }
      if (changed.length) {
        try { this.opts.onChange?.(changed); } catch { /* ignore */ }
      }
      return changed;
    }
    if (WRITE_TOOLS.has(toolName)) {
      const fp = typeof input.file_path === "string" ? input.file_path
        : (typeof input.path === "string" ? input.path
          : (typeof input.Path === "string" ? input.Path
            : (typeof input.TargetFile === "string" ? input.TargetFile
              : (typeof input.AbsolutePath === "string" ? input.AbsolutePath : ""))));
      if (fp) {
        const action: ArtifactAction = (toolName === "Write" || toolName === "write_file" || toolName === "write_to_file") ? "created" : "modified";
        const item = this.recordFile(fp, action, toolName);
        if (item) changed.push(item);
      }
      if (changed.length) {
        try { this.opts.onChange?.(changed); } catch { /* ignore */ }
      }
      return changed;
    }
    // Bash / PowerShell / run_command / Codex exec / MCP 等工具：
    // 1) 若命令输入内嵌 apply_patch 补丁（如 Codex exec 调用 tools.apply_patch），以强信号收录；
    // 2) 扫描命令输出中提及的真实本地文件路径。
    if (SHELL_TOOLS.has(toolName) || toolName.startsWith("mcp__") || toolName.startsWith("mcp_")) {
      const inputParts: string[] = [];
      if (typeof toolInput === "string") inputParts.push(toolInput);
      else {
        for (const k of ["command", "CommandLine", "Command", "cmd", "input", "patch", "code", "script"]) {
          const v = input[k];
          if (typeof v === "string") inputParts.push(v);
        }
      }
      if (inputParts.length) {
        for (const target of extractPatchTargets(inputParts.join("\n"))) {
          const item = this.recordFile(target.path, target.action, toolName);
          if (item) changed.push(item);
        }
      }
      const textParts: string[] = [];
      if (typeof toolResponse === "string") textParts.push(toolResponse);
      else if (isRec(toolResponse)) {
        for (const k of ["stdout", "output", "result", "content", "path", "file_path", "filePath", "savedPath"]) {
          const v = toolResponse[k];
          if (typeof v === "string") textParts.push(v);
        }
        if (textParts.length === 0) {
          try { textParts.push(JSON.stringify(toolResponse)); } catch { /* ignore */ }
        }
      }
      if (textParts.length) {
        const extra = this.extractFromText(textParts.join("\n"), toolName);
        // extractFromText 已通知 extra；若前面 patchChanged 有未通知条目，单独补充通知
        if (changed.length) {
          try { this.opts.onChange?.(changed); } catch { /* ignore */ }
        }
        return [...changed, ...extra];
      }
      if (changed.length) {
        try { this.opts.onChange?.(changed); } catch { /* ignore */ }
      }
    }
    return changed;
  }

  /** 在 Stop 阶段扫描最终回复中提到的本地产物路径 */
  observeFinalMessage(markdown: string): ArtifactItem[] {
    return this.extractFromText(markdown);
  }
}
