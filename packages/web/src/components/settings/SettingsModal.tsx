import { useEffect, useState } from "react";
import type { HubClient } from "../../lib/hub-client";
import { useMacroConfig } from "../../lib/slash-macros";
import { useStore } from "../../state/store";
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

  useEffect(() => {
    setConfigPathDraft(macroConfig.configPath);
  }, [macroConfig.configPath]);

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
