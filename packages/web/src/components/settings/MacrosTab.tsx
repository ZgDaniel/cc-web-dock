import { useState } from "react";
import { confirmDialog } from "../../lib/dialog";
import {
  DEFAULT_DEV_CONFIG_PATH,
  FALLBACK_DEV_CONFIG_PATH,
  deleteMacro,
  resetBuiltinMacros,
  setMacroConfigPath,
  toggleMacroEnabled,
  upsertMacro,
  useMacroConfig,
  type SlashMacro,
} from "../../lib/slash-macros";
import { useStore } from "../../state/store";
import type { DevConfigTab } from "../devconfig/DevConfigModal";

interface MacroDraft {
  id?: string;
  cmd: string;
  desc: string;
  defaultArgs: string;
  template: string;
}

export default function MacrosTab({
  configPathDraft,
  onChangeConfigPath,
  onOpenDevConfig,
}: {
  configPathDraft: string;
  onChangeConfigPath: (path: string) => void;
  onOpenDevConfig: (tab: DevConfigTab) => void;
}) {
  const state = useStore();
  const macroConfig = useMacroConfig();
  const [editing, setEditing] = useState<MacroDraft | null>(null);
  const [macroErr, setMacroErr] = useState("");

  function startNewMacro() {
    setMacroErr("");
    setEditing({
      cmd: "/",
      desc: "",
      defaultArgs: "",
      template: "请根据以下要求执行任务：\n{{args}}",
    });
  }

  function startEditMacro(m: SlashMacro) {
    setMacroErr("");
    setEditing({
      id: m.id,
      cmd: m.cmd,
      desc: m.desc,
      defaultArgs: m.defaultArgs ?? "",
      template: m.template,
    });
  }

  function saveDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const res = upsertMacro(editing);
    if (!res.ok) {
      setMacroErr(res.error);
      return;
    }
    setMacroErr("");
    setEditing(null);
  }

  async function handleDeleteMacro(m: SlashMacro) {
    const ok = await confirmDialog({
      title: "删除快捷指令",
      message: `确定删除快捷指令「${m.cmd}」？`,
      confirmText: "删除",
      danger: true,
    });
    if (ok) deleteMacro(m.id);
  }

  async function handleResetBuiltins() {
    const ok = await confirmDialog({
      title: "恢复内置指令默认模板",
      message: "将把 /cf、/github、/ssh 恢复为默认展开模板（自定义新增的指令会保留）。",
      confirmText: "恢复默认",
    });
    if (ok) resetBuiltinMacros();
  }

  const defaultHintPath = macroConfig.hostDefaultPath?.trim() || DEFAULT_DEV_CONFIG_PATH || "";
  const isUsingCustomPath = Boolean(configPathDraft.trim());

  return (
    <>
      <section className="settings-section">
        <div className="fld">凭据配置文件路径</div>
        <div className="row">
          <input
            className="text-input"
            value={configPathDraft}
            onChange={(e) => onChangeConfigPath(e.target.value)}
            onBlur={() => setMacroConfigPath(configPathDraft)}
            placeholder={
              defaultHintPath
              || "留空使用主机默认，如 C:\\Users\\user\\.config\\cc-web-dock\\dev.json 或 ~/.config/cc-web-dock/dev.json"
            }
          />
          <button type="button" className="btn" onClick={() => setMacroConfigPath(configPathDraft)}>
            保存路径
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!state.deviceOnline}
            onClick={() => { setMacroConfigPath(configPathDraft); onOpenDevConfig("cf"); }}
          >
            配置凭据
          </button>
        </div>
        <div className="muted settings-note macro-path-hint">
          {isUsingCustomPath ? (
            <>已自定义路径（清空并保存可恢复跟随主机默认路径）</>
          ) : defaultHintPath ? (
            <>当前使用主机默认路径：<code>{defaultHintPath}</code></>
          ) : (
            <>留空将自动使用主机默认路径（如 <code>{FALLBACK_DEV_CONFIG_PATH}</code>），打开「配置凭据」后自动同步实际路径</>
          )}
        </div>
      </section>

      <section className="settings-section">
        <div className="macro-head-row">
          <div className="fld" style={{ margin: 0 }}>已配置指令宏</div>
          <div className="macro-head-actions">
            <button type="button" className="btn mini-action" onClick={() => void handleResetBuiltins()}>
              恢复内置
            </button>
            <button type="button" className="btn btn-primary mini-action" onClick={startNewMacro}>
              ＋ 新增指令
            </button>
          </div>
        </div>

        {editing && (
          <form className="macro-editor" onSubmit={saveDraft}>
            <div className="macro-editor-grid">
              <input
                className="text-input"
                placeholder="命令名，如 /deploy"
                value={editing.cmd}
                onChange={(e) => setEditing({ ...editing, cmd: e.target.value })}
              />
              <input
                className="text-input"
                placeholder="简短说明"
                value={editing.desc}
                onChange={(e) => setEditing({ ...editing, desc: e.target.value })}
              />
            </div>
            <input
              className="text-input macro-editor-full"
              placeholder="未填参数时的默认内容（可选）"
              value={editing.defaultArgs}
              onChange={(e) => setEditing({ ...editing, defaultArgs: e.target.value })}
            />
            <textarea
              className="text-input macro-editor-textarea"
              rows={5}
              placeholder="展开模板，支持 {{args}}（用户输入参数）和 {{configPath}}（配置文件路径）"
              value={editing.template}
              onChange={(e) => setEditing({ ...editing, template: e.target.value })}
            />
            {macroErr && <div className="err-text">{macroErr}</div>}
            <div className="macro-editor-foot">
              <button type="button" className="btn mini-action" onClick={() => { setEditing(null); setMacroErr(""); }}>
                取消
              </button>
              <button type="submit" className="btn btn-primary mini-action">
                保存指令
              </button>
            </div>
          </form>
        )}

        <div className="macro-list">
          {macroConfig.macros.map((m) => (
            <div key={m.id} className={m.enabled ? "macro-card" : "macro-card disabled"}>
              <div className="macro-card-main">
                <div className="macro-card-top">
                  <span className="macro-card-cmd">{m.cmd}</span>
                  {m.builtin && <span className="badge">内置</span>}
                  <span className="macro-card-desc">{m.desc}</span>
                </div>
              </div>
              <div className="macro-card-ops">
                <label className="macro-toggle" title={m.enabled ? "已启用" : "已停用"}>
                  <input type="checkbox" checked={m.enabled} onChange={() => toggleMacroEnabled(m.id)} />
                </label>
                {(m.cmd === "/cf" || m.cmd === "/github" || m.cmd === "/ssh") && (
                  <button
                    type="button"
                    className="btn mini-action"
                    disabled={!state.deviceOnline}
                    onClick={() => {
                      setMacroConfigPath(configPathDraft);
                      onOpenDevConfig(m.cmd === "/cf" ? "cf" : m.cmd === "/github" ? "github" : "ssh");
                    }}
                  >
                    配置
                  </button>
                )}
                <button type="button" className="btn mini-action" onClick={() => startEditMacro(m)}>
                  编辑
                </button>
                <button type="button" className="btn btn-danger mini-action" onClick={() => void handleDeleteMacro(m)}>
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
