import { useState } from "react";
import { APP_VERSION } from "@claudedock/shared";
import { parsePairInput, saveAuth, type AuthInfo } from "../lib/auth";

export default function PairingScreen({
  error,
  onPaired,
  onRetry,
  onReset,
}: {
  error?: string | null;
  onPaired: (auth: AuthInfo) => void;
  onRetry?: () => void;
  onReset?: () => void;
}) {
  const [rawUrl, setRawUrl] = useState("");
  const [parseErr, setParseErr] = useState("");

  function submitLink(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parsePairInput(rawUrl);
    if (!parsed) {
      setParseErr("未能识别配对参数，请粘贴完整的配对链接（包含 #t=...&k=...）");
      return;
    }
    setParseErr("");
    saveAuth(parsed);
    onPaired(parsed);
  }

  return (
    <main className="pair-overlay">
      <div className="pair-card">
        <div className="pair-brand-row">
          <img src="/gemini.svg" alt="" className="pair-logo" />
          <div>
            <h1 className="pair-title">CC-Web Dock</h1>
            <p className="pair-sub">远程工作台 · v{APP_VERSION}</p>
          </div>
        </div>

        {error ? (
          <div className="pair-error-box" role="alert">
            <div className="pair-error-title">配对连接失效</div>
            <div className="pair-error-desc">原因：{error}</div>
            <div className="pair-btn-row">
              {onRetry && (
                <button type="button" className="btn btn-primary" onClick={onRetry}>
                  重新连接（保留配对）
                </button>
              )}
              {onReset && (
                <button type="button" className="btn" onClick={onReset}>
                  清除并重新配对
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <p className="pair-hint">
              在电脑或服务器运行 <code>claudedock pair</code> 获取配对链接或二维码，粘贴下方完成绑定。
            </p>
            <form className="pair-form" onSubmit={submitLink}>
              <input
                type="password"
                className="text-input pair-input"
                placeholder="粘贴配对链接（https://.../#t=...&k=...）"
                value={rawUrl}
                onChange={(e) => { setRawUrl(e.target.value); if (parseErr) setParseErr(""); }}
                autoComplete="off"
                spellCheck={false}
              />
              {parseErr && <div className="err-text pair-form-err">{parseErr}</div>}
              <button type="submit" className="btn btn-primary btn-block">
                立即配对进入工作台
              </button>
            </form>
          </>
        )}
      </div>
    </main>
  );
}
