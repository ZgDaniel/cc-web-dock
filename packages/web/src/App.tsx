import { useEffect, useRef, useState } from "react";
import type { AgentEngine } from "@claudedock/shared";
import { clearAuth, consumePairFragment, loadAuth, type AuthInfo } from "./lib/auth";
import { getBlockCache } from "./lib/block-cache";
import { isDesktopSiteMode } from "./lib/format";
import { HubClient } from "./lib/hub-client";
import { unsubscribePush } from "./lib/push";
import { navigate, parseRoute } from "./lib/router";
import { applyPrefs, loadPrefs } from "./lib/settings";
import { bindWorkspaceClient } from "./lib/session-meta";
import { fetchHubVersion, markAutoCheckDone, shouldRunDailyAutoCheck } from "./lib/updater";
import { SESSION_CACHE_KEY, parseSessionCache, serializeSessionCache, store, useStore } from "./state/store";
import EmptyWorkspace from "./components/EmptyWorkspace";
import AppDialog from "./components/AppDialog";
import FileDrawer from "./components/files/FileDrawer";
import NewSessionModal from "./components/session/NewSessionModal";
import PairingScreen from "./components/PairingScreen";
import SessionView from "./components/SessionView";
import SettingsModal from "./components/settings/SettingsModal";
import Sidebar from "./components/Sidebar";

let client: HubClient | null = null;
let authCache: AuthInfo | null = null;

export function getClient(): HubClient {
  if (!client) {
    client = new HubClient({ getAuth: () => authCache });
    bindWorkspaceClient(client);
  }
  return client;
}

/** 同步 iOS 键盘弹出时的可见视口高度 */
function useVisualViewportHeight(): void {
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    if (!vv) return;
    const apply = () => {
      root.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
      root.style.setProperty("--vvtop", `${Math.round(vv.offsetTop)}px`);
    };
    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    return () => {
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      root.style.removeProperty("--vvh");
      root.style.removeProperty("--vvtop");
    };
  }, []);
}

export default function App() {
  const state = useStore();
  const [route, setRoute] = useState(() => parseRoute(window.location.pathname));
  const [auth, setAuth] = useState<AuthInfo | null>(null);
  const [ready, setReady] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [newModalEngine, setNewModalEngine] = useState<AgentEngine | "open" | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [desktopSite, setDesktopSite] = useState(() => isDesktopSiteMode(window.innerWidth, window.screen?.width ?? 0));
  const swipeRef = useRef<{ x: number; y: number; blocked: boolean; startedOpen: boolean } | null>(null);
  const lastLocalWebCheckRef = useRef<number>(Date.now());
  const autoCheckDoneRef = useRef<boolean>(false);

  /** 判断触摸起点是否位于需要横向滑动的区域（代码块、表格、终端或输入框），避免手势冲突 */
  function isHorizontalScrollZone(target: EventTarget | null): boolean {
    let el = target instanceof HTMLElement ? target : null;
    while (el) {
      const tag = el.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "PRE" || tag === "TABLE") {
        return true;
      }
      if (el.classList.contains("terminal-pane") || el.classList.contains("term-screen")) {
        return true;
      }
      if (el.scrollWidth > el.clientWidth + 6) {
        const ox = window.getComputedStyle(el).overflowX;
        if (ox === "auto" || ox === "scroll") return true;
      }
      el = el.parentElement;
    }
    return false;
  }

  useVisualViewportHeight();

  useEffect(() => {
    const a = consumePairFragment();
    authCache = a;
    setAuth(a);
    applyPrefs(loadPrefs());

    const onPop = () => setRoute(parseRoute(window.location.pathname));
    window.addEventListener("popstate", onPop);

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (authCache) getClient().resumeCheck();
      const now = Date.now();
      if (now - lastLocalWebCheckRef.current >= 5 * 60 * 1000) {
        lastLocalWebCheckRef.current = now;
        void getClient().checkDeployedWebOnly();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);

    // 兜底补拉同源 /healthz 获取 Hub 版本（兼容未透传 authed.hubVersion 的旧版 Hub）
    void fetchHubVersion().then((ver) => {
      if (ver && !store.getSnapshot().hubVersion) {
        store.set({ hubVersion: ver });
      }
    });

    // 监听 PWA Service Worker 新版本安装与控制权切换（不强行打断会话，仅提示用户一键刷新）
    let swDisposed = false;
    let boundReg: ServiceWorkerRegistration | null = null;
    const swContainer = typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker
      : null;
    const hadController = Boolean(swContainer?.controller);
    const onSwUpdateFound = () => {
      const installing = boundReg?.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (!swDisposed && installing.state === "installed" && swContainer?.controller) {
          getClient().markSwReloadAvailable();
        }
      });
    };
    const onSwControllerChange = () => {
      if (!swDisposed && hadController) {
        getClient().markSwReloadAvailable();
      }
    };
    if (swContainer) {
      swContainer.addEventListener("controllerchange", onSwControllerChange);
      const bindRegistration = (reg: ServiceWorkerRegistration | undefined) => {
        if (swDisposed || !reg || boundReg === reg) return;
        boundReg = reg;
        if (reg.waiting && swContainer.controller) {
          getClient().markSwReloadAvailable();
        }
        reg.addEventListener("updatefound", onSwUpdateFound);
      };
      void swContainer.getRegistration().then((reg) => {
        if (reg) bindRegistration(reg);
        else void swContainer.ready.then(bindRegistration).catch(() => undefined);
      }).catch(() => undefined);
    }

    try {
      const sc = parseSessionCache(localStorage.getItem(SESSION_CACHE_KEY));
      if (sc) store.seedSessions(sc);
    } catch { /* ignore */ }

    void (async () => {
      const cache = getBlockCache();
      try {
        const all = await cache.loadAll();
        for (const [sid, blocks] of Object.entries(all)) store.seedBlocks(sid, blocks);
      } catch { /* ignore */ }
      setReady(true);
      if (a) getClient().connect();
    })();

    return () => {
      swDisposed = true;
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
      if (swContainer) swContainer.removeEventListener("controllerchange", onSwControllerChange);
      if (boundReg) boundReg.removeEventListener("updatefound", onSwUpdateFound);
    };
  }, []);

  // 认证连接建立后，每 24 小时延迟 3 秒执行一次静默更新检查（绝不弹窗打扰，仅点亮侧栏设置红点）
  useEffect(() => {
    if (!auth || state.conn !== "open" || !state.deviceId) return;
    if (autoCheckDoneRef.current || !shouldRunDailyAutoCheck()) return;
    const timer = setTimeout(() => {
      if (autoCheckDoneRef.current || !shouldRunDailyAutoCheck()) return;
      autoCheckDoneRef.current = true;
      markAutoCheckDone();
      lastLocalWebCheckRef.current = Date.now();
      void getClient().checkUpdate(false);
    }, 3000);
    return () => clearTimeout(timer);
  }, [auth, state.conn, state.deviceId]);

  // 兼容旧 /settings 路径：打开设置弹窗并回根路径
  useEffect(() => {
    if (route.name === "settings") {
      setSettingsOpen(true);
      navigate("/");
    }
  }, [route]);

  // 会话列表变化时保存摘要缓存
  useEffect(() => {
    if (!ready || !state.device) return;
    try { localStorage.setItem(SESSION_CACHE_KEY, serializeSessionCache(state)); } catch { /* ignore */ }
  }, [state.device, state.sessions, state.sessionOrder, ready]);

  // 块变化时落盘缓存
  useEffect(() => {
    if (!ready) return;
    const cache = getBlockCache();
    for (const [sid, blocks] of Object.entries(state.blocks)) void cache.save(sid, blocks).catch(() => undefined);
  }, [state.blocks, ready]);

  // 桌面端首次进入且在根路径时，自动选中第一个进行中会话（类似 cc-web 工作台）
  const activeSessionId = route.name === "session" ? route.sessionId : null;
  useEffect(() => {
    if (!ready || !auth || activeSessionId) return;
    if (typeof window !== "undefined" && window.innerWidth >= 860 && state.sessionOrder.length > 0) {
      const first = state.sessionOrder[0];
      if (first) navigate(`/s/${encodeURIComponent(first)}`);
    }
  }, [ready, auth, activeSessionId, state.sessionOrder]);

  function handlePaired(nextAuth: AuthInfo) {
    authCache = nextAuth;
    setAuth(nextAuth);
    store.set({ authError: null, lastError: null });
    getClient().connect();
  }

  function handleLogout() {
    void unsubscribePush(loadAuth());
    getClient().disconnect();
    clearAuth();
    try { localStorage.removeItem(SESSION_CACHE_KEY); } catch { /* ignore */ }
    try { void getBlockCache().clear().catch(() => undefined); } catch { /* ignore */ }
    authCache = null;
    setAuth(null);
    navigate("/");
  }

  if (!auth) {
    return <PairingScreen onPaired={handlePaired} />;
  }

  if (state.authError) {
    return (
      <PairingScreen
        error={state.authError}
        onPaired={handlePaired}
        onRetry={() => { store.set({ authError: null, lastError: null }); getClient().connect(); }}
        onReset={handleLogout}
      />
    );
  }

  const hasSession = activeSessionId !== null && (
    !!state.sessions[activeSessionId]
    || !!state.workspace?.sessions[activeSessionId]
    || (state.blocks[activeSessionId]?.length ?? 0) > 0
  );

  return (
    <div
      className="workspace-shell"
      onTouchStart={(e) => {
        if (window.innerWidth >= 860) { swipeRef.current = null; return; }
        const t = e.touches[0];
        if (!t) return;
        const blocked = !mobileMenuOpen && isHorizontalScrollZone(e.target);
        swipeRef.current = { x: t.clientX, y: t.clientY, blocked, startedOpen: mobileMenuOpen };
      }}
      onTouchCancel={() => { swipeRef.current = null; }}
      onTouchEnd={(e) => {
        const s = swipeRef.current;
        swipeRef.current = null;
        if (!s || s.blocked) return;
        const t = e.changedTouches[0];
        if (!t) return;
        const dx = t.clientX - s.x;
        const dy = t.clientY - s.y;
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);
        if (!s.startedOpen && dx > 52 && absX > absY * 1.35) {
          setMobileMenuOpen(true);
        } else if (s.startedOpen && dx < -44 && absX > absY * 1.2) {
          setMobileMenuOpen(false);
        }
      }}
    >
      {desktopSite && (
        <div className="desktop-site-banner" role="alert">
          <span>浏览器正以“桌面版网站”显示，文字会被整体缩小。请在浏览器菜单中取消勾选“桌面版网站”。</span>
          <button type="button" className="btn mini-action" onClick={() => setDesktopSite(false)}>知道了</button>
        </div>
      )}

      <Sidebar
        client={getClient()}
        activeSessionId={activeSessionId}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        onSelectSession={(id) => navigate(`/s/${encodeURIComponent(id)}`)}
        onNewSession={(eng) => setNewModalEngine(eng ?? "open")}
        onOpenFiles={() => setFilesOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <main
        className="workspace-main"
        onClickCapture={(e) => {
          if (mobileMenuOpen) {
            e.preventDefault();
            e.stopPropagation();
            setMobileMenuOpen(false);
          }
        }}
      >
        {hasSession && activeSessionId ? (
          <SessionView
            sessionId={activeSessionId}
            client={getClient()}
            onOpenMenu={() => setMobileMenuOpen(true)}
            onSessionClosed={() => navigate("/")}
          />
        ) : (
          <EmptyWorkspace
            onOpenMenu={() => setMobileMenuOpen(true)}
            onNewSession={(eng) => setNewModalEngine(eng ?? "open")}
            onOpenFiles={() => setFilesOpen(true)}
          />
        )}
      </main>

      {newModalEngine !== null && (
        <NewSessionModal
          client={getClient()}
          initialEngine={newModalEngine === "open" ? undefined : newModalEngine}
          onClose={() => setNewModalEngine(null)}
          onOpened={(sid) => {
            setNewModalEngine(null);
            setMobileMenuOpen(false);
            navigate(`/s/${encodeURIComponent(sid)}`);
          }}
        />
      )}

      {filesOpen && <FileDrawer client={getClient()} onClose={() => setFilesOpen(false)} />}

      {settingsOpen && (
        <SettingsModal
          client={getClient()}
          onClose={() => setSettingsOpen(false)}
          onLogout={handleLogout}
        />
      )}

      <AppDialog />
    </div>
  );
}
