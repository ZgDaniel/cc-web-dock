import { useCallback, useEffect, useRef, useState } from "react";
import type { ChannelId } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { newReqId } from "../../lib/hub-client";
import { confirmDialog } from "../../lib/dialog";
import { store, useStore } from "../../state/store";

export default function ChannelConfigModal({
  client,
  onClose,
}: {
  client: HubClient;
  onClose: () => void;
}) {
  const state = useStore();
  const channels = state.channels;
  const [tab, setTab] = useState<ChannelId>("feishu");
  const [loading, setLoading] = useState(!channels);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [copied, setCopied] = useState(false);

  const [fsAppId, setFsAppId] = useState(channels?.feishu.appId ?? "");
  const [fsSecret, setFsSecret] = useState("");
  const [tgToken, setTgToken] = useState("");
  const [tgProxy, setTgProxy] = useState(channels?.telegram.proxy ?? "");

  const [bindCode, setBindCode] = useState<{ code: string; ttlMinutes: number; expiresAt: number } | null>(null);
  const syncedInitRef = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(""), 2400);
  }, []);

  const refreshStatus = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    const r = await client.request({ type: "channel.status", v: 1, reqId: newReqId() });
    if (!silent) setLoading(false);
    if (!r.ok && !silent) setError(r.message ?? "读取通道状态失败");
  }, [client]);

  useEffect(() => {
    void refreshStatus(Boolean(channels));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!channels || syncedInitRef.current) return;
    syncedInitRef.current = true;
    setFsAppId(channels.feishu.appId);
    setTgProxy(channels.telegram.proxy);
  }, [channels]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // 展示绑定码期间每 4 秒静默刷新一次绑定状态，绑定成功后自动收起绑定码卡片
  const cur = channels ? channels[tab] : null;
  useEffect(() => {
    if (!bindCode || Date.now() >= bindCode.expiresAt) return;
    if (cur?.binding) {
      setBindCode(null);
      showToast(`${tab === "feishu" ? "飞书" : "Telegram"} 已绑定成功`);
      return;
    }
    const t = setInterval(() => {
      if (Date.now() >= bindCode.expiresAt) {
        setBindCode(null);
        return;
      }
      void refreshStatus(true);
    }, 4000);
    return () => clearInterval(t);
  }, [bindCode, cur?.binding, tab, refreshStatus, showToast]);

  async function requestBindCode() {
    setBusy(true);
    setError("");
    const reqId = newReqId();
    const r = await client.request({ type: "channel.bindcode", v: 1, reqId });
    setBusy(false);
    if (!r.ok) {
      setError(r.message ?? "生成绑定码失败");
      return;
    }
    const res = store.getSnapshot().channelBindCode;
    if (res && res.reqId === reqId) {
      setBindCode({ code: res.code, ttlMinutes: res.ttlMinutes, expiresAt: res.expiresAt });
    }
  }

  async function handleToggleEnabled(ch: ChannelId, nextEnabled: boolean) {
    setBusy(true);
    setError("");
    const r = await client.request({
      type: "channel.save",
      v: 1,
      reqId: newReqId(),
      channel: ch,
      enabled: nextEnabled,
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.message ?? "操作失败");
      return;
    }
    showToast(nextEnabled ? `已启用 ${ch === "feishu" ? "飞书" : "Telegram"} 通道` : `已停用 ${ch === "feishu" ? "飞书" : "Telegram"} 通道`);
  }

  async function handleUnbind(ch: ChannelId) {
    const label = ch === "feishu" ? "飞书" : "Telegram";
    const ok = await confirmDialog({
      title: `解除 ${label} 绑定`,
      message: `解除后，该 ${label} 账号将无法再控制当前设备，可随时重新生成绑定码绑定。`,
      confirmText: "确认解绑",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    const r = await client.request({ type: "channel.unbind", v: 1, reqId: newReqId(), channel: ch });
    setBusy(false);
    if (!r.ok) {
      setError(r.message ?? "解绑失败");
      return;
    }
    showToast(`已解除 ${label} 绑定`);
  }

  async function submitFeishu(e: React.FormEvent) {
    e.preventDefault();
    const appId = fsAppId.trim();
    const appSecret = fsSecret.trim();
    if (!appId) { setError("请填写飞书 App ID"); return; }
    if (!channels?.feishu.hasSecret && !appSecret) { setError("请填写飞书 App Secret"); return; }
    setBusy(true);
    setError("");
    const r = await client.request({
      type: "channel.save",
      v: 1,
      reqId: newReqId(),
      channel: "feishu",
      enabled: true,
      appId,
      ...(appSecret ? { appSecret } : {}),
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.message ?? "保存飞书配置失败");
      return;
    }
    setFsSecret("");
    showToast("飞书配置已保存并启用");
    if (!store.getSnapshot().channels?.feishu.binding) {
      await requestBindCode();
    }
  }

  async function submitTelegram(e: React.FormEvent) {
    e.preventDefault();
    const botToken = tgToken.trim();
    const proxy = tgProxy.trim();
    if (!channels?.telegram.hasToken && !botToken) { setError("请填写 Telegram Bot Token"); return; }
    setBusy(true);
    setError("");
    const r = await client.request({
      type: "channel.save",
      v: 1,
      reqId: newReqId(),
      channel: "telegram",
      enabled: true,
      ...(botToken ? { botToken } : {}),
      proxy,
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.message ?? "保存 Telegram 配置失败");
      return;
    }
    setTgToken("");
    showToast("Telegram 配置已保存并启用");
    if (!store.getSnapshot().channels?.telegram.binding) {
      await requestBindCode();
    }
  }

  function copyBindCmd(code: string) {
    void navigator.clipboard?.writeText(`/bind ${code}`).then(() => {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
    }).catch(() => undefined);
  }

  const activeBindCode = bindCode && Date.now() < bindCode.expiresAt ? bindCode : null;

  return (
    <div className="modal-backdrop devcfg-backdrop" onClick={onClose}>
      <div className="modal-panel settings-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="飞书 / Telegram 通道配置">
        <div className="modal-head">
          <h2>飞书 / Telegram 通道</h2>
          <div className="row" style={{ margin: 0 }}>
            <button type="button" className="btn mini-action" disabled={loading || busy} onClick={() => void refreshStatus(false)}>
              刷新
            </button>
            <button type="button" className="icon-btn-sm" aria-label="关闭" onClick={onClose}>✕</button>
          </div>
        </div>

        <div className="settings-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "feishu"}
            className={tab === "feishu" ? "settings-tab active" : "settings-tab"}
            onClick={() => { setTab("feishu"); setError(""); }}
          >
            飞书{channels?.feishu.running ? " · 运行中" : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "telegram"}
            className={tab === "telegram" ? "settings-tab active" : "settings-tab"}
            onClick={() => { setTab("telegram"); setError(""); }}
          >
            Telegram{channels?.telegram.running ? " · 运行中" : ""}
          </button>
        </div>

        <div className="modal-body">
          {toast && <div className="devcfg-toast" role="status">✓ {toast}</div>}
          {error && <div className="err-text" style={{ marginBottom: 8 }}>{error}</div>}

          {loading && !channels ? (
            <div className="prof-empty">正在读取通道状态…</div>
          ) : !channels || !cur ? (
            <div className="prof-empty">
              <p>暂未获取到通道状态</p>
              <button type="button" className="btn mini-action" onClick={() => void refreshStatus(false)}>重试</button>
            </div>
          ) : (
            <div className="devcfg-panel">
              <div className="devcfg-token-card">
                <div className="devcfg-token-head">
                  <div className="channel-badges">
                    <span className={`badge ${cur.running ? "badge-claude" : ""}`}>
                      {cur.running ? "运行中" : cur.enabled ? "连接中" : cur.configured ? "已停用" : "未配置"}
                    </span>
                    <span className={`badge ${cur.binding ? "badge-agy" : ""}`}>
                      {cur.binding ? `已绑定${cur.binding.userName ? ` · ${cur.binding.userName}` : ""}` : "未绑定账号"}
                    </span>
                  </div>
                  <div className="prof-card-actions">
                    {cur.configured && (
                      <button
                        type="button"
                        className="btn mini-action"
                        disabled={busy || !state.deviceOnline}
                        onClick={() => void handleToggleEnabled(tab, !cur.enabled)}
                      >
                        {cur.enabled ? "停用" : "启用"}
                      </button>
                    )}
                    {cur.configured && cur.enabled && (
                      <button
                        type="button"
                        className="btn btn-primary mini-action"
                        disabled={busy || !state.deviceOnline}
                        onClick={() => void requestBindCode()}
                      >
                        生成绑定码
                      </button>
                    )}
                    {cur.binding && (
                      <button
                        type="button"
                        className="btn btn-danger mini-action"
                        disabled={busy || !state.deviceOnline}
                        onClick={() => void handleUnbind(tab)}
                      >
                        解绑
                      </button>
                    )}
                  </div>
                </div>

                {activeBindCode && (
                  <div className="channel-bind-box">
                    <div className="channel-bind-row">
                      <code className="channel-bind-cmd">/bind {activeBindCode.code}</code>
                      <button
                        type="button"
                        className="btn btn-primary mini-action"
                        onClick={() => copyBindCmd(activeBindCode.code)}
                      >
                        {copied ? "已复制 ✓" : "复制指令"}
                      </button>
                    </div>
                    <div className="muted channel-bind-hint">
                      在{tab === "feishu" ? "飞书" : " Telegram "}给机器人发送上方指令完成绑定（{activeBindCode.ttlMinutes} 分钟内有效，单次使用）。
                    </div>
                  </div>
                )}
              </div>

              {tab === "feishu" ? (
                <form className="prof-form-view" onSubmit={(e) => void submitFeishu(e)}>
                  <div className="prof-field">
                    <label className="prof-label">App ID</label>
                    <input
                      className="text-input"
                      placeholder="cli_..."
                      value={fsAppId}
                      onChange={(e) => setFsAppId(e.target.value)}
                    />
                  </div>
                  <div className="prof-field">
                    <label className="prof-label">App Secret</label>
                    <input
                      className="text-input"
                      type="password"
                      autoComplete="off"
                      placeholder={channels.feishu.hasSecret ? `留空保持原密钥（${channels.feishu.secretHint}）` : "输入飞书应用 App Secret"}
                      value={fsSecret}
                      onChange={(e) => setFsSecret(e.target.value)}
                    />
                  </div>
                  <div className="prof-form-foot">
                    <button type="submit" className="btn btn-primary" disabled={busy || !state.deviceOnline}>
                      {busy ? "保存中…" : channels.feishu.enabled ? "保存更新" : "保存并启用"}
                    </button>
                  </div>
                </form>
              ) : (
                <form className="prof-form-view" onSubmit={(e) => void submitTelegram(e)}>
                  <div className="prof-field">
                    <label className="prof-label">Bot Token</label>
                    <input
                      className="text-input"
                      type="password"
                      autoComplete="off"
                      placeholder={channels.telegram.hasToken ? `留空保持原令牌（${channels.telegram.tokenHint}）` : "123456789:AA..."}
                      value={tgToken}
                      onChange={(e) => setTgToken(e.target.value)}
                    />
                  </div>
                  <div className="prof-field">
                    <label className="prof-label">代理地址（可选）</label>
                    <input
                      className="text-input"
                      placeholder="http://127.0.0.1:7890 或 socks5://..."
                      value={tgProxy}
                      onChange={(e) => setTgProxy(e.target.value)}
                    />
                  </div>
                  <div className="prof-form-foot">
                    <button type="submit" className="btn btn-primary" disabled={busy || !state.deviceOnline}>
                      {busy ? "保存中…" : channels.telegram.enabled ? "保存更新" : "保存并启用"}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
