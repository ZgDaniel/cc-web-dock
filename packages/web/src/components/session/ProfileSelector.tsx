import { useEffect, useMemo, useState } from "react";
import type { AgentEngine, ProfileSummary } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { newReqId } from "../../lib/hub-client";
import { engineMeta } from "../../lib/engine";
import { shortHost } from "../../lib/format";
import { useStore } from "../../state/store";

export default function ProfileSelector({
  client,
  engine,
  label,
  profile,
  subModel,
  currentProfile,
  showEngineBadge = false,
  onChangeProfile,
  onChangeSubModel,
}: {
  client: HubClient;
  engine: AgentEngine;
  label: string;
  profile: string;
  subModel: string;
  currentProfile?: string;
  showEngineBadge?: boolean;
  onChangeProfile: (next: string) => void;
  onChangeSubModel: (next: string) => void;
}) {
  const state = useStore();
  const [query, setQuery] = useState("");
  const [modelsBusy, setModelsBusy] = useState(false);
  const [modelsNote, setModelsNote] = useState("");

  const engineProfiles = useMemo<ProfileSummary[]>(
    () => state.profiles.filter((p) => p.valid && (!p.engine || p.engine === engine)),
    [state.profiles, engine],
  );

  const filteredProfiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return engineProfiles;
    return engineProfiles.filter(
      (p) => p.name.toLowerCase().includes(q) || p.model.toLowerCase().includes(q) || p.url.toLowerCase().includes(q),
    );
  }, [engineProfiles, query]);

  const selectedProfile = useMemo(
    () => engineProfiles.find((p) => p.name === profile) ?? null,
    [engineProfiles, profile],
  );
  const fetchedModels = profile ? (state.profileModels[profile]?.models ?? []) : [];

  useEffect(() => {
    setModelsNote("");
  }, [engine, profile]);

  async function fetchSubModels() {
    if (!profile || modelsBusy) return;
    setModelsBusy(true);
    setModelsNote("");
    const r = await client.request({
      type: "profile.models",
      v: 1,
      reqId: newReqId(),
      name: profile,
    });
    setModelsBusy(false);
    if (!r.ok) {
      setModelsNote(r.message ?? "拉取失败，子模型将默认跟随主模型");
    }
  }

  return (
    <>
      <div className="fld-row">
        <div className="fld" style={{ margin: 0 }}>{label}</div>
        {engineProfiles.length > 5 && (
          <input
            className="text-input profile-search-input"
            placeholder="搜索渠道或模型…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
      </div>

      <div className="profile-picker">
        <button
          type="button"
          className={profile === "" ? "profile-option selected" : "profile-option"}
          onClick={() => { onChangeProfile(""); onChangeSubModel(""); }}
        >
          <div className="profile-option-top">
            <span className="profile-option-name">
              {engineMeta(engine).defaultAuthLabel}
            </span>
            <span className="badge">默认</span>
          </div>
        </button>

        {filteredProfiles.map((p) => (
          <button
            key={p.name}
            type="button"
            className={profile === p.name ? "profile-option selected" : "profile-option"}
            onClick={() => { onChangeProfile(p.name); onChangeSubModel(""); }}
          >
            <div className="profile-option-top">
              <span className="profile-option-name">{p.name}</span>
              {currentProfile && p.name === currentProfile && <span className="badge">当前</span>}
              {showEngineBadge && p.engine && (
                <span className={`badge ${engineMeta(p.engine).badgeClass}`}>
                  {engineMeta(p.engine).shortName}
                </span>
              )}
            </div>
            <div className="profile-option-sub">
              <span>{p.model}</span>
              <span className="meta-dot">·</span>
              <span>{shortHost(p.url)}</span>
            </div>
          </button>
        ))}
      </div>

      {selectedProfile && (
        <div className="submodel-box">
          <div className="submodel-head">
            <span className="submodel-label">Subagent 子模型（可选，默认跟随 {selectedProfile.model}）</span>
            <button
              type="button"
              className="btn mini-action"
              disabled={modelsBusy || !state.deviceOnline}
              onClick={() => void fetchSubModels()}
            >
              {modelsBusy ? "拉取中…" : fetchedModels.length > 0 ? `刷新列表 (${fetchedModels.length})` : "拉取模型列表"}
            </button>
          </div>
          <div className="submodel-inputs">
            {fetchedModels.length > 0 ? (
              <select
                className="text-input submodel-select"
                value={subModel}
                onChange={(e) => onChangeSubModel(e.target.value)}
              >
                <option value="">跟随主模型（{selectedProfile.model}）</option>
                {fetchedModels.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            ) : (
              <input
                className="text-input"
                placeholder={`留空默认跟随 ${selectedProfile.model}，或点右侧拉取列表`}
                value={subModel}
                onChange={(e) => onChangeSubModel(e.target.value)}
              />
            )}
          </div>
          {modelsNote && <div className="muted submodel-note">{modelsNote}</div>}
        </div>
      )}
    </>
  );
}
