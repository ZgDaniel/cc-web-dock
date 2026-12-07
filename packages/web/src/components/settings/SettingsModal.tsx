import { useEffect, useRef, useState } from "react";
import type { HubClient } from "../../lib/hub-client";
import { newReqId } from "../../lib/hub-client";
import { syncHostDevConfigPath, useMacroConfig } from "../../lib/slash-macros";
import { store, useStore } from "../../state/store";
import DevConfigModal, { type DevConfigTab } from "../devconfig/DevConfigModal";
import ChannelConfigModal from "./ChannelConfigModal";
import GeneralTab from "./GeneralTab";
import MacrosTab from "./MacrosTab";
import ProfilesTab from "./ProfilesTab";

type SettingsTab = "general" | "profiles" | "macros";

export default function SettingsModal({
  client,
  onClose,
  onLogout,
}: {
  client: HubClient;
  onClose: () => void;
  onLogout: () => void;
}) {
  const state = useStore();
  const macroConfig = useMacroConfig();
  const [tab, setTab] = useState<SettingsTab>("general");
  const [configPathDraft, setConfigPathDraft] = useState(macroConfig.configPath);
  const [devCfgTab, setDevCfgTab] = useState<DevConfigTab | null>(null);
  const [channelsOpen, setChannelsOpen] = useState(false);
  const [profEditing, setProfEditing] = useState(false);
  const probedHostPathRef = useRef(false);

  useEffect(() => {
    setConfigPathDraft(macroConfig.configPath);
  }, [macroConfig.configPath]);

  // 切到快捷指令宏且未自定义凭据路径时，静默向在线主机探测一次真实默认路径用于回显与 {{configPath}} 展开
  useEffect(() => {
    if (tab !== "macros" || !state.deviceOnline || macroConfig.configPath.trim() || probedHostPathRef.current) return;
    probedHostPathRef.current = true;
    let cancelled = false;
    const reqId = newReqId();
    void client.request({ type: "devconfig.get", v: 1, reqId }).then((r) => {
      if (cancelled || !r.ok) return;
      const res = store.getSnapshot().devConfigResult;
      if (res && res.reqId === reqId && res.path.trim()) {
        syncHostDevConfigPath(res.path);
      }
    }).catch(() => { /* 旧版 Agent 或离线时静默忽略 */ });
    return () => { cancelled = true; };
  }, [tab, state.deviceOnline, macroConfig.configPath, client]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (devCfgTab || channelsOpen || profEditing) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, devCfgTab, channelsOpen, profEditing]);

  return (
    <>
      <div className="modal-backdrop" onClick={onClose}>
        <div
          className={`modal-panel settings-modal${tab === "profiles" ? " settings-modal-wide" : ""}`}
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-label="设置"
        >
          <div className="modal-head">
            <h2>设置</h2>
            <button type="button" className="icon-btn-sm" aria-label="关闭" onClick={onClose}>✕</button>
          </div>

          <div className="settings-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "general"}
              className={tab === "general" ? "settings-tab active" : "settings-tab"}
              onClick={() => { setTab("general"); setProfEditing(false); }}
            >
              外观与偏好
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "profiles"}
              className={tab === "profiles" ? "settings-tab active" : "settings-tab"}
              onClick={() => setTab("profiles")}
            >
              API 渠道 ({state.profiles.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "macros"}
              className={tab === "macros" ? "settings-tab active" : "settings-tab"}
              onClick={() => { setTab("macros"); setProfEditing(false); }}
            >
              快捷指令宏 ({macroConfig.macros.filter((m) => m.enabled).length})
            </button>
          </div>

          <div className="modal-body">
            {tab === "general" && (
              <GeneralTab
                client={client}
                onClose={onClose}
                onLogout={onLogout}
                onOpenChannels={() => setChannelsOpen(true)}
              />
            )}
            {tab === "profiles" && <ProfilesTab client={client} onEditingChange={setProfEditing} />}
            {tab === "macros" && (
              <MacrosTab
                configPathDraft={configPathDraft}
                onChangeConfigPath={setConfigPathDraft}
                onOpenDevConfig={setDevCfgTab}
              />
            )}
          </div>
        </div>
      </div>
      {devCfgTab && (
        <DevConfigModal
          client={client}
          configPath={configPathDraft}
          initialTab={devCfgTab}
          onClose={() => setDevCfgTab(null)}
        />
      )}
      {channelsOpen && (
        <ChannelConfigModal
          client={client}
          onClose={() => setChannelsOpen(false)}
        />
      )}
    </>
  );
}
