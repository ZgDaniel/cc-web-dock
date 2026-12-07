import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileEntry, FileRoot } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { fetchFileList, fetchFileRoots } from "../../lib/file-transfer";

function isSameOrInsidePath(cur: string, root: string): boolean {
  const norm = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();
  const c = norm(cur);
  const r = norm(root);
  if (!c || !r) return false;
  return c === r || c.startsWith(`${r}/`) || c.startsWith(`${r}\\`);
}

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
  const [roots, setRoots] = useState<FileRoot[]>([]);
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
      setNote(e instanceof Error ? e.message : String(e));
      return false;
    }
  }, [client]);

  const initLoad = useCallback(async () => {
    setLoading(true);
    setNote(null);
    try {
      const rootsRes = await fetchFileRoots(client);
      const workRoots = rootsRes.roots.filter((r) => r.kind !== "uploads" && r.kind !== "artifact_dir");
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

  const dirs = useMemo(() => entries.filter((e) => e.isDir), [entries]);
  const filteredDirs = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return dirs;
    return dirs.filter((d) => d.name.toLowerCase().includes(q));
  }, [dirs, filter]);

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
          {roots.length > 0 && (
            <div className="root-chips">
              {roots.map((r) => {
                const active = isSameOrInsidePath(curPath, r.path);
                return (
                  <button
                    key={r.id}
                    type="button"
                    className={active ? "btn btn-primary root-chip" : "btn root-chip"}
                    onClick={() => void loadDir(r.path)}
                  >
                    {r.label}
                  </button>
                );
              })}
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
