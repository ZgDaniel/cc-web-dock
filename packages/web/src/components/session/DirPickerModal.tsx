import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileEntry, FileRoot } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { fetchFileList, fetchFileRoots } from "../../lib/file-transfer";
import {
  findActiveRootId,
  isWindowsDriveRoot,
  normalizeJumpPath,
  normalizePathKey,
  shortDirLabel,
} from "../../lib/path-utils";
import { useStore } from "../../state/store";

export default function DirPickerModal({
  client,
  initialPath,
  onSelect,
  onClose,
}: {
  client: HubClient;
  initialPath?: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}) {
  const storeState = useStore();
  const [roots, setRoots] = useState<FileRoot[]>([]);
  const [allowAnyDir, setAllowAnyDir] = useState<boolean>(() => Boolean(storeState.device?.allowAnyDir));
  const [customPath, setCustomPath] = useState("");
  const [curPath, setCurPath] = useState("");
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [note, setNote] = useState<string | null>(null);
  const initPathRef = useRef(initialPath?.trim() || "");

  const loadDir = useCallback(async (targetPath: string): Promise<boolean> => {
    const trimmed = targetPath.trim();
    if (!trimmed) return false;
    setLoading(true);
    setNote(null);
    try {
      const r = await fetchFileList(client, trimmed);
      setLoading(false);
      if (r.error) {
        setNote(r.error);
        return false;
      }
      setCurPath(r.path);
      setParentPath(r.parent);
      setEntries(r.entries);
      setFilter("");
      return true;
    } catch (e) {
      setLoading(false);
      setNote(e instanceof Error ? e.message : String(e) || "无法打开该目录，请检查路径是否存在或具有访问权限");
      return false;
    }
  }, [client]);

  const initLoad = useCallback(async () => {
    setLoading(true);
    setNote(null);
    try {
      const rootsRes = await fetchFileRoots(client);
      setAllowAnyDir(rootsRes.allowAnyDir);
      const seenKeys = new Set<string>();
      const workRoots: FileRoot[] = [];
      for (const r of rootsRes.roots) {
        if (r.kind === "uploads" || r.kind === "artifact_dir") continue;
        const key = normalizePathKey(r.path);
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        workRoots.push(r);
      }
      setRoots(workRoots);
      const prefer = initPathRef.current;
      if (prefer) {
        const ok = await loadDir(prefer);
        if (ok) return;
      }
      if (workRoots[0]) {
        await loadDir(workRoots[0].path);
      } else {
        setLoading(false);
      }
    } catch (e) {
      setLoading(false);
      setNote(e instanceof Error ? e.message : String(e));
    }
  }, [client, loadDir]);

  useEffect(() => {
    void initLoad();
  }, [initLoad]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const { dirRoots, driveRoots } = useMemo(() => {
    const dirsOnly: FileRoot[] = [];
    const drivesOnly: FileRoot[] = [];
    for (const r of roots) {
      if (isWindowsDriveRoot(r.path)) drivesOnly.push(r);
      else dirsOnly.push(r);
    }
    drivesOnly.sort((a, b) => shortDirLabel(a.path).localeCompare(shortDirLabel(b.path)));
    return { dirRoots: dirsOnly, driveRoots: drivesOnly };
  }, [roots]);

  const activeRootId = useMemo(() => findActiveRootId(curPath, roots), [curPath, roots]);

  const dirs = useMemo(() => entries.filter((e) => e.isDir), [entries]);
  const filteredDirs = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return dirs;
    return dirs.filter((d) => d.name.toLowerCase().includes(q));
  }, [dirs, filter]);

  async function handleJump() {
    const target = normalizeJumpPath(customPath);
    if (!target || loading) return;
    await loadDir(target);
  }

  return (
    <div className="modal-backdrop dir-browser-backdrop" onClick={onClose}>
      <div
        className="modal-panel dir-browser-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="选择工作目录"
      >
        <div className="modal-head">
          <h2>📁 工作区目录</h2>
          <div className="row">
            <button
              type="button"
              className="btn mini-action"
              disabled={loading}
              onClick={() => { if (curPath) void loadDir(curPath); else void initLoad(); }}
            >
              刷新
            </button>
            <button type="button" className="icon-btn-sm" aria-label="关闭" onClick={onClose}>✕</button>
          </div>
        </div>

        <div className="dir-browser-body">
          {dirRoots.length > 0 && (
            <div className="root-chips">
              {dirRoots.map((r) => {
                const active = r.id === activeRootId;
                const label = r.label.trim() || shortDirLabel(r.path);
                return (
                  <button
                    key={r.id}
                    type="button"
                    className={active ? "btn btn-primary root-chip" : "btn root-chip"}
                    title={r.path}
                    onClick={() => void loadDir(r.path)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}

          {driveRoots.length > 0 && (
            <div className="root-chips drive-chips" aria-label="Windows 逻辑磁盘">
              <span className="muted drive-chips-label">磁盘</span>
              {driveRoots.map((r) => {
                const active = r.id === activeRootId;
                const driveLabel = shortDirLabel(r.path);
                const tooltip = r.label.trim() && r.label.trim() !== driveLabel
                  ? `${r.label.trim()} (${driveLabel})`
                  : driveLabel;
                return (
                  <button
                    key={r.id}
                    type="button"
                    className={active ? "btn btn-primary root-chip root-chip-drive" : "btn root-chip root-chip-drive"}
                    title={tooltip}
                    onClick={() => void loadDir(r.path)}
                  >
                    {driveLabel}
                  </button>
                );
              })}
            </div>
          )}

          {allowAnyDir && (
            <div className="row path-jump-row dir-browser-jump-row">
              <input
                className="text-input dir-browser-jump-input"
                placeholder="输入绝对路径，如 D:\projects 或 /home/user/app"
                aria-label="输入绝对路径跳转"
                value={customPath}
                onChange={(e) => setCustomPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleJump();
                  }
                }}
              />
              <button
                type="button"
                className="btn mini-action"
                disabled={loading || !customPath.trim()}
                onClick={() => void handleJump()}
              >
                跳转
              </button>
            </div>
          )}

          <div className="dir-bar">
            {parentPath && (
              <button
                type="button"
                className="btn mini-action"
                disabled={loading}
                onClick={() => void loadDir(parentPath)}
              >
                ↑ 上级
              </button>
            )}
            <span className="muted dir-path" title={curPath}>{curPath || "请选择目录"}</span>
          </div>

          <div className="dir-browser-filter-row">
            <input
              className="text-input dir-browser-filter"
              placeholder={dirs.length > 0 ? `筛选当前文件夹（共 ${dirs.length} 个）…` : "筛选当前文件夹…"}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            {filter && (
              <button
                type="button"
                className="icon-btn-sm dir-browser-filter-clear"
                aria-label="清空筛选"
                onClick={() => setFilter("")}
              >
                ✕
              </button>
            )}
          </div>

          {note && <div className="err-text dir-browser-note" role="status">{note}</div>}

          <div className="dir-browser-list">
            {loading && <p className="muted dir-browser-empty">正在读取目录…</p>}
            {!loading && filteredDirs.length === 0 && (
              <p className="muted dir-browser-empty">
                {dirs.length > 0 ? "没有匹配的文件夹" : "当前目录无子文件夹"}
              </p>
            )}
            {!loading && filteredDirs.map((ent) => (
              <div key={ent.path} className="file-row">
                <button
                  type="button"
                  className="file-main"
                  onClick={() => void loadDir(ent.path)}
                >
                  <span className="file-name">📁 {ent.name}</span>
                </button>
                <div className="file-actions">
                  <button
                    type="button"
                    className="btn btn-primary mini-action"
                    onClick={() => onSelect(ent.path)}
                  >
                    选择
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={loading || !curPath}
            onClick={() => { if (curPath) onSelect(curPath); }}
          >
            选用当前目录
          </button>
        </div>
      </div>
    </div>
  );
}
