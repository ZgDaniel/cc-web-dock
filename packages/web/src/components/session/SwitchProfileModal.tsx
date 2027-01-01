import { useEffect, useState } from "react";
import type { AgentEngine } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { engineMeta } from "../../lib/engine";
import { switchSessionProfile } from "../../lib/wake";
import { useStore } from "../../state/store";
import ProfileSelector from "./ProfileSelector";

export interface SwitchProfileTarget {
  sessionId: string;
  title: string;
  cwd: string;
  engine: AgentEngine;
  isLive: boolean;
  isBusy: boolean;
  resumeId?: string;
  currentProfile?: string;
  currentSubModel?: string;
}

export default function SwitchProfileModal({
  client,
  target,
  onClose,
}: {
  client: HubClient;
  target: SwitchProfileTarget;
  onClose: () => void;
}) {
  const state = useStore();
  const [profile, setProfile] = useState(target.currentProfile ?? "");
  const [subModel, setSubModel] = useState(target.currentSubModel ?? "");
  const [busy, setBusy] = useState<"save" | "restart" | null>(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  async function apply(mode: "save" | "restart") {
    if (busy) return;
    setBusy(mode);
    setErr("");
    const res = await switchSessionProfile(client, {
      sessionId: target.sessionId,
      cwd: target.cwd,
      engine: target.engine,
      ...(target.resumeId ? { resumeId: target.resumeId } : {}),
      isLive: target.isLive,
      profile: profile || null,
      subModel: profile && subModel.trim() ? subModel.trim() : null,
      wakeOrRestart: mode === "restart",
    });
    setBusy(null);
    if (res.ok) {
      onClose();
      return;
    }
    if (!res.cancelled) {
      setErr(res.message ?? "切换失败");
    }
  }

  const unchanged = profile === (target.currentProfile ?? "") && (profile ? subModel.trim() : "") === (target.currentSubModel ?? "");

  return (
    <div className="modal-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <div className="modal-panel new-session-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="切换 API 渠道">
        <div className="modal-head">
          <h2>切换 API 渠道</h2>
          <button type="button" className="icon-btn-sm" aria-label="关闭" disabled={!!busy} onClick={onClose}>✕</button>
        </div>

        <div className="modal-body">
          <div className="switch-prof-summary">
            <span className={`badge ${engineMeta(target.engine).badgeClass}`}>
              {engineMeta(target.engine).shortName}
            </span>
            <span className="switch-prof-title" title={target.title}>{target.title}</span>
            <span className={`badge ${target.isLive ? "" : "badge-sleeping"}`}>
              {target.isLive ? "运行中" : "已休眠"}
            </span>
          </div>

          <div className={target.isBusy ? "switch-prof-banner warn" : "switch-prof-banner"}>
            {target.isBusy
              ? "⚠ AI 当前正在思考或执行工具，请先停止当前输出后再切换。"
              : target.isLive
                ? "切换渠道将重启当前终端生效（保留上下文）。"
                : "保存后下次唤醒生效，或直接点击「保存并立即唤醒」。"}
          </div>

          <ProfileSelector
            client={client}
            engine={target.engine}
            label="选择目标渠道"
            profile={profile}
            subModel={subModel}
            {...(target.currentProfile ? { currentProfile: target.currentProfile } : {})}
            onChangeProfile={setProfile}
            onChangeSubModel={setSubModel}
          />

          {err && <div className="err-text">{err}</div>}
        </div>

        <div className="modal-foot">
          <button type="button" className="btn" disabled={!!busy} onClick={onClose}>取消</button>
          {!target.isLive && (
            <button
              type="button"
              className="btn"
              disabled={!!busy || unchanged || !state.deviceOnline}
              onClick={() => void apply("save")}
            >
              {busy === "save" ? "保存中…" : "仅保存"}
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={!!busy || !state.deviceOnline || target.isBusy || (target.isLive && unchanged)}
            onClick={() => void apply("restart")}
          >
            {busy === "restart"
              ? (target.isLive ? "正在重启切换…" : "正在唤醒…")
              : (target.isLive ? "切换并重启会话" : "保存并立即唤醒")}
          </button>
        </div>
      </div>
    </div>
  );
}
