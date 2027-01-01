import type { AgentEngine } from "@claudedock/shared";
import { useStore } from "../state/store";

export default function EmptyWorkspace({
  onOpenMenu,
  onNewSession,
  onOpenFiles,
}: {
  onOpenMenu: () => void;
  onNewSession: (engine?: AgentEngine) => void;
  onOpenFiles: () => void;
}) {
  const state = useStore();
  const count = state.sessionOrder.length;

  return (
    <div className="empty-workspace">
      <header className="empty-mobile-head">
        <button type="button" className="icon-btn-sm" aria-label="打开会话列表" onClick={onOpenMenu}>☰</button>
        <span className="empty-mobile-title">CC-Web Dock</span>
        <button type="button" className="btn head-btn" disabled={!state.deviceOnline} onClick={onOpenFiles}>文件</button>
      </header>

      <div className="empty-center">
        <div className="empty-hero-icons">
          <img src="/gemini.svg" alt="agy" className="empty-hero-icon" />
          <img src="/claude.png" alt="Claude" className="empty-hero-icon" />
          <img src="/codex.svg" alt="Codex" className="empty-hero-icon" />
        </div>
        <h2 className="empty-title">准备开始新任务</h2>
        <p className="empty-desc">
          {state.deviceOnline
            ? `已连接至 ${state.device?.name ?? "工作主机"}${count > 0 ? ` · 当前有 ${count} 个进行中会话` : ""}`
            : `主机 ${state.device?.name ?? "工作主机"} 当前离线，可从左侧查看缓存会话`}
        </p>

        <div className="empty-actions">
          <button
            type="button"
            className="btn btn-primary empty-cta"
            disabled={!state.deviceOnline}
            onClick={() => onNewSession("agy")}
          >
            <img src="/gemini.svg" alt="" className="cta-icon" />
            新建 Antigravity (agy) 会话
          </button>
          <button
            type="button"
            className="btn empty-cta"
            disabled={!state.deviceOnline}
            onClick={() => onNewSession("claude")}
          >
            <img src="/claude.png" alt="" className="cta-icon" />
            新建 Claude Code 会话
          </button>
          <button
            type="button"
            className="btn empty-cta"
            disabled={!state.deviceOnline}
            onClick={() => onNewSession("codex")}
          >
            <img src="/codex.svg" alt="" className="cta-icon" />
            新建 Codex CLI 会话
          </button>
        </div>
      </div>
    </div>
  );
}
