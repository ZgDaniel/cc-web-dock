import { useEffect, useState } from "react";
import type { DevGithubRepo } from "@claudedock/shared";
import { confirmDialog } from "../../lib/dialog";
import { viewToSaveBase, type DevTabProps } from "./shared";

interface RepoDraft {
  index: number | null;
  id: string;
  name: string;
  url: string;
  branch: string;
  notes: string;
}

export default function GithubTab({ view, saving, deviceOnline, onError, onCommit, onDraftChange }: DevTabProps) {
  const [tokenInput, setTokenInput] = useState("");
  const [draft, setDraft] = useState<RepoDraft | null>(null);

  useEffect(() => {
    onDraftChange(Boolean(draft));
  }, [draft, onDraftChange]);

  useEffect(() => {
    if (!draft) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setDraft(null); onError(""); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [draft, onError]);

  async function saveToken(action: "set" | "clear") {
    if (action === "set" && !tokenInput.trim()) {
      onError("请输入 GitHub Token");
      return;
    }
    const payload = viewToSaveBase(view);
    payload.github.tokenAction = action;
    if (action === "set") payload.github.token = tokenInput.trim();
    const ok = await onCommit(payload, action === "clear" ? "已清空 GitHub Token" : "已更新 GitHub Token");
    if (ok) setTokenInput("");
  }

  async function submitRepo(e: React.FormEvent) {
    e.preventDefault();
    if (!draft) return;
    const name = draft.name.trim();
    const url = draft.url.trim();
    if (!name || !url) { onError("仓库名称与 URL 均不能为空"); return; }
    const payload = viewToSaveBase(view);
    const entry: DevGithubRepo = {
      id: draft.id,
      name,
      url,
      branch: draft.branch.trim() || "main",
      notes: draft.notes.trim(),
    };
    if (draft.index === null) payload.github.repos.push(entry);
    else payload.github.repos[draft.index] = entry;
    const ok = await onCommit(payload, draft.index === null ? "已添加仓库" : "已更新仓库");
    if (ok) setDraft(null);
  }

  async function deleteRepo(idx: number) {
    const r = view.github.repos[idx];
    if (!r) return;
    const ok = await confirmDialog({
      title: "删除仓库",
      message: `确定删除仓库「${r.name}」？`,
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return;
    const payload = viewToSaveBase(view);
    payload.github.repos.splice(idx, 1);
    await onCommit(payload, "已删除仓库");
  }

  if (draft) {
    return (
      <form className="prof-form-view" onSubmit={(e) => void submitRepo(e)}>
        <div className="prof-form-head">
          <button type="button" className="btn mini-action" onClick={() => { setDraft(null); onError(""); }}>← 返回列表</button>
          <span className="prof-form-title">{draft.index === null ? "添加仓库" : "编辑仓库"}</span>
        </div>
        <div className="prof-field-grid">
          <div className="prof-field">
            <label className="prof-label">名称</label>
            <input
              className="text-input"
              placeholder="如 cc-web"
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </div>
          <div className="prof-field">
            <label className="prof-label">默认分支</label>
            <input
              className="text-input"
              placeholder="main"
              value={draft.branch}
              onChange={(e) => setDraft({ ...draft, branch: e.target.value })}
            />
          </div>
        </div>
        <div className="prof-field">
          <label className="prof-label">仓库地址（URL）</label>
          <input
            className="text-input"
            placeholder="https://github.com/user/repo"
            value={draft.url}
            onChange={(e) => setDraft({ ...draft, url: e.target.value })}
          />
        </div>
        <div className="prof-field">
          <label className="prof-label">备注</label>
          <input
            className="text-input"
            placeholder="说明"
            value={draft.notes}
            onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
          />
        </div>
        <div className="prof-form-foot">
          <button type="button" className="btn" onClick={() => { setDraft(null); onError(""); }}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? "保存中…" : "保存"}</button>
        </div>
      </form>
    );
  }

  return (
    <div className="devcfg-panel">
      <div className="devcfg-token-card">
        <div className="devcfg-token-head">
          <span className="prof-label">Personal Access Token</span>
          <span className={`badge ${view.github.hasToken ? "badge-claude" : ""}`}>
            {view.github.hasToken ? `已配置 ${view.github.tokenHint}` : "未配置"}
          </span>
        </div>
        <div className="row">
          <input
            className="text-input"
            type="password"
            autoComplete="off"
            placeholder={view.github.hasToken ? "输入新 Token 覆盖" : "ghp_..."}
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-primary mini-action"
            disabled={saving || !tokenInput.trim() || !deviceOnline}
            onClick={() => void saveToken("set")}
          >
            保存
          </button>
          {view.github.hasToken && (
            <button
              type="button"
              className="btn btn-danger mini-action"
              disabled={saving || !deviceOnline}
              onClick={() => void saveToken("clear")}
            >
              清空
            </button>
          )}
        </div>
      </div>

      <div className="macro-head-row">
        <div className="fld" style={{ margin: 0 }}>已配置仓库</div>
        <button
          type="button"
          className="btn btn-primary mini-action"
          disabled={saving || !deviceOnline}
          onClick={() => { onError(""); setDraft({ index: null, id: "", name: "", url: "", branch: "main", notes: "" }); }}
        >
          ＋ 添加仓库
        </button>
      </div>

      {view.github.repos.length === 0 ? (
        <div className="prof-empty">暂无仓库，点击「＋ 添加仓库」录入。</div>
      ) : (
        <div className="prof-grid">
          {view.github.repos.map((r, idx) => (
            <div key={r.id || `${r.name}-${idx}`} className="prof-card">
              <div className="prof-card-top">
                <span className="prof-card-name" title={r.name}>{r.name}</span>
                <span className="badge">{r.branch || "main"}</span>
              </div>
              <div className="devcfg-item-url" title={r.url}>{r.url}</div>
              <div className="prof-card-foot">
                <span className="devcfg-item-sub" title={r.notes}>{r.notes || "—"}</span>
                <div className="prof-card-actions">
                  <button
                    type="button"
                    className="prof-act-btn"
                    disabled={saving}
                    onClick={() => {
                      onError("");
                      setDraft({ index: idx, id: r.id ?? "", name: r.name, url: r.url, branch: r.branch || "main", notes: r.notes ?? "" });
                    }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="prof-act-btn danger"
                    disabled={saving}
                    onClick={() => void deleteRepo(idx)}
                  >
                    删除
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
