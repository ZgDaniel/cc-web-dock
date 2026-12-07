/**
 * 跨平台（Windows / POSIX）路径辅助工具：
 * 统一处理盘符识别、大小写/分隔符归一化、目录短标签与工作区包含关系判断。
 */

const WIN_PATH_RE = /^[a-zA-Z]:(?:[\\/]|$)/;
const WIN_DRIVE_ROOT_RE = /^[a-zA-Z]:[\\/]*$/;

/** 判断是否为 Windows 盘符路径（如 C:\...、C:/...、C:） */
export function isWindowsPath(p: string): boolean {
  return WIN_PATH_RE.test(p.trim());
}

/** 判断是否为 Windows 逻辑盘符根（如 C:\、D:/、C:） */
export function isWindowsDriveRoot(p: string): boolean {
  return WIN_DRIVE_ROOT_RE.test(p.trim());
}

/**
 * 归一化路径比较键：
 * - Windows 路径：大小写不敏感、统一分隔符为 `\`、去除尾部多余分隔符（盘符根保留为 `c:\`）；
 * - POSIX 路径：大小写敏感、压缩多余 `/` 并去除尾部多余 `/`（根目录保留为 `/`）。
 */
export function normalizePathKey(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return "";
  if (isWindowsPath(trimmed)) {
    const unified = trimmed.replace(/[\\/]+/g, "\\").replace(/\\+$/, "");
    return (/^[a-zA-Z]:$/.test(unified) ? `${unified}\\` : unified).toLowerCase();
  }
  const unified = trimmed.replace(/\/+/g, "/").replace(/\/+$/, "");
  return unified || "/";
}

/**
 * 提取目录短展示标签：
 * - Windows 盘符根（如 C:\、d:/、C:）直接返回规范盘符 `C:\`、`D:\`（绝不返回空字符串）；
 * - POSIX 根 `/` 返回 `/`；
 * - 其余返回末级目录名（兼容 `\` 与 `/` 分隔符）。
 */
export function shortDirLabel(p: string | undefined): string {
  if (!p) return "";
  const trimmed = p.trim();
  if (!trimmed) return "";
  if (isWindowsPath(trimmed)) {
    const unified = trimmed.replace(/[\\/]+/g, "\\").replace(/\\+$/, "");
    if (/^[a-zA-Z]:$/.test(unified)) {
      return `${unified[0]!.toUpperCase()}:\\`;
    }
    const parts = unified.split("\\").filter(Boolean);
    return parts[parts.length - 1] || `${unified[0]!.toUpperCase()}:\\`;
  }
  const stripped = trimmed.replace(/\/+$/, "");
  if (!stripped) return "/";
  const parts = stripped.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || "/";
}

/** 判断 cur 是否等于 root 或位于 root 目录内部（跨平台大小写与分隔符安全） */
export function isSameOrInsidePath(cur: string, root: string): boolean {
  const c = normalizePathKey(cur);
  const r = normalizePathKey(root);
  if (!c || !r) return false;
  if (c === r) return true;
  if (isWindowsPath(r)) {
    const prefix = r.endsWith("\\") ? r : `${r}\\`;
    return c.startsWith(prefix);
  }
  const prefix = r.endsWith("/") ? r : `${r}/`;
  return c.startsWith(prefix);
}

/**
 * 为当前路径选出最匹配的根目录 ID：
 * 优先精确匹配，否则选择路径最具体（最长）的祖先根目录，
 * 避免 `D:\` 与 `D:\workspace\app` 同时高亮产生选中态冲突。
 */
export function findActiveRootId(
  curPath: string,
  roots: ReadonlyArray<{ id: string; path: string }>,
): string | null {
  const curKey = normalizePathKey(curPath);
  if (!curKey) return null;

  let bestId: string | null = null;
  let bestLen = -1;
  for (const r of roots) {
    const rootKey = normalizePathKey(r.path);
    if (!rootKey) continue;
    if (rootKey === curKey) return r.id;
    if (isSameOrInsidePath(curPath, r.path) && rootKey.length > bestLen) {
      bestLen = rootKey.length;
      bestId = r.id;
    }
  }
  return bestId;
}

/** 规范化用户手动输入的跳转路径：裸盘符 `D:` 补全为 `D:\`，其余保留原样 */
export function normalizeJumpPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z]:$/.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}:\\`;
  }
  return trimmed;
}

/** 按 normalizePathKey 保序去重路径列表 */
export function dedupePaths(paths: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const trimmed = raw.trim();
    const key = normalizePathKey(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export type CandidateDirTag = "picked" | "pinned" | "recent" | "work";

export interface CandidateDirItem {
  dir: string;
  key: string;
  tag: CandidateDirTag;
}

/** 合并并按跨平台规范键去重新建会话候选目录列表 */
export function buildCandidateDirs(opts: {
  cwd: string;
  pinnedDirs: ReadonlyArray<string>;
  recentDirs: ReadonlyArray<string>;
  workDirs: ReadonlyArray<string>;
}): CandidateDirItem[] {
  const ordered: CandidateDirItem[] = [];
  const seen = new Set<string>();
  const add = (raw: string, tag: CandidateDirTag) => {
    const trimmed = raw.trim();
    const key = normalizePathKey(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    ordered.push({ dir: trimmed, key, tag });
  };

  const knownKeys = new Set<string>();
  for (const d of opts.pinnedDirs) {
    const k = normalizePathKey(d);
    if (k) knownKeys.add(k);
  }
  for (const d of opts.recentDirs) {
    const k = normalizePathKey(d);
    if (k) knownKeys.add(k);
  }
  for (const d of opts.workDirs) {
    const k = normalizePathKey(d);
    if (k) knownKeys.add(k);
  }

  const trimmedCwd = opts.cwd.trim();
  const cwdKey = normalizePathKey(trimmedCwd);
  if (cwdKey && !knownKeys.has(cwdKey)) {
    add(trimmedCwd, "picked");
  }
  for (const d of opts.pinnedDirs) add(d, "pinned");
  for (const d of opts.recentDirs) add(d, "recent");
  for (const d of opts.workDirs) add(d, "work");
  return ordered;
}
