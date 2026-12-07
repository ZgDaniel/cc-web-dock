import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentEngine } from "@claudedock/shared";

export interface ResumeCheckOptions {
  /** 用户主目录，默认 os.homedir()（便于单元测试隔离） */
  userHome?: string;
}

export type ResumeCheckResult =
  | { ok: true; transcriptPath?: string }
  | { ok: false; reason: string };

/** 把目录路径编码为 Claude Code 的 projects 子目录名（如 /home/demo/workspace -> -home-demo-workspace） */
export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-");
}

function isSafeResumeId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{4,128}$/.test(id);
}

/** 定位指定会话在磁盘上的 transcript 日志文件路径（供唤醒时无损回填历史） */
export function findSessionTranscript(
  engine: AgentEngine,
  resumeId: string,
  cwd?: string,
  opts: ResumeCheckOptions = {},
): string | null {
  if (!isSafeResumeId(resumeId)) return null;
  const baseHome = opts.userHome ?? homedir();

  if (engine === "agy") {
    const logsDir = join(baseHome, ".gemini", "antigravity-cli", "brain", resumeId, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    if (existsSync(fullPath)) return fullPath;
    const compactPath = join(logsDir, "transcript.jsonl");
    if (existsSync(compactPath)) return compactPath;
    return null;
  }

  // claude: ~/.claude/projects/<encoded-cwd>/<resumeId>.jsonl，兜底扫描其他项目目录以防路径别名/软链接差异
  const projectsDir = join(baseHome, ".claude", "projects");
  if (!existsSync(projectsDir)) return null;
  const filename = `${resumeId}.jsonl`;
  if (cwd) {
    const direct = join(projectsDir, encodeClaudeProjectDir(cwd), filename);
    if (existsSync(direct)) return direct;
  }
  try {
    for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(projectsDir, entry.name, filename);
      if (existsSync(candidate)) return candidate;
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * 唤醒冷会话前的 1ms 本地预检：验证底层 CLI 历史上下文是否仍存在（未被自动清理/手动删除）。
 * 避免盲目拉起终端导致 CLI 直接报错退出。
 */
export function checkResumeAvailable(
  engine: AgentEngine,
  resumeId: string,
  cwd?: string,
  opts: ResumeCheckOptions = {},
): ResumeCheckResult {
  if (!isSafeResumeId(resumeId)) {
    return { ok: false, reason: "无效的会话 ID" };
  }
  const baseHome = opts.userHome ?? homedir();

  if (engine === "agy") {
    const convDb = join(baseHome, ".gemini", "antigravity-cli", "conversations", `${resumeId}.db`);
    if (!existsSync(convDb)) {
      return { ok: false, reason: "该 Antigravity 会话记录已不存在或已被清理" };
    }
    const transcriptPath = findSessionTranscript("agy", resumeId, cwd, opts) ?? undefined;
    return { ok: true, ...(transcriptPath ? { transcriptPath } : {}) };
  }

  const transcriptPath = findSessionTranscript("claude", resumeId, cwd, opts);
  if (!transcriptPath) {
    return { ok: false, reason: "该 Claude 会话记录已过期被清理或不存在" };
  }
  try {
    if (statSync(transcriptPath).size === 0) {
      return { ok: false, reason: "该 Claude 会话记录为空" };
    }
  } catch {
    return { ok: false, reason: "无法读取该 Claude 会话记录" };
  }
  return { ok: true, transcriptPath };
}
