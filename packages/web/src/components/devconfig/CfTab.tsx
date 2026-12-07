import { useEffect, useState } from "react";
import type { DevCfZone } from "@claudedock/shared";
import { confirmDialog } from "../../lib/dialog";
import { viewToSaveBase, type DevTabProps } from "./shared";

interface ZoneDraft {
  index: number | null;
  id: string;
  name: string;
  notes: string;
}

export default function CfTab({ view, saving, deviceOnline, onError, onCommit, onDraftChange }: DevTabProps) {
  const [tokenInput, setTokenInput] = useState("");
  const [draft, setDraft] = useState<ZoneDraft | null>(null);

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
      onError("请输入 Cloudflare API Token");
      return;
    }
    const payload = viewToSaveBase(view);
    payload.cloudflare.tokenAction = action;
    if (action === "set") payload.cloudflare.apiToken = tokenInput.trim();
    const ok = await onCommit(payload, action === "clear" ? "已清空 Cloudflare Token" : "已更新 Cloudflare Token");
    if (ok) setTokenInput("");
  }

  async function submitZone(e: React.FormEvent) {
    e.preventDefault();
    if (!draft) return;
    const name = draft.name.trim();
    if (!name) { onError("域名不能为空"); return; }
    const payload = viewToSaveBase(view);
    const entry: DevCfZone = { id: draft.id, name, notes: draft.notes.trim() };
    if (draft.index === null) payload.cloudflare.zones.push(entry);
    else payload.cloudflare.zones[draft.index] = entry;
    const ok = await onCommit(payload, draft.index === null ? "已添加域名" : "已更新域名");
    if (ok) setDraft(null);
  }

  async function deleteZone(idx: number) {
    const z = view.cloudflare.zones[idx];
    if (!z) return;
    const ok = await confirmDialog({
      title: "删除域名",
      message: `确定删除域名「${z.name}」？`,
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return;
    const payload = viewToSaveBase(view);
    payload.cloudflare.zones.splice(idx, 1);
    await onCommit(payload, "已删除域名");
  }

  if (draft) {
    return (
      <form className="prof-form-view" onSubmit={(e) => void submitZone(e)}>
        <div className="prof-form-head">
          <button type="button" className="btn mini-action" onClick={() => { setDraft(null); onError(""); }}>← 返回列表</button>
          <span className="prof-form-title">{draft.index === null ? "添加域名" : "编辑域名"}</span>
        </div>
        <div className="prof-field">
          <label className="prof-label">域名</label>
          <input
            className="text-input"
            placeholder="example.com"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </div>
        <div className="prof-field">
          <label className="prof-label">备注</label>
          <input
            className="text-input"
            placeholder="如 主域名 / 静态站"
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
          <span className="prof-label">API Token</span>
          <span className={`badge ${view.cloudflare.hasToken ? "badge-claude" : ""}`}>
            {view.cloudflare.hasToken ? `已配置 ${view.cloudflare.tokenHint}` : "未配置"}
          </span>
        </div>
        <div className="row">
          <input
            className="text-input"
            type="password"
            autoComplete="off"
            placeholder={view.cloudflare.hasToken ? "输入新 Token 覆盖" : "填写 Cloudflare API Token"}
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
          {view.cloudflare.hasToken && (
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
        <div className="fld" style={{ margin: 0 }}>已配置域名</div>
        <button
          type="button"
          className="btn btn-primary mini-action"
          disabled={saving || !deviceOnline}
          onClick={() => { onError(""); setDraft({ index: null, id: "", name: "", notes: "" }); }}
        >
          ＋ 添加域名
        </button>
      </div>

      {view.cloudflare.zones.length === 0 ? (
        <div className="prof-empty">暂无域名，点击「＋ 添加域名」录入。</div>
      ) : (
        <div className="prof-grid">
          {view.cloudflare.zones.map((z, idx) => (
            <div key={z.id || `${z.name}-${idx}`} className="prof-card">
              <div className="prof-card-top">
                <span className="prof-card-name" title={z.name}>{z.name}</span>
                <div className="prof-card-actions">
                  <button
                    type="button"
                    className="prof-act-btn"
                    disabled={saving}
                    onClick={() => { onError(""); setDraft({ index: idx, id: z.id ?? "", name: z.name, notes: z.notes ?? "" }); }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="prof-act-btn danger"
                    disabled={saving}
                    onClick={() => void deleteZone(idx)}
                  >
                    删除
                  </button>
                </div>
              </div>
              {z.notes && <div className="devcfg-item-sub">{z.notes}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
