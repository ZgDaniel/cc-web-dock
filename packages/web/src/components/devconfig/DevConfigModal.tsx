import { useCallback, useEffect, useRef, useState } from "react";
import type { DevConfigSave, DevConfigView } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { newReqId } from "../../lib/hub-client";
import { syncHostDevConfigPath } from "../../lib/slash-macros";
import { store, useStore } from "../../state/store";
import CfTab from "./CfTab";
import GithubTab from "./GithubTab";
import SshTab from "./SshTab";
import type { DevConfigTab } from "./shared";

export type { DevConfigTab };

export default function DevConfigModal({
  client,
  configPath,
  initialTab = "cf",
  onClose,
}: {
  client: HubClient;
  configPath: string;
  initialTab?: DevConfigTab;
  onClose: () => void;
}) {
  const state = useStore();
  const [tab, setTab] = useState<DevConfigTab>(initialTab);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [view, setView] = useState<DevConfigView | null>(null);
  const [resolvedPath, setResolvedPath] = useState("");
  const [editingDraft, setEditingDraft] = useState(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(""), 2000);
  }, []);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setError("");
    const reqId = newReqId();
    const r = await client.request({
      type: "devconfig.get",
      v: 1,
      reqId,
      ...(configPath.trim() ? { path: configPath.trim() } : {}),
    });
    setLoading(false);
    if (!r.ok) {
      setError(r.message ?? "读取配置失败");
      return;
    }
    const res = store.getSnapshot().devConfigResult;
    if (res && res.reqId === reqId) {
      setView(res.config);
      if (res.path.trim()) {
        setResolvedPath(res.path.trim());
        if (!configPath.trim()) {
          syncHostDevConfigPath(res.path);
        }
      }
    }
  }, [client, configPath]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || editingDraft) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, editingDraft]);

  const commitSave = useCallback(async (nextSave: DevConfigSave, okMsg: string): Promise<boolean> => {
    setSaving(true);
    setError("");
    const reqId = newReqId();
    const r = await client.request({
      type: "devconfig.save",
      v: 1,
      reqId,
      ...(configPath.trim() ? { path: configPath.trim() } : {}),
      config: nextSave,
    });
    setSaving(false);
    if (!r.ok) {
      setError(r.message ?? "保存失败");
      return false;
    }
    const res = store.getSnapshot().devConfigResult;
    if (res && res.reqId === reqId) {
      setView(res.config);
      if (res.path.trim()) {
        setResolvedPath(res.path.trim());
        if (!configPath.trim()) {
          syncHostDevConfigPath(res.path);
        }
      }
    }
    showToast(okMsg);
    return true;
  }, [client, configPath, showToast]);

  function switchTab(next: DevConfigTab) {
    setTab(next);
    setEditingDraft(false);
    setError("");
  }

  return (
    <div className="modal-backdrop devcfg-backdrop" onClick={onClose}>
      <div className="modal-panel settings-modal settings-modal-wide" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="指令凭据配置">
        <div className="modal-head">
          <h2>快捷指令凭据配置</h2>
          <button type="button" className="icon-btn-sm" aria-label="关闭" onClick={onClose}>✕</button>
        </div>

        <div className="settings-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "cf"}
            className={tab === "cf" ? "settings-tab active" : "settings-tab"}
            onClick={() => switchTab("cf")}
          >
            Cloudflare{view ? ` (${view.cloudflare.zones.length})` : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "github"}
            className={tab === "github" ? "settings-tab active" : "settings-tab"}
            onClick={() => switchTab("github")}
          >
            GitHub{view ? ` (${view.github.repos.length})` : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "ssh"}
            className={tab === "ssh" ? "settings-tab active" : "settings-tab"}
            onClick={() => switchTab("ssh")}
          >
            SSH 主机{view ? ` (${view.ssh.hosts.length})` : ""}
          </button>
        </div>

        <div className="modal-body">
          {resolvedPath && (
            <div className="devcfg-path-bar muted" title={resolvedPath}>
              当前文件：<code>{resolvedPath}</code>
            </div>
          )}
          {toast && <div className="devcfg-toast" role="status">✓ {toast}</div>}
          {error && <div className="err-text" style={{ marginBottom: 8 }}>{error}</div>}

          {loading ? (
            <div className="prof-empty">正在读取配置…</div>
          ) : !view ? (
            <div className="prof-empty">
              <p>未能加载配置文件</p>
              <button type="button" className="btn mini-action" onClick={() => void loadConfig()}>重试</button>
            </div>
          ) : (
            <>
              {tab === "cf" && (
                <CfTab
                  view={view}
                  saving={saving}
                  deviceOnline={state.deviceOnline}
                  onError={setError}
                  onCommit={commitSave}
                  onDraftChange={setEditingDraft}
                />
              )}
              {tab === "github" && (
                <GithubTab
                  view={view}
                  saving={saving}
                  deviceOnline={state.deviceOnline}
                  onError={setError}
                  onCommit={commitSave}
                  onDraftChange={setEditingDraft}
                />
              )}
              {tab === "ssh" && (
                <SshTab
                  view={view}
                  saving={saving}
                  deviceOnline={state.deviceOnline}
                  onError={setError}
                  onCommit={commitSave}
                  onDraftChange={setEditingDraft}
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
