import { describe, expect, test } from "bun:test";
import { APP_VERSION, DEFAULT_UPDATE_REPO, type AgentMsg } from "@claudedock/shared";
import {
  DAILY_AUTO_CHECK_MS,
  UPDATE_AUTO_CHECK_KEY,
  buildServerUpdateCommand,
  checkDeployedWebUpdate,
  checkRemoteReleaseFallback,
  computeUpdateSummary,
  fetchHubVersion,
  getDefaultUpdateRepo,
  isSafeHttpUrl,
  markAutoCheckDone,
  shouldRunDailyAutoCheck,
} from "../src/lib/updater";
import { WebStore, applyAgentMsg, hasUpdateIndicator, initialState, initialUpdateState } from "../src/state/store";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createMemoryStorage(): Pick<Storage, "getItem" | "setItem"> & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
  };
}

describe("checkDeployedWebUpdate & fetchHubVersion", () => {
  test("dev 模式直接跳过请求并安静返回 webReloadAvailable=false", async () => {
    let called = 0;
    const fetchFn = (async () => {
      called += 1;
      return jsonResponse({ version: "9.9.9", buildId: "9.9.9-20261207-abc" });
    }) as unknown as typeof fetch;

    const res = await checkDeployedWebUpdate({
      currentVersion: "1.0.0",
      currentBuildId: "dev",
      fetchFn,
      triggerSwUpdate: false,
    });
    expect(res).toEqual({ webReloadAvailable: false });
    expect(called).toBe(0);
  });

  test("同 buildId 且同版本时不提示刷新", async () => {
    let requestedUrl = "";
    const fetchFn = (async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return jsonResponse({
        version: "1.0.0",
        buildId: "1.0.0-20261207120000-afbbcfb",
        builtAt: "2026-12-07T12:00:00.000Z",
      });
    }) as unknown as typeof fetch;

    const res = await checkDeployedWebUpdate({
      currentVersion: "1.0.0",
      currentBuildId: "1.0.0-20261207120000-afbbcfb",
      fetchFn,
      now: () => 1700000000000,
      triggerSwUpdate: false,
    });
    expect(requestedUrl).toBe("/version.json?t=1700000000000");
    expect(res.webReloadAvailable).toBe(false);
    expect(res.deployedBuildId).toBe("1.0.0-20261207120000-afbbcfb");
  });

  test("不同 buildId 时触发待刷新标记并带回已部署版本信息", async () => {
    const fetchFn = (async () => jsonResponse({
      version: "1.0.1",
      buildId: "1.0.1-20261207150000-1234567",
      builtAt: "2026-12-07T15:00:00.000Z",
    })) as unknown as typeof fetch;

    const res = await checkDeployedWebUpdate({
      currentVersion: "1.0.0",
      currentBuildId: "1.0.0-20261207120000-afbbcfb",
      fetchFn,
      triggerSwUpdate: false,
    });
    expect(res.webReloadAvailable).toBe(true);
    expect(res.deployedVersion).toBe("1.0.1");
    expect(res.deployedBuildId).toBe("1.0.1-20261207150000-1234567");
  });

  test("404 或网络异常时静默返回 false 不抛错", async () => {
    const notFoundFetch = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
    const res404 = await checkDeployedWebUpdate({
      currentVersion: "1.0.0",
      currentBuildId: "1.0.0-20261207120000-afbbcfb",
      fetchFn: notFoundFetch,
      triggerSwUpdate: false,
    });
    expect(res404).toEqual({ webReloadAvailable: false });

    const errFetch = (async () => { throw new Error("network down"); }) as unknown as typeof fetch;
    const resErr = await checkDeployedWebUpdate({
      currentVersion: "1.0.0",
      currentBuildId: "1.0.0-20261207120000-afbbcfb",
      fetchFn: errFetch,
      triggerSwUpdate: false,
    });
    expect(resErr).toEqual({ webReloadAvailable: false });
  });

  test("fetchHubVersion 解析 /healthz 并兼容异常响应", async () => {
    const okFetch = (async () => jsonResponse({ ok: true, version: "v1.2.0" })) as unknown as typeof fetch;
    expect(await fetchHubVersion({ fetchFn: okFetch })).toBe("1.2.0");

    const badFetch = (async () => new Response("err", { status: 500 })) as unknown as typeof fetch;
    expect(await fetchHubVersion({ fetchFn: badFetch })).toBeNull();
  });
});

describe("checkRemoteReleaseFallback 三级降级", () => {
  test("携带 accessToken 时优先请求同源 Hub /updates/ 并跳过 GitHub", async () => {
    const calls: Array<{ url: string; auth?: string | null }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get("Authorization") });
      return jsonResponse({
        schema: 1,
        kind: "core",
        version: "1.2.0",
        required: true,
        releaseUrl: "https://github.com/ZgDaniel/cc-web-dock/releases/tag/v1.2.0",
        publishedAt: "2026-12-08T10:00:00Z",
        notes: "- 新增在线更新闭环",
      });
    }) as unknown as typeof fetch;

    const res = await checkRemoteReleaseFallback({
      repo: "ZgDaniel/cc-web-dock",
      accessToken: "browser-token-123",
      fetchFn,
      now: () => 123456,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/updates/ZgDaniel/cc-web-dock/latest.json");
    expect(calls[0]?.auth).toBe("Bearer browser-token-123");
    expect(res).toEqual({
      ok: true,
      repo: "ZgDaniel/cc-web-dock",
      source: "hub",
      latestVersion: "1.2.0",
      required: true,
      releaseUrl: "https://github.com/ZgDaniel/cc-web-dock/releases/tag/v1.2.0",
      publishedAt: "2026-12-08T10:00:00Z",
      notes: "- 新增在线更新闭环",
      checkedAt: 123456,
    });
  });

  test("Hub 返回 502 时平滑降级至 GitHub latest.json 且拒绝不安全外链协议", async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith("/updates/")) return jsonResponse({ error: "upstream_failed" }, 502);
      if (url.includes("/releases/latest/download/latest.json")) {
        return jsonResponse({
          version: "v1.3.0",
          releaseUrl: "javascript:alert(1)",
          notes: "修复若干问题",
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const res = await checkRemoteReleaseFallback({
      repo: "ZgDaniel/cc-web-dock",
      accessToken: "tok",
      fetchFn,
      now: () => 2000,
    });

    expect(urls).toEqual([
      "/updates/ZgDaniel/cc-web-dock/latest.json",
      "https://github.com/ZgDaniel/cc-web-dock/releases/latest/download/latest.json",
    ]);
    expect(res.ok).toBe(true);
    expect(res.source).toBe("github-manifest");
    expect(res.latestVersion).toBe("1.3.0");
    expect(res.releaseUrl).toBe("https://github.com/ZgDaniel/cc-web-dock/releases/tag/v1.3.0");
    expect(isSafeHttpUrl(res.releaseUrl)).toBe(true);
  });

  test("前两者 404 时降级至 GitHub Releases API 提取 tag_name/body/html_url/published_at", async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith("/updates/") || url.includes("/download/latest.json")) {
        return new Response("not found", { status: 404 });
      }
      if (url === "https://api.github.com/repos/ZgDaniel/cc-web-dock/releases/latest") {
        return jsonResponse({
          tag_name: "v1.4.2",
          body: "第一行说明\n第二行说明",
          html_url: "https://github.com/ZgDaniel/cc-web-dock/releases/tag/v1.4.2",
          published_at: "2026-12-09T08:00:00Z",
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const res = await checkRemoteReleaseFallback({
      repo: "ZgDaniel/cc-web-dock",
      accessToken: "tok",
      fetchFn,
      now: () => 3000,
    });

    expect(urls).toHaveLength(3);
    expect(res).toEqual({
      ok: true,
      repo: "ZgDaniel/cc-web-dock",
      source: "github-api",
      latestVersion: "1.4.2",
      required: false,
      releaseUrl: "https://github.com/ZgDaniel/cc-web-dock/releases/tag/v1.4.2",
      publishedAt: "2026-12-09T08:00:00Z",
      notes: "第一行说明\n第二行说明",
      checkedAt: 3000,
    });
  });

  test("三级全部 404 时返回结构化友好提示", async () => {
    const fetchFn = (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
    const res = await checkRemoteReleaseFallback({
      repo: "ZgDaniel/cc-web-dock",
      accessToken: "tok",
      fetchFn,
      now: () => 4000,
    });

    expect(res.ok).toBe(false);
    expect(res.error).toBe("仓库暂未发布正式版本");
  });

  test("请求超时时返回明确网络超时提示", async () => {
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }) as unknown as typeof fetch;

    const res = await checkRemoteReleaseFallback({
      repo: "ZgDaniel/cc-web-dock",
      fetchFn,
      timeoutMs: 25,
      now: () => 5000,
    });

    expect(res.ok).toBe(false);
    expect(res.error).toBe("检查超时，请检查网络连接");
  });
});

describe("computeUpdateSummary、24h 节流与工具函数", () => {
  test("三端独立比对，未知版本与本地更高开发版绝不误报", () => {
    const partial = computeUpdateSummary({
      webVersion: "1.1.0",
      hubVersion: "1.0.0",
      agentVersion: null,
      latestVersion: "1.1.0",
      webReloadAvailable: false,
    });
    expect(partial.hasWebUpdate).toBe(false);
    expect(partial.hasHubUpdate).toBe(true);
    expect(partial.hasAgentUpdate).toBe(false);
    expect(partial.hasAnyRemoteUpdate).toBe(true);
    expect(partial.hasAnyUpdate).toBe(true);
    expect(partial.updatableComponents).toEqual(["hub"]);

    const newerLocal = computeUpdateSummary({
      webVersion: "2.0.0",
      hubVersion: "dev",
      agentVersion: "2.1.0-beta.1",
      latestVersion: "1.5.0",
      webReloadAvailable: false,
    });
    expect(newerLocal.hasWebUpdate).toBe(false);
    expect(newerLocal.hasHubUpdate).toBe(false);
    expect(newerLocal.hasAgentUpdate).toBe(false);
    expect(newerLocal.hasAnyUpdate).toBe(false);
    expect(newerLocal.updatableComponents).toEqual([]);

    const reloadOnly = computeUpdateSummary({
      webVersion: "1.0.0",
      hubVersion: "1.0.0",
      agentVersion: "1.0.0",
      latestVersion: "1.0.0",
      webReloadAvailable: true,
    });
    expect(reloadOnly.hasAnyRemoteUpdate).toBe(false);
    expect(reloadOnly.hasAnyUpdate).toBe(true);
  });

  test("shouldRunDailyAutoCheck 与 markAutoCheckDone 严格按 24 小时节流", () => {
    const storage = createMemoryStorage();
    const t0 = 1_700_000_000_000;
    expect(shouldRunDailyAutoCheck(t0, storage)).toBe(true);

    markAutoCheckDone(t0, storage);
    expect(storage.map.get(UPDATE_AUTO_CHECK_KEY)).toBe(String(t0));
    expect(shouldRunDailyAutoCheck(t0 + 1000, storage)).toBe(false);
    expect(shouldRunDailyAutoCheck(t0 + DAILY_AUTO_CHECK_MS - 1, storage)).toBe(false);
    expect(shouldRunDailyAutoCheck(t0 + DAILY_AUTO_CHECK_MS, storage)).toBe(true);
  });

  test("getDefaultUpdateRepo 与 buildServerUpdateCommand 格式准确", () => {
    expect(getDefaultUpdateRepo()).toBe(DEFAULT_UPDATE_REPO);
    expect(getDefaultUpdateRepo("https://github.com/Acme/Custom-Dock/")).toBe("Acme/Custom-Dock");
    expect(buildServerUpdateCommand("ZgDaniel/cc-web-dock")).toBe(
      "curl -fsSL https://raw.githubusercontent.com/ZgDaniel/cc-web-dock/main/deploy/update-hub.sh | bash",
    );
  });
});

describe("store 更新状态流转、重连闭环与红点派生", () => {
  test("update.state 驱动 store 更新并正确计算 hasUpdateIndicator 红点", () => {
    const s = new WebStore();
    s.set({
      hubVersion: APP_VERSION,
      device: {
        name: "workstation",
        workDirs: ["/tmp"],
        allowAnyDir: false,
        agentVersion: APP_VERSION,
        canSelfUpdate: true,
      },
      update: { ...initialUpdateState, webVersion: APP_VERSION },
    });
    expect(hasUpdateIndicator(s.getSnapshot())).toBe(false);

    const stateMsg: AgentMsg = {
      type: "update.state",
      v: 1,
      status: "idle",
      agentVersion: "1.0.0",
      canSelfUpdate: true,
      repo: DEFAULT_UPDATE_REPO,
      latestVersion: "1.2.0",
      hasUpdate: true,
      required: true,
      releaseUrl: "https://github.com/ZgDaniel/cc-web-dock/releases/tag/v1.2.0",
      publishedAt: "2026-12-08T00:00:00Z",
      notes: "新增自更新",
      checkedAt: 9999,
      message: "发现新版本 v1.2.0",
    };
    s.apply(stateMsg);

    const snap = s.getSnapshot();
    expect(snap.update.latestVersion).toBe("1.2.0");
    expect(snap.update.required).toBe(true);
    expect(snap.update.source).toBe("agent");
    expect(snap.device?.canSelfUpdate).toBe(true);
    expect(hasUpdateIndicator(snap)).toBe(true);

    // 仅已部署新版前端待刷新时也应点亮红点
    const reloadState = {
      ...initialState,
      hubVersion: "1.2.0",
      device: { name: "pc", workDirs: [], allowAnyDir: false, agentVersion: "1.2.0" },
      update: { ...initialUpdateState, webVersion: "1.2.0", latestVersion: "1.2.0", webReloadAvailable: true },
    };
    expect(hasUpdateIndicator(reloadState)).toBe(true);
  });

  test("Agent restarting 后重连收到新版 snapshot 自动收口为 done；若仍为旧版则收口为回滚错误避免卡死", () => {
    const restartingState = applyAgentMsg(
      {
        ...initialState,
        device: { name: "host-a", workDirs: [], allowAnyDir: false, agentVersion: "1.0.0", canSelfUpdate: true },
        update: { ...initialUpdateState, webVersion: "1.0.0", latestVersion: "1.1.0", applyingAgent: true, applyingTargetVersion: "1.1.0" },
      },
      {
        type: "update.state",
        v: 1,
        status: "restarting",
        agentVersion: "1.0.0",
        canSelfUpdate: true,
        repo: DEFAULT_UPDATE_REPO,
        latestVersion: "1.1.0",
        message: "正在重启 Agent…",
      },
    );
    expect(restartingState.update.status).toBe("restarting");
    expect(restartingState.update.applyingAgent).toBe(true);

    // 场景 1：升级成功，重连后 snapshot 携带新版本 1.1.0
    const upgraded = applyAgentMsg(restartingState, {
      type: "snapshot",
      v: 1,
      device: {
        name: "host-a",
        workDirs: [],
        allowAnyDir: false,
        agentVersion: "1.1.0",
        canSelfUpdate: true,
        updateRepo: DEFAULT_UPDATE_REPO,
      },
      sessions: [],
    });
    expect(upgraded.update.status).toBe("done");
    expect(upgraded.update.applyingAgent).toBe(false);
    expect(upgraded.update.rolledBack).toBe(false);
    expect(upgraded.update.message).toBe("Agent 已成功升级至 v1.1.0，活跃会话保持在线");

    // 场景 2：升级失败自动回滚，重连后 snapshot 仍为旧版本 1.0.0
    const rolledBack = applyAgentMsg(restartingState, {
      type: "snapshot",
      v: 1,
      device: {
        name: "host-a",
        workDirs: [],
        allowAnyDir: false,
        agentVersion: "1.0.0",
        canSelfUpdate: true,
        updateRepo: DEFAULT_UPDATE_REPO,
      },
      sessions: [],
    });
    expect(rolledBack.update.status).toBe("error");
    expect(rolledBack.update.applyingAgent).toBe(false);
    expect(rolledBack.update.rolledBack).toBe(true);
    expect(rolledBack.update.message).toContain("自动回滚");
  });
});
