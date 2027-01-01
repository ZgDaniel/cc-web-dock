import { relative, isAbsolute, win32 as win32Path } from "node:path";
import { truncateBytes, tailLines } from "@claudedock/shared";

export type ToolCategory = "shell" | "file" | "search" | "web" | "mcp" | "agent" | "task" | "other";
export interface ToolFormat { category: ToolCategory; title: string; mcpServer?: string; inputPreview: string; diff?: { path: string; before: string; after: string }[] }

function isRec(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
function str(v: unknown): string | undefined { return typeof v === "string" ? v : undefined; }

/**
 * 解包 Antigravity (agy) 可能出现的多重 JSON 字符串编码参数：
 * 兼容 `'{"command":"ls"}'`、双重引号字符串，以及 `{ args: '{"command":"ls"}' }` 包装形态。
 */
export function unwrapAgyArgs(raw: unknown): Record<string, unknown> {
  let cur: unknown = raw;
  for (let depth = 0; depth < 3; depth++) {
    if (typeof cur === "string") {
      const t = cur.trim();
      if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith('"') && t.endsWith('"'))) {
        try {
          cur = JSON.parse(t);
          continue;
        } catch {
          break;
        }
      }
      break;
    }
    if (isRec(cur)) {
      const rec = cur;
      const keys = Object.keys(rec);
      if (keys.length === 1 && (keys[0] === "args" || keys[0] === "input" || keys[0] === "arguments") && typeof rec[keys[0]!] === "string") {
        const inner = (rec[keys[0]!] as string).trim();
        if (inner.startsWith("{") && inner.endsWith("}")) {
          try {
            const parsed: unknown = JSON.parse(inner);
            if (isRec(parsed)) {
              cur = parsed;
              continue;
            }
          } catch { /* ignore */ }
        }
      }
      return rec;
    }
    break;
  }
  return isRec(cur) ? cur : {};
}
function firstString(input: unknown): string | undefined {
  if (!isRec(input)) return undefined;
  for (const v of Object.values(input)) if (typeof v === "string" && v) return v;
  return undefined;
}
function relPath(p: string, cwd?: string): string {
  if (!cwd) return p;
  if (/^[A-Za-z]:[\\/]/.test(p) && /^[A-Za-z]:[\\/]/.test(cwd)) {
    try { const r = win32Path.relative(cwd, p); return r || p; } catch { return p; }
  }
  if (!isAbsolute(p)) return p;
  try { const r = relative(cwd, p); return r || p; } catch { return p; }
}
function crossBasename(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || trimmed;
}
function truncateChars(s: string, n: number): string { return s.length > n ? s.slice(0, n) : s; }

export function makeInputPreview(input: unknown): string {
  try {
    const s = JSON.stringify(input ?? null, null, 2) ?? "null";
    return truncateBytes(s, 4096);
  } catch { return truncateBytes(String(input ?? ""), 4096); }
}
export function makeResultPreview(response: unknown): string {
  let text = "";
  if (typeof response === "string") text = response;
  else if (isRec(response)) {
    let found: string | undefined;
    for (const k of ["stdout", "stderr", "content", "output", "result"]) { const v = response[k]; if (typeof v === "string") { found = v; break; } }
    if (found !== undefined) text = found;
    else { try { text = JSON.stringify(response); } catch { text = String(response); } }
  } else if (response !== undefined && response !== null) {
    try { text = JSON.stringify(response) ?? String(response); } catch { text = String(response); }
  }
  return truncateBytes(tailLines(text, 40), 2048);
}
export function fullResultText(response: unknown): string {
  if (typeof response === "string") return response;
  try { return JSON.stringify(response ?? null, null, 2) ?? ""; } catch { return String(response ?? ""); }
}
function diffFor(name: string, input: Record<string, unknown>, cwd?: string): ToolFormat["diff"] {
  try {
    if (name === "Edit") {
      const p = str(input.file_path) ?? ""; const b = str(input.old_string) ?? ""; const a = str(input.new_string) ?? "";
      return [{ path: relPath(p, cwd), before: truncateBytes(b, 20480), after: truncateBytes(a, 20480) }];
    }
    if (name === "MultiEdit") {
      const p = str(input.file_path) ?? ""; const edits = Array.isArray(input.edits) ? input.edits : [];
      return edits.map((e) => { const r = isRec(e) ? e : {}; return { path: relPath(p, cwd), before: truncateBytes(str(r.old_string) ?? "", 20480), after: truncateBytes(str(r.new_string) ?? "", 20480) }; });
    }
    if (name === "Write") {
      const p = str(input.file_path) ?? "";
      return [{ path: relPath(p, cwd), before: "", after: truncateBytes(str(input.content) ?? "", 20480) }];
    }
    // Antigravity CLI (agy) 文件编辑工具
    if (name === "edit_file" || name === "replace_file_content") {
      const p = str(input.Path) ?? str(input.TargetFile) ?? str(input.AbsolutePath) ?? str(input.file_path) ?? str(input.path) ?? "";
      if (Array.isArray(input.Edits) && input.Edits.length > 0) {
        return input.Edits.map((e) => {
          const r = isRec(e) ? e : {};
          return { path: relPath(p, cwd), before: truncateBytes(str(r.Target) ?? "", 20480), after: truncateBytes(str(r.Replacement) ?? "", 20480) };
        });
      }
      const b = str(input.Target) ?? str(input.TargetContent) ?? "";
      const a = str(input.Replacement) ?? str(input.ReplacementContent) ?? "";
      return [{ path: relPath(p, cwd), before: truncateBytes(b, 20480), after: truncateBytes(a, 20480) }];
    }
    if (name === "multi_replace_file_content") {
      const p = str(input.TargetFile) ?? str(input.Path) ?? str(input.AbsolutePath) ?? str(input.file_path) ?? str(input.path) ?? "";
      const chunks = Array.isArray(input.ReplacementChunks) ? input.ReplacementChunks : [];
      if (chunks.length > 0) {
        return chunks.map((e) => {
          const r = isRec(e) ? e : {};
          return {
            path: relPath(p, cwd),
            before: truncateBytes(str(r.TargetContent) ?? str(r.Target) ?? "", 20480),
            after: truncateBytes(str(r.ReplacementContent) ?? str(r.Replacement) ?? "", 20480),
          };
        });
      }
    }
    if (name === "write_file" || name === "write_to_file") {
      const p = str(input.Path) ?? str(input.TargetFile) ?? str(input.AbsolutePath) ?? str(input.file_path) ?? str(input.path) ?? "";
      const a = str(input.Content) ?? str(input.CodeContent) ?? str(input.content) ?? "";
      return [{ path: relPath(p, cwd), before: "", after: truncateBytes(a, 20480) }];
    }
    // Codex CLI apply_patch 工具（*** Update File: / *** Add File: / *** Delete File:）
    if (name === "apply_patch") {
      const patchText = str(input.input) ?? str(input.patch) ?? "";
      if (patchText) {
        const diffs: Array<{ path: string; before: string; after: string }> = [];
        let curPath = "";
        let beforeLines: string[] = [];
        let afterLines: string[] = [];
        const flush = () => {
          if (!curPath) return;
          diffs.push({
            path: relPath(curPath, cwd),
            before: truncateBytes(beforeLines.join("\n"), 20480),
            after: truncateBytes(afterLines.join("\n"), 20480),
          });
        };
        for (const line of patchText.split(/\r?\n/)) {
          const m = line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/);
          if (m) {
            flush();
            curPath = m[1]!.trim();
            beforeLines = [];
            afterLines = [];
            continue;
          }
          if (!curPath || line.startsWith("*** ")) continue;
          if (line.startsWith("@@")) continue;
          if (line.startsWith("-")) beforeLines.push(line.slice(1));
          else if (line.startsWith("+")) afterLines.push(line.slice(1));
        }
        flush();
        if (diffs.length > 0) return diffs;
      }
    }
  } catch { return undefined; }
  return undefined;
}

export function isSendFileToolName(name: string): boolean {
  return name === "mcp__claudedock__send_file"
    || name === "send_file"
    || name === "claudedock_send_file"
    || name === "mcp_claudedock_send_file"
    || name.endsWith("claudedock_send_file")
    || name.endsWith("__send_file");
}

export function formatTool(nameRaw: unknown, inputRaw: unknown, cwd?: string): ToolFormat {
  const name = typeof nameRaw === "string" && nameRaw ? nameRaw : "unknown";
  const input: Record<string, unknown> = unwrapAgyArgs(inputRaw);
  const inputPreview = makeInputPreview(isRec(inputRaw) || Object.keys(input).length === 0 ? inputRaw : input);
  let category: ToolCategory = "other";
  let title = name;
  let mcpServer: string | undefined;
  try {
    if (name === "AskUserQuestion" || name === "ask_question" || name === "request_user_input") {
      // P18-S5：提问与计划工具用易懂的标题（参数已在选择卡片中展示）
      const qs = Array.isArray(input.questions) ? input.questions : [];
      const first = isRec(qs[0])
        ? (str(qs[0].question) ?? str(qs[0].prompt) ?? str(qs[0].text))
        : (str(input.question) ?? str(input.prompt) ?? str(input.text));
      title = first ? `提问：${truncateChars(first, 60)}${qs.length > 1 ? `（共 ${qs.length} 题）` : ""}` : "提问";
    } else if (name === "ExitPlanMode") {
      title = "提交计划，等待批准";
    } else if (name === "Bash" || name === "PowerShell" || name === "run_command" || name === "exec_command" || name === "shell_command" || name === "shell" || name === "write_stdin") {
      category = "shell";
      const cmdText = str(input.command) ?? str(input.CommandLine) ?? str(input.Command) ?? str(input.cmd) ?? str(input.chars) ?? str(input.toolSummary) ?? "";
      title = truncateChars(cmdText.split(/\r?\n/)[0] ?? "", 120) || name;
    } else if (name === "apply_patch") {
      category = "file";
      const patchText = str(input.input) ?? str(input.patch) ?? "";
      const m = patchText.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/m);
      title = m?.[1]?.trim() ? relPath(m[1].trim(), cwd) : "apply_patch";
    } else if (["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "read_file", "write_file", "edit_file", "view_file", "write_to_file", "replace_file_content", "multi_replace_file_content"].includes(name)) {
      category = "file";
      const p = str(input.file_path) ?? str(input.path) ?? str(input.Path) ?? str(input.TargetFile) ?? str(input.AbsolutePath) ?? "";
      title = p ? relPath(p, cwd) : name;
    } else if (name === "Grep" || name === "Glob" || name === "grep_search" || name === "find_by_name" || name === "list_dir") {
      category = "search";
      const pat = str(input.pattern) ?? str(input.Query) ?? str(input.Pattern) ?? "";
      const p = str(input.path) ?? str(input.SearchPath) ?? str(input.SearchDirectory) ?? str(input.DirectoryPath);
      title = p ? (pat ? `${pat} ${relPath(p, cwd)}` : relPath(p, cwd)) : (pat || name);
    } else if (name === "WebSearch" || name === "search_web" || name === "web_search") { category = "web"; title = str(input.query) ?? name; }
    else if (name === "WebFetch" || name === "read_url_content") { category = "web"; title = str(input.url) ?? str(input.Url) ?? name; }
    else if (name === "Task" || name === "Agent" || name === "invoke_subagent" || name === "manage_subagents" || name === "swarm" || name === "spawn_agent" || name === "send_input" || name === "wait" || name === "close_agent") {
      category = "agent";
      title = str(input.description) ?? str(input.Role) ?? str(input.subagent_type) ?? str(input.TypeName) ?? str(input.agent_type) ?? name;
    }
    else if (name === "TodoWrite" || name === "update_steps" || name === "update_plan" || (name.startsWith("Task") && name !== "Task")) { category = "task"; title = "任务清单"; }
    else if (isSendFileToolName(name)) {
      category = "file";
      const paths = Array.isArray(input.paths)
        ? input.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        : (typeof input.path === "string" && input.path.trim() ? [input.path.trim()] : []);
      const names = paths.map((p) => crossBasename(p.trim()) || p.trim());
      title = names.length === 0
        ? "发送文件"
        : names.length === 1
          ? `发送文件：${truncateChars(names[0]!, 80)}`
          : `发送 ${names.length} 个文件：${truncateChars(names[0]!, 60)} 等`;
    }
    else if (name.startsWith("mcp__")) {
      category = "mcp";
      const rest = name.slice(5); const idx = rest.indexOf("__");
      const server = idx >= 0 ? rest.slice(0, idx) : rest; const tool = idx >= 0 ? rest.slice(idx + 2) : "";
      mcpServer = server;
      const fs = firstString(input);
      title = `${server} · ${tool}${fs ? ` ${truncateChars(fs, 60)}` : ""}`;
    } else {
      category = "other";
      const fs = firstString(input);
      title = fs ? `${name} ${truncateChars(fs, 120)}` : name;
    }
  } catch { category = "other"; title = name; }
  const diff = diffFor(name, input, cwd);
  return { category, title, ...(mcpServer ? { mcpServer } : {}), inputPreview, ...(diff ? { diff } : {}) };
}
export function isTaskTool(name: string): boolean { return name === "TodoWrite" || name === "update_steps" || name === "update_plan" || (name.startsWith("Task") && name !== "Task"); }
