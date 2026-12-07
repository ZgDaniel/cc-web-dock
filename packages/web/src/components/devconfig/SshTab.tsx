import { useEffect, useState } from "react";
import type { DevSshHostSave, DevSshHostView } from "@claudedock/shared";
import { confirmDialog } from "../../lib/dialog";
import { viewToSaveBase, type DevTabProps } from "./shared";

interface HostDraft {
  index: number | null;
  id: string;
  name: string;
  host: string;
  port: string;
  user: string;
  authType: "key" | "password";
  identityFile: string;
  password: string;
  clearPassword: boolean;
  hasOldPassword: boolean;
  oldPasswordHint: string;
  description: string;
}

export default function SshTab({ view, saving, deviceOnline, onError, onCommit, onDraftChange }: DevTabProps) {
  const [draft, setDraft] = useState<HostDraft | null>(null);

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

  function openEditHost(h: DevSshHostView, index: number) {
    onError("");
    setDraft({
      index,
      id: h.id,
      name: h.name,
      host: h.host,
      port: String(h.port || 22),
      user: h.user,
      authType: h.authType,
      identityFile: h.identityFile,
      password: "",
      clearPassword: false,
      hasOldPassword: h.hasPassword,
      oldPasswordHint: h.passwordHint,
      description: h.description,
    });
  }

  function openNewHost() {
    onError("");
    setDraft({
      index: null,
      id: "",
      name: "",
      host: "",
      port: "22",
      user: "root",
      authType: "key",
      identityFile: "~/.ssh/id_ed25519",
      password: "",
      clearPassword: false,
      hasOldPassword: false,
      oldPasswordHint: "",
      description: "",
    });
  }

  async function submitHost(e: React.FormEvent) {
    e.preventDefault();
    if (!draft) return;
    const name = draft.name.trim();
    const host = draft.host.trim();
    if (!name || !host) { onError("主机名称与地址均不能为空"); return; }
    const portNum = parseInt(draft.port, 10);
    const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 22;

    const payload = viewToSaveBase(view);
    const passwordAction = draft.authType !== "password"
      ? "clear"
      : draft.password.trim()
        ? "set"
        : draft.clearPassword
          ? "clear"
          : "keep";

    const entry: DevSshHostSave = {
      id: draft.id,
      name,
      host,
      port,
      user: draft.user.trim(),
      authType: draft.authType,
      identityFile: draft.authType === "key" ? draft.identityFile.trim() : "",
      passwordAction,
      ...(passwordAction === "set" ? { password: draft.password } : {}),
      description: draft.description.trim(),
    };
    if (draft.index === null) payload.ssh.hosts.push(entry);
    else payload.ssh.hosts[draft.index] = entry;

    const ok = await onCommit(payload, draft.index === null ? "已添加主机" : "已更新主机");
    if (ok) setDraft(null);
  }

  async function deleteHost(idx: number) {
    const h = view.ssh.hosts[idx];
    if (!h) return;
    const ok = await confirmDialog({
      title: "删除 SSH 主机",
      message: `确定删除主机「${h.name}」（${h.host}）？`,
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return;
    const payload = viewToSaveBase(view);
    payload.ssh.hosts.splice(idx, 1);
    await onCommit(payload, "已删除主机");
  }

  if (draft) {
    return (
      <form className="prof-form-view" onSubmit={(e) => void submitHost(e)}>
        <div className="prof-form-head">
          <button type="button" className="btn mini-action" onClick={() => { setDraft(null); onError(""); }}>← 返回列表</button>
          <span className="prof-form-title">{draft.index === null ? "添加 SSH 主机" : `编辑主机 · ${draft.name}`}</span>
        </div>
        <div className="prof-field-grid">
          <div className="prof-field">
            <label className="prof-label">主机名称</label>
            <input
              className="text-input"
              placeholder="如 生产服务器"
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </div>
          <div className="prof-field">
            <label className="prof-label">主机地址</label>
            <input
              className="text-input"
              placeholder="192.168.1.100 或域名"
              value={draft.host}
              onChange={(e) => setDraft({ ...draft, host: e.target.value })}
            />
          </div>
        </div>
        <div className="prof-field-grid">
          <div className="prof-field">
            <label className="prof-label">用户名</label>
            <input
              className="text-input"
              placeholder="root"
              value={draft.user}
              onChange={(e) => setDraft({ ...draft, user: e.target.value })}
            />
          </div>
          <div className="prof-field">
            <label className="prof-label">端口</label>
            <input
              className="text-input"
              type="number"
              min={1}
              max={65535}
              placeholder="22"
              value={draft.port}
              onChange={(e) => setDraft({ ...draft, port: e.target.value })}
            />
          </div>
        </div>
        <div className="prof-field">
          <label className="prof-label">认证方式</label>
          <div className="seg-row">
            <button
              type="button"
              className={draft.authType === "key" ? "btn btn-primary seg-btn" : "btn seg-btn"}
              onClick={() => setDraft({ ...draft, authType: "key" })}
            >
              私钥文件
            </button>
            <button
              type="button"
              className={draft.authType === "password" ? "btn btn-primary seg-btn" : "btn seg-btn"}
              onClick={() => setDraft({ ...draft, authType: "password" })}
            >
              登录密码
            </button>
          </div>
        </div>
        {draft.authType === "key" ? (
          <div className="prof-field">
            <label className="prof-label">私钥路径</label>
            <input
              className="text-input"
              placeholder="~/.ssh/id_ed25519 或 C:\Users\user\.ssh\id_ed25519"
              value={draft.identityFile}
              onChange={(e) => setDraft({ ...draft, identityFile: e.target.value })}
            />
          </div>
        ) : (
          <div className="prof-field">
            <div className="devcfg-token-head">
              <label className="prof-label">登录密码</label>
              {draft.hasOldPassword && !draft.clearPassword && (
                <button
                  type="button"
                  className="prof-act-btn danger"
                  onClick={() => setDraft({ ...draft, password: "", clearPassword: true })}
                >
                  清空原密码
                </button>
              )}
            </div>
            <input
              className="text-input"
              type="password"
              autoComplete="off"
              placeholder={
                draft.clearPassword
                  ? "已标记清空，输入新密码则覆盖"
                  : draft.hasOldPassword
                    ? `留空保持原密码（${draft.oldPasswordHint || "已设置"}）`
                    : "SSH 登录密码"
              }
              value={draft.password}
              onChange={(e) => setDraft({ ...draft, password: e.target.value, clearPassword: false })}
            />
          </div>
        )}
        <div className="prof-field">
          <label className="prof-label">说明</label>
          <input
            className="text-input"
            placeholder="用途或备注"
            value={draft.description}
            onChange={(e) => setDraft({ ...draft, description: e.target.value })}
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
      <div className="macro-head-row">
        <div className="fld" style={{ margin: 0 }}>已配置主机</div>
        <button
          type="button"
          className="btn btn-primary mini-action"
          disabled={saving || !deviceOnline}
          onClick={openNewHost}
        >
          ＋ 添加主机
        </button>
      </div>

      {view.ssh.hosts.length === 0 ? (
        <div className="prof-empty">暂无主机，点击「＋ 添加主机」录入。</div>
      ) : (
        <div className="prof-grid">
          {view.ssh.hosts.map((h, idx) => (
            <div key={h.id || `${h.name}-${idx}`} className="prof-card">
              <div className="prof-card-top">
                <span className="prof-card-name" title={h.name}>{h.name}</span>
                <span className={`badge ${h.authType === "key" ? "badge-agy" : "badge-claude"}`}>
                  {h.authType === "key" ? "私钥" : "密码"}
                </span>
              </div>
              <div className="prof-card-model-row">
                <code className="prof-model-chip" title={`${h.user ? `${h.user}@` : ""}${h.host}:${h.port}`}>
                  {h.user ? `${h.user}@` : ""}{h.host}:{h.port}
                </code>
              </div>
              <div className="prof-card-foot">
                <span className="devcfg-item-sub" title={h.description || h.identityFile}>
                  {h.description || (h.authType === "key" ? (h.identityFile || "默认私钥") : (h.hasPassword ? `密码 ${h.passwordHint}` : "未填密码"))}
                </span>
                <div className="prof-card-actions">
                  <button
                    type="button"
                    className="prof-act-btn"
                    disabled={saving}
                    onClick={() => openEditHost(h, idx)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="prof-act-btn danger"
                    disabled={saving}
                    onClick={() => void deleteHost(idx)}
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
