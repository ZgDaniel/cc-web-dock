import { describe, expect, test } from "bun:test";
import type { AgentMsg, UpdateStateMsg } from "@claudedock/shared";
import { Registry } from "../src/daemon/registry";
import { createUpdateHandler } from "../src/daemon/update-handler";
import { UpdateApplyError, type UpdateCheckResult, type UpdateDeps } from "../src/updater";
import { extractChangelogSection } from "../../../tools/package/build-github-release";

function makeCheckResult(overrides?: Partial<UpdateCheckResult["core"]>): UpdateCheckResult {
  return {
    checkedAt: 1_700_000_000_000,
    core: {
      repo: "ZgDaniel/cc-web-dock",
      current: "1.0.0",
      latest: "1.2.0",
      hasUpdate: true,
      required: false,
      via: "hub",
      releaseUrl: "https://github.com/ZgDaniel/cc-web-dock/releases/tag/v1.2.0",
      publishedAt: "2026-12-08T00:00:00Z",
      notes: "新增远端受控自更新",
      asset: {
        name: "claudedock-agent-v1.2.0-linux-x64.zip",
        url: "https://github.com/ZgDaniel/cc-web-dock/releases/download/v1.2.0/claudedock-agent-v1.2.0-linux-x64.zip",
        size: 1234,
        sha256: "a".repeat(64),
      },
      ...overrides,
    },
  };
}

describe("daemon update-handler 远端受控更新处理器", () => {
  test("update.check 推送完整 update.state 与 ack，并透传 force 参数", async () => {
    const sent: Array<{ to: string; msg: AgentMsg }> = [];
    const checkCalls: Array<UpdateDeps | undefined> = [];

    const handler = createUpdateHandler({
      home: "/tmp/fake-home",
      agentVersion: "1.0.0",
      canSelfUpdateFn: () => true,
      resolveRepoFn: () => "ZgDaniel/cc-web-dock",
      sendToBrowser: (to, msg) => { sent.push({ to, msg }); },
      checkForUpdatesFn: async (_home, deps) => {
        checkCalls.push(deps);
        return makeCheckResult();
      },
    });

    const handled = await handler.handle("b1", { type: "update.check", v: 1, reqId: "req-check-1", force: true });
    expect(handled).toBe(true);
    expect(checkCalls.length).toBe(1);
    expect(checkCalls[0]?.force).toBe(true);

    const state = sent.find((s) => s.msg.type === "update.state")?.msg as UpdateStateMsg;
    expect(state).toBeDefined();
    expect(state.status).toBe("idle");
    expect(state.reqId).toBe("req-check-1");
    expect(state.agentVersion).toBe("1.0.0");
    expect(state.canSelfUpdate).toBe(true);
    expect(state.repo).toBe("ZgDaniel/cc-web-dock");
    expect(state.latestVersion).toBe("1.2.0");
    expect(state.hasUpdate).toBe(true);
    expect(state.releaseUrl).toBe("https://github.com/ZgDaniel/cc-web-dock/releases/tag/v1.2.0");
    expect(state.publishedAt).toBe("2026-12-08T00:00:00Z");
    expect(state.notes).toBe("新增远端受控自更新");
    expect(state.checkedAt).toBe(1_700_000_000_000);

    const ack = sent.find((s) => s.msg.type === "ack");
    expect(ack?.to).toBe("b1");
    expect(ack?.msg).toMatchObject({ type: "ack", reqId: "req-check-1", ok: true });
  });

  test("开发源码运行态（canSelfUpdate=false）直接拒绝 update.apply 并返回清晰说明", async () => {
    const sent: Array<{ to: string; msg: AgentMsg }> = [];
    let applyCalled = 0;

    const handler = createUpdateHandler({
      home: "/tmp/fake-home",
      agentVersion: "1.0.0",
      canSelfUpdateFn: () => false,
      resolveRepoFn: () => "ZgDaniel/cc-web-dock",
      sendToBrowser: (to, msg) => { sent.push({ to, msg }); },
      applyCoreUpdateFn: async () => {
        applyCalled++;
        return { updatedFiles: [], backupDir: "" };
      },
    });

    await handler.handle("b1", { type: "update.apply", v: 1, reqId: "req-dev", target: "agent" });
    expect(applyCalled).toBe(0);
    expect(handler.isApplying()).toBe(false);

    const state = sent.find((s) => s.msg.type === "update.state")?.msg as UpdateStateMsg;
    expect(state.status).toBe("error");
    expect(state.canSelfUpdate).toBe(false);
    expect(state.rolledBack).toBe(false);
    expect(state.error).toContain("开发源码模式");

    const ack = sent.find((s) => s.msg.type === "ack")?.msg;
    expect(ack).toMatchObject({ type: "ack", reqId: "req-dev", ok: false, code: "unsupported_runtime" });
  });

  test("update.apply 防重入锁拦截并发重复触发，且立即返回 ack 并实时广播进度阶段", async () => {
    const sent: Array<{ to: string; msg: AgentMsg }> = [];
    let releaseApply!: () => void;
    const applyGate = new Promise<void>((r) => { releaseApply = r; });

    const handler = createUpdateHandler({
      home: "/tmp/fake-home",
      agentVersion: "1.0.0",
      canSelfUpdateFn: () => true,
      resolveRepoFn: () => "ZgDaniel/cc-web-dock",
      sendToBrowser: (to, msg) => { sent.push({ to, msg }); },
      checkForUpdatesFn: async () => makeCheckResult(),
      applyCoreUpdateFn: async (_home, _ver, _asset, deps) => {
        deps?.onProgress?.("downloading", "下载中");
        deps?.onProgress?.("verifying", "校验中");
        await applyGate;
        deps?.onProgress?.("installing", "替换中");
        deps?.onProgress?.("restarting", "重启中");
        return { updatedFiles: ["claudedock"], backupDir: "/tmp/bak", handoffSpawned: false };
      },
    });

    // 第一次触发：应立刻 ack ok=true，不阻塞等待下载完成
    await handler.handle("b1", { type: "update.apply", v: 1, reqId: "req-1", target: "agent" });
    expect(handler.isApplying()).toBe(true);
    expect(sent.find((s) => s.msg.type === "ack" && s.msg.reqId === "req-1")?.msg).toMatchObject({ ok: true });

    // 第二次并发触发：必须被防重入锁拦截
    await handler.handle("b2", { type: "update.apply", v: 1, reqId: "req-2", target: "agent" });
    expect(sent.find((s) => s.msg.type === "ack" && s.msg.reqId === "req-2")?.msg).toMatchObject({
      ok: false,
      code: "update_in_progress",
    });

    releaseApply();
    await handler.waitForIdle();
    expect(handler.isApplying()).toBe(false);

    const states = sent
      .filter((s) => s.msg.type === "update.state")
      .map((s) => ({ to: s.to, status: (s.msg as UpdateStateMsg).status }));
    expect(states.every((s) => s.to === "*")).toBe(true);
    expect(states.map((s) => s.status)).toEqual(["checking", "downloading", "verifying", "installing", "restarting", "done"]);
  });

  test("update.apply 失败并触发自动回滚时广播 status=error 与 rolledBack=true", async () => {
    const sent: Array<{ to: string; msg: AgentMsg }> = [];
    const handler = createUpdateHandler({
      home: "/tmp/fake-home",
      agentVersion: "1.0.0",
      canSelfUpdateFn: () => true,
      resolveRepoFn: () => "ZgDaniel/cc-web-dock",
      sendToBrowser: (to, msg) => { sent.push({ to, msg }); },
      checkForUpdatesFn: async () => makeCheckResult(),
      applyCoreUpdateFn: async () => {
        throw new UpdateApplyError("重启后 12s 内未探测到新版本守护进程，已自动回滚至旧版本", { rolledBack: true });
      },
    });

    await handler.handle("b1", { type: "update.apply", v: 1, reqId: "req-rb", target: "agent" });
    await handler.waitForIdle();

    const errState = [...sent].reverse().find((s) => s.msg.type === "update.state")?.msg as UpdateStateMsg;
    expect(errState.status).toBe("error");
    expect(errState.rolledBack).toBe(true);
    expect(errState.error).toContain("已自动回滚");
    expect(handler.isApplying()).toBe(false);
  });

  test("Registry snapshot.device 透传 agentVersion / updateRepo / canSelfUpdate 并路由 update.* 消息", async () => {
    const sent: Array<{ to: string; msg: AgentMsg }> = [];
    const routed: string[] = [];
    const reg = new Registry({
      device: {
        name: "node-a",
        workDirs: ["/opt/work"],
        allowAnyDir: true,
        agentVersion: "1.0.0",
        updateRepo: "ZgDaniel/cc-web-dock",
        canSelfUpdate: true,
      },
      sendToBrowser: (to, msg) => { sent.push({ to, msg }); },
      onUpdateMsg: async (_from, msg) => {
        if (msg.type === "update.check" || msg.type === "update.apply") {
          routed.push(msg.type);
          return true;
        }
        return false;
      },
    });

    await reg.handleBrowserMsg("b1", { type: "hello", v: 1, known: {} });
    const snap = sent.find((s) => s.msg.type === "snapshot")?.msg;
    expect(snap).toMatchObject({
      type: "snapshot",
      device: {
        name: "node-a",
        agentVersion: "1.0.0",
        updateRepo: "ZgDaniel/cc-web-dock",
        canSelfUpdate: true,
      },
    });

    await reg.handleBrowserMsg("b1", { type: "update.check", v: 1, reqId: "u1" });
    await reg.handleBrowserMsg("b1", { type: "update.apply", v: 1, reqId: "u2", target: "agent" });
    expect(routed).toEqual(["update.check", "update.apply"]);
  });

  test("extractChangelogSection 精准截取对应版本更新说明（无精确匹配时回退至首个版本）", () => {
    const md = [
      "# 更新日志",
      "",
      "## v1.1.0 (2026-12-08)",
      "",
      "- 新增版本透传",
      "- 新增受控自更新",
      "",
      "## v1.0.0 (2026-12-01)",
      "",
      "- 初始开源版本",
    ].join("\n");
    expect(extractChangelogSection(md, "1.1.0")).toBe("- 新增版本透传\n- 新增受控自更新");
    expect(extractChangelogSection(md, "1.0.0")).toBe("- 初始开源版本");
    expect(extractChangelogSection(md, "2.0.0")).toBe("- 新增版本透传\n- 新增受控自更新");
    expect(extractChangelogSection("# 空日志\n无版本号标题", "1.0.0")).toBe("");
  });
});
