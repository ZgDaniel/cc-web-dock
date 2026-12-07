import { useEffect, useRef, useState } from "react";
import type { ChannelsStatusView, UpdateStatus } from "@claudedock/shared";
import { loadAuth } from "../../lib/auth";
import { confirmDialog } from "../../lib/dialog";
import type { HubClient } from "../../lib/hub-client";
import { isPushSubscribed, subscribePush, unsubscribePush } from "../../lib/push";
import { THEME_OPTIONS, updatePrefs, usePrefs, type FontSize } from "../../lib/settings";
import {
  applyWebReload,
  buildServerUpdateCommand,
  computeUpdateSummary,
  isSafeHttpUrl,
} from "../../lib/updater";
import { useStore } from "../../state/store";

const UPDATE_STAGE_LABEL: Partial<Record<UpdateStatus, string>> = {
  checking: "校验版本中",
  downloading: "下载中",
  verifying: "校验中",
  installing: "安装中",
  restarting: "重启重连中",
};

function formatChannelsSummary(ch: ChannelsStatusView | null): string {
  if (!ch) return "飞书与 Telegram 机器人接入";
  const parts: string[] = [];
  if (ch.feishu.enabled) {
    parts.push(ch.feishu.binding ? `飞书已绑定${ch.feishu.binding.userName ? `（${ch.feishu.binding.userName}）` : ""}` : "飞书待绑定");
  }
  if (ch.telegram.enabled) {
    parts.push(ch.telegram.binding ? `Telegram 已绑定${ch.telegram.binding.userName ? `（${ch.telegram.binding.userName}）` : ""}` : "Telegram 待绑定");
  }
  if (parts.length > 0) return parts.join(" · ");
  if (ch.feishu.configured || ch.telegram.configured) return "已配置（未启用）";
  return "未启用";
}

function formatCheckedAt(ts: number | null): string | null {
  if (!ts || !Number.isFinite(ts)) return null;
  const diff = Date.now() - ts;
  if (diff >= 0 && diff < 30_000) return "刚刚检查";
  try {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `检查于 ${hh}:${mm}`;
  } catch {
    return null;
  }
}

function formatPublishedDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 回退 textarea 复制 */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export default function GeneralTab({
  client,
  onClose,
  onLogout,
  onOpenChannels,
}: {
  client: HubClient;
  onClose: () => void;
  onLogout: () => void;
  onOpenChannels: () => void;
}) {
  const prefs = usePrefs();
  const state = useStore();
  const [pushOn, setPushOn] = useState(false);
  const [pushMsg, setPushMsg] = useState("");
  const [pushBusy, setPushBusy] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [confirmApplyOpen, setConfirmApplyOpen] = useState(false);
  const [cmdCopied, setCmdCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const update = state.update;
  const summary = computeUpdateSummary({
    webVersion: update.webVersion,
    hubVersion: state.hubVersion,
    agentVersion: state.device?.agentVersion ?? null,
    latestVersion: update.latestVersion,
    webReloadAvailable: update.webReloadAvailable,
  });
  const isApplying =
    update.applyingAgent
    || update.status === "downloading"
    || update.status === "verifying"
    || update.status === "installing"
    || update.status === "restarting";

  useEffect(() => {
    void isPushSubscribed().then(setPushOn);
  }, []);

  useEffect(() => {
    if (isApplying || !summary.hasAgentUpdate || !state.deviceOnline) {
      setConfirmApplyOpen(false);
    }
  }, [isApplying, summary.hasAgentUpdate, state.deviceOnline]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  async function togglePush() {
    const auth = loadAuth();
    if (!auth) { setPushMsg("未配对，无法开启通知"); return; }
    setPushBusy(true);
    if (pushOn) {
      await unsubscribePush(auth);
      setPushOn(false);
      setPushMsg("浏览器推送已关闭");
    } else {
      const r = await subscribePush(auth);
      setPushOn(r.ok);
      setPushMsg(r.message);
    }
    setPushBusy(false);
  }

  async function handleCopyServerCmd() {
    const ok = await copyText(buildServerUpdateCommand(update.repo));
    if (!ok) return;
    setCmdCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCmdCopied(false), 2000);
  }

  const compLabels: string[] = [];
  if (summary.hasWebUpdate) compLabels.push("前端");
  if (summary.hasHubUpdate) compLabels.push("Hub");
  if (summary.hasAgentUpdate) compLabels.push("Agent");

  const checkedLabel = formatCheckedAt(update.checkedAt);
  const publishedLabel = formatPublishedDate(update.publishedAt);
  const noteLines = update.notes?.trim() ? update.notes.trim().split(/\r?\n/) : [];
  const canSelfUpdateAgent = summary.hasAgentUpdate && state.deviceOnline && state.device?.canSelfUpdate === true;
  const showSourceModeHint = summary.hasAgentUpdate && state.deviceOnline && state.device?.canSelfUpdate === false;
  const showServerUpdateCmd = summary.hasHubUpdate || summary.hasWebUpdate;
  const safeReleaseUrl = isSafeHttpUrl(update.releaseUrl) ? update.releaseUrl! : null;

  return (
    <>
      <section className="settings-section">
        <div className="fld">界面主题</div>
        <div className="theme-grid">
          {THEME_OPTIONS.map((t) => {
            const active = prefs.theme === t.id;
            return (
              <button
                key={t.id}
                type="button"
                className={active ? "theme-card active" : "theme-card"}
                onClick={() => updatePrefs({ theme: t.id })}
              >
                <div className="theme-swatches">
                  {t.swatches.map((color, idx) => (
                    <span key={idx} className="theme-swatch" style={{ background: color }} />
                  ))}
                </div>
                <div className="theme-card-name">{t.name}</div>
                <div className="theme-card-sub">{t.subtitle}</div>
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-section">
        <div className="fld">正文字号</div>
        <div className="seg-row">
          {([
            { id: "small", label: "紧凑" },
            { id: "medium", label: "标准" },
            { id: "large", label: "舒适" },
          ] as Array<{ id: FontSize; label: string }>).map((f) => (
            <button
              key={f.id}
              type="button"
              className={prefs.fontSize === f.id ? "btn btn-primary seg-btn" : "btn seg-btn"}
              onClick={() => updatePrefs({ fontSize: f.id })}
            >
              {f.label}
            </button>
          ))}
        </div>
      </section>

      <section className="settings-section">
        <div className="fld">输入与上传</div>
        <label className="switch-row">
          <div className="switch-text">
            <div className="switch-title">手机端回车换行</div>
            <div className="switch-desc">手机键盘回车仅换行，点击发送提交</div>
          </div>
          <input
            type="checkbox"
            checked={prefs.mobileEnterNewline}
            onChange={(e) => updatePrefs({ mobileEnterNewline: e.target.checked })}
          />
        </label>
        <label className="switch-row">
          <div className="switch-text">
            <div className="switch-title">图片上传前自动压缩</div>
            <div className="switch-desc">大图上传前自动压缩，传输更快</div>
          </div>
          <input
            type="checkbox"
            checked={prefs.compressImages}
            onChange={(e) => updatePrefs({ compressImages: e.target.checked })}
          />
        </label>
      </section>

      <section className="settings-section">
        <div className="fld">通知与设备连接</div>
        <div className="settings-info-row">
          <div>
            <div className="switch-title">浏览器后台推送</div>
            <div className="switch-desc">任务完成或等待审批时发送提醒</div>
          </div>
          <button
            type="button"
            className={pushOn ? "btn btn-primary" : "btn"}
            role="switch"
            aria-checked={pushOn}
            disabled={pushBusy}
            onClick={() => void togglePush()}
          >
            {pushOn ? "已开启" : "未开启"}
          </button>
        </div>
        {pushMsg && <div className="muted settings-note">{pushMsg}</div>}
        <div className="settings-info-row settings-info-row-gap">
          <div>
            <div className="switch-title">飞书 / Telegram 通道</div>
            <div className="switch-desc">{formatChannelsSummary(state.channels)}</div>
          </div>
          <button
            type="button"
            className="btn"
            disabled={!state.deviceOnline}
            onClick={onOpenChannels}
          >
            配置
          </button>
        </div>
      </section>

      <section className="settings-section settings-footer-card">
        <div className="update-card">
          <div className="update-head">
            <div className="update-head-main">
              <div className="fld update-card-title">版本与更新</div>
              <div className="update-host-meta">
                <span className={`update-host-dot ${state.deviceOnline ? "online" : "offline"}`} aria-hidden="true" />
                <span className="update-host-name">
                  主机：{state.device?.name ?? "未连接"}（{state.deviceOnline ? "在线" : "离线"}）
                </span>
              </div>
            </div>
            <button
              type="button"
              className="btn mini-action update-check-btn"
              disabled={update.checking || isApplying}
              onClick={() => {
                setConfirmApplyOpen(false);
                void client.checkUpdate(true);
              }}
            >
              {update.checking ? "检查中…" : "检查更新"}
            </button>
          </div>

          <div className="update-ver-grid" aria-label="组件版本信息">
            <div className={`update-ver-pill${summary.hasWebUpdate || update.webReloadAvailable ? " has-new" : ""}`}>
              <span className="update-ver-label">前端</span>
              <span className="update-ver-val">v{update.webVersion}</span>
            </div>
            <div className={`update-ver-pill${summary.hasHubUpdate ? " has-new" : ""}`}>
              <span className="update-ver-label">Hub</span>
              <span className="update-ver-val">{state.hubVersion ? `v${state.hubVersion}` : "未上报"}</span>
            </div>
            <div className={`update-ver-pill${summary.hasAgentUpdate ? " has-new" : ""}${!state.deviceOnline ? " is-offline" : ""}`}>
              <span className="update-ver-label">Agent</span>
              <span className="update-ver-val">
                {state.device?.agentVersion
                  ? `v${state.device.agentVersion}`
                  : (state.deviceOnline ? "未上报" : "离线")}
              </span>
            </div>
          </div>

          {update.webReloadAvailable && (
            <div className="update-box update-box-reload" role="status">
              <div className="update-reload-text">
                服务器已部署新版前端{update.deployedWebVersion ? `（v${update.deployedWebVersion}）` : ""}，刷新页面立即生效
              </div>
              <button
                type="button"
                className="btn btn-primary mini-action update-reload-btn"
                onClick={() => void applyWebReload()}
              >
                立即刷新
              </button>
            </div>
          )}

          {isApplying && (
            <div className="update-box update-box-progress" role="status">
              <div className="update-progress-head">
                <span className="update-stage-pill">{UPDATE_STAGE_LABEL[update.status] ?? "升级中"}</span>
                <span className="update-progress-msg">
                  {update.message ?? "正在升级本机 Agent，请稍候…"}
                </span>
              </div>
            </div>
          )}

          {!isApplying && update.status === "error" && (update.error || update.rolledBack) && (
            <div
              className={`update-box ${update.rolledBack ? "update-box-warn" : "update-box-error"}`}
              role="alert"
            >
              {update.rolledBack ? (
                <>
                  <div className="update-box-title">更新未生效，已自动回滚至原版本，服务正常运行</div>
                  {update.error && <div className="update-box-sub">{update.error}</div>}
                </>
              ) : (
                <div className="update-box-sub">{update.error}</div>
              )}
            </div>
          )}

          {!isApplying && update.status === "done" && update.message && (
            <div className="update-box update-box-ok" role="status">
              <div className="update-ok-row">
                <span>{update.message}</span>
                {checkedLabel && <span className="update-time">{checkedLabel}</span>}
              </div>
            </div>
          )}

          {!isApplying && summary.hasAnyRemoteUpdate && update.latestVersion && (
            <div className="update-box update-box-available">
              <div className="update-avail-head">
                <div className="update-avail-title-wrap">
                  <span className="update-box-title">发现新版本 v{update.latestVersion}</span>
                  {update.required && <span className="update-badge-required">重要更新</span>}
                </div>
                {publishedLabel && <span className="update-time">{publishedLabel}</span>}
              </div>

              {compLabels.length > 0 && (
                <div className="update-comp-line">{compLabels.join(" / ")} 可更新</div>
              )}

              {noteLines.length > 0 && (
                <div className="update-notes-wrap">
                  <button
                    type="button"
                    className="update-notes-toggle"
                    aria-expanded={notesOpen}
                    onClick={() => setNotesOpen((v) => !v)}
                  >
                    {notesOpen ? "收起更新说明 ▴" : "查看更新说明 ▾"}
                  </button>
                  {notesOpen && (
                    <div className="update-notes-box">
                      {noteLines.map((line, idx) => (
                        <div key={idx} className={line.trim() ? "update-note-line" : "update-note-spacer"}>
                          {line || " "}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {showSourceModeHint && (
                <div className="update-dev-hint">
                  源码运行模式暂不支持原地替换，请通过构建脚本更新
                </div>
              )}

              {confirmApplyOpen && canSelfUpdateAgent && (
                <div className="update-confirm-bar">
                  <div className="update-confirm-text">
                    确认升级本机 Agent？Windows 与 Linux 发行版均具备冒烟预检、备份与启动失败自动回滚保护，升级期间活跃对话不断线
                  </div>
                  <div className="update-confirm-actions">
                    <button
                      type="button"
                      className="btn btn-primary mini-action"
                      onClick={() => {
                        setConfirmApplyOpen(false);
                        void client.applyAgentUpdate();
                      }}
                    >
                      确认升级
                    </button>
                    <button
                      type="button"
                      className="btn mini-action"
                      onClick={() => setConfirmApplyOpen(false)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}

              {(canSelfUpdateAgent || showServerUpdateCmd || safeReleaseUrl) && (
                <div className="update-actions">
                  {canSelfUpdateAgent && (
                    <button
                      type="button"
                      className="btn btn-primary mini-action"
                      disabled={isApplying || confirmApplyOpen}
                      onClick={() => setConfirmApplyOpen(true)}
                    >
                      一键升级 Agent
                    </button>
                  )}
                  {showServerUpdateCmd && (
                    <button
                      type="button"
                      className="btn mini-action"
                      title="仅适用于 Linux Hub 服务端（bash），Windows 请勿在 PowerShell 中直接执行"
                      onClick={() => void handleCopyServerCmd()}
                    >
                      {cmdCopied ? "已复制" : "复制 Linux 服务端更新命令"}
                    </button>
                  )}
                  {safeReleaseUrl && (
                    <a
                      className="btn mini-action update-link-btn"
                      href={safeReleaseUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      查看发布页
                    </a>
                  )}
                </div>
              )}

              {showServerUpdateCmd && (
                <div className="update-dev-hint">
                  一键更新脚本适用于 Linux Hub 服务端（bash），请勿在 Windows PowerShell 中直接执行
                </div>
              )}
            </div>
          )}

          {!isApplying
            && !summary.hasAnyRemoteUpdate
            && update.checkedAt !== null
            && update.status !== "error"
            && update.status !== "done" && (
              <div className="update-box update-box-ok" role="status">
                <div className="update-ok-row">
                  <span>当前已是最新版本 v{update.latestVersion ?? update.webVersion}</span>
                  {checkedLabel && <span className="update-time">{checkedLabel}</span>}
                </div>
              </div>
          )}
        </div>

        <button
          type="button"
          className="btn btn-danger btn-block"
          onClick={() => {
            void confirmDialog({
              title: "清除配对并退出",
              message: "清除后本机浏览器将退出登录，并清空离线缓存。后续需重新扫码或粘贴配对链接进入。",
              confirmText: "确认退出",
              danger: true,
            }).then((ok) => {
              if (ok) {
                onClose();
                onLogout();
              }
            });
          }}
        >
          清除配对并退出
        </button>
      </section>
    </>
  );
}
