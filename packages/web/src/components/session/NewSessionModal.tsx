import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentEngine } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { newReqId } from "../../lib/hub-client";
import { newSessionHint } from "../../lib/format";
import { buildCandidateDirs, normalizePathKey } from "../../lib/path-utils";
import { recordRecentDir, togglePinDir, useSessionMeta } from "../../lib/session-meta";
import { confirmActiveLimitIfNeeded } from "../../lib/wake";
import { useStore } from "../../state/store";
import DirPickerModal from "./DirPickerModal";
import ProfileSelector from "./ProfileSelector";

export default function NewSessionModal({
  client,
  initialEngine,
  onClose,
  onOpened,
}: {
  client: HubClient;
  initialEngine?: AgentEngine;
  onClose: () => void;
  onOpened: (sessionId: string) => void;
}) {
  const state = useStore();
  const meta = useSessionMeta();
  const defaultEngine: AgentEngine = initialEngine ?? state.device?.defaultEngine ?? "agy";
  const [engine, setEngine] = useState<AgentEngine>(defaultEngine);
  const [cwd, setCwd] = useState("");
  const [browsingDir, setBrowsingDir] = useState(false);
  const dirTouchedRef = useRef(false);
  const [cont, setCont] = useState(false);
  const [profile, setProfile] = useState<string>(() => state.workspace?.lastProfile?.[defaultEngine] ?? "");
  const [subModel, setSubModel] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const workDirs = state.device?.workDirs ?? [];
  const pinnedKeys = useMemo(() => {
    const s = new Set<string>();
    for (const d of meta.pinnedDirs) {
      const k = normalizePathKey(d);
      if (k) s.add(k);
    }
    return s;
  }, [meta.pinnedDirs]);

  const dirList = useMemo(
    () => buildCandidateDirs({ cwd, pinnedDirs: meta.pinnedDirs, recentDirs: meta.recentDirs, workDirs }),
    [cwd, meta.pinnedDirs, meta.recentDirs, workDirs],
  );

  const validForEngine = useMemo(
    () => new Set(state.profiles.filter((p) => p.valid && (!p.engine || p.engine === engine)).map((p) => p.name)),
    [state.profiles, engine],
  );

  // 切换引擎时，自动切换为该引擎上次使用的渠道（若已不存在则回退默认）
  function switchEngine(next: AgentEngine) {
    setEngine(next);
    setSubModel("");
    const remembered = state.workspace?.lastProfile?.[next] ?? "";
    const valid = remembered && state.profiles.some((p) => p.name === remembered && p.valid && (!p.engine || p.engine === next));
    setProfile(valid ? remembered : "");
  }

  useEffect(() => {
    if (profile && !validForEngine.has(profile)) {
      setProfile("");
      setSubModel("");
    }
  }, [profile, validForEngine]);

  useEffect(() => {
    if (!dirTouchedRef.current && !cwd && dirList[0]) setCwd(dirList[0].dir);
  }, [cwd, dirList]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !browsingDir) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, browsingDir]);

  const hint = newSessionHint(state.device);
  const trimmedCwd = cwd.trim();
  const trimmedCwdKey = normalizePathKey(trimmedCwd);

  async function submit() {
    const dir = cwd.trim();
    if (!dir) { setNote("请选择工作目录"); return; }
    const allow = await confirmActiveLimitIfNeeded(state.sessionOrder.length);
    if (!allow) return;
    setBusy(true);
    setNote("");
    const r = await client.request({
      type: "session.open",
      v: 1,
      reqId: newReqId(),
      cwd: dir,
      continueLast: cont,
      engine,
      ...(profile ? { profile } : {}),
      ...(profile && subModel.trim() ? { subModel: subModel.trim() } : {}),
    });
    setBusy(false);
    if (r.ok && r.sessionId) {
      recordRecentDir(dir);
      onOpened(r.sessionId);
      return;
    }
    setNote(r.code === "bad_cwd" ? "目录不存在或不在允许的工作区范围内" : (r.message ?? "打开会话失败"));
  }

  return (
    <>
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal-panel new-session-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="新建会话">
          <div className="modal-head">
            <h2>新建会话</h2>
            <button type="button" className="icon-btn-sm" aria-label="关闭" onClick={onClose}>✕</button>
          </div>

          <div className="modal-body">
            <div className="fld">运行引擎</div>
            <div className="engine-grid">
              <button
                type="button"
                className={engine === "agy" ? "engine-card active" : "engine-card"}
                onClick={() => switchEngine("agy")}
              >
                <img src="/gemini.svg" alt="" className="engine-icon" />
                <div className="engine-card-text">
                  <div className="engine-card-name">Antigravity (agy)</div>
                </div>
              </button>
              <button
                type="button"
                className={engine === "claude" ? "engine-card active" : "engine-card"}
                onClick={() => switchEngine("claude")}
              >
                <img src="/claude.png" alt="" className="engine-icon" />
                <div className="engine-card-text">
                  <div className="engine-card-name">Claude Code</div>
                </div>
              </button>
              <button
                type="button"
                className={engine === "codex" ? "engine-card active" : "engine-card"}
                onClick={() => switchEngine("codex")}
              >
                <img src="/codex.svg" alt="" className="engine-icon" />
                <div className="engine-card-text">
                  <div className="engine-card-name">Codex CLI</div>
                </div>
              </button>
            </div>

            <ProfileSelector
              client={client}
              engine={engine}
              label="API 渠道"
              profile={profile}
              subModel={subModel}
              showEngineBadge
              onChangeProfile={setProfile}
              onChangeSubModel={setSubModel}
            />

            <div className="fld-row">
              <div className="fld" style={{ margin: 0 }}>工作目录</div>
              <button
                type="button"
                className="btn mini-action"
                disabled={!state.deviceOnline}
                onClick={() => setBrowsingDir(true)}
              >
                📁 浏览目录
              </button>
            </div>

            {dirList.length > 0 && (
              <div className="dir-picker">
                {dirList.map(({ dir, key, tag }) => {
                  const pinned = pinnedKeys.has(key);
                  const selected = Boolean(trimmedCwdKey && trimmedCwdKey === key);
                  return (
                    <div key={key} className={selected ? "dir-option selected" : "dir-option"}>
                      <button
                        type="button"
                        className="dir-option-main"
                        onClick={() => { dirTouchedRef.current = true; setCwd(dir); }}
                      >
                        <span className="dir-option-path">{dir}</span>
                        {tag === "picked" && <span className="dir-tag">已选</span>}
                        {tag === "recent" && <span className="dir-tag">最近</span>}
                      </button>
                      <button
                        type="button"
                        className={pinned ? "dir-pin pinned" : "dir-pin"}
                        title={pinned ? "取消置顶" : "置顶目录"}
                        aria-label={pinned ? "取消置顶" : "置顶目录"}
                        onClick={() => togglePinDir(dir)}
                      >
                        {pinned ? "★" : "☆"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {hint.hint && <div className="err-text no-dirs-hint" role="status">{hint.hint}</div>}

            <label className="check-row modal-check">
              <input type="checkbox" checked={cont} onChange={(e) => setCont(e.target.checked)} />
              <span>继续该目录上次的对话</span>
            </label>

            {note && <div className="err-text">{note}</div>}
          </div>

          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !hint.canOpen || !state.deviceOnline}
              onClick={() => void submit()}
            >
              {busy ? "正在启动…" : "开始会话"}
            </button>
          </div>
        </div>
      </div>
      {browsingDir && (
        <DirPickerModal
          client={client}
          initialPath={trimmedCwd || dirList[0]?.dir}
          onSelect={(selectedPath) => {
            dirTouchedRef.current = true;
            setCwd(selectedPath);
            setNote("");
            setBrowsingDir(false);
          }}
          onClose={() => setBrowsingDir(false)}
        />
      )}
    </>
  );
}
