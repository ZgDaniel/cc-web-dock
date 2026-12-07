import { describe, expect, test } from "bun:test";
import {
  compareSemver,
  isNewerVersion,
  parseAgentMsg,
  parseBrowserMsg,
  parseSemver,
  parseTransport,
  UpdateApplySchema,
  UpdateCheckSchema,
  UpdateStateSchema,
} from "../src/index";

describe("SemVer 语义化版本解析与比较", () => {
  test("支持 v 前缀、多段数字与 +build 元数据忽略", () => {
    expect(compareSemver("v1.2.10", "1.2.9")).toBe(1);
    expect(compareSemver("1.2.9", "1.2.10")).toBe(-1);
    expect(compareSemver("v1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("V1.2", "1.2.0")).toBe(0);
    expect(compareSemver("1.2.3.4", "1.2.3")).toBe(1);
    expect(compareSemver("1.0.0+build.1", "1.0.0+build.2")).toBe(0);
    expect(compareSemver("1.0.0-rc.1+sha.aaa", "1.0.0-rc.1+sha.bbb")).toBe(0);
  });

  test("严格遵循 SemVer 2.0.0 prerelease 排序链", () => {
    const ordered = [
      "1.0.0-1",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.1",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "1.0.1-alpha.1",
      "1.0.1",
    ];
    for (let i = 0; i < ordered.length; i++) {
      expect(compareSemver(ordered[i]!, ordered[i]!)).toBe(0);
      expect(isNewerVersion(ordered[i]!, ordered[i]!)).toBe(false);
      for (let j = i + 1; j < ordered.length; j++) {
        expect(compareSemver(ordered[j]!, ordered[i]!), `${ordered[j]} > ${ordered[i]}`).toBe(1);
        expect(compareSemver(ordered[i]!, ordered[j]!), `${ordered[i]} < ${ordered[j]}`).toBe(-1);
        expect(isNewerVersion(ordered[j]!, ordered[i]!), `${ordered[j]} newer than ${ordered[i]}`).toBe(true);
        expect(isNewerVersion(ordered[i]!, ordered[j]!), `${ordered[i]} not newer than ${ordered[j]}`).toBe(false);
      }
    }
  });

  test("非法或未知版本安全兜底，绝不误报更新", () => {
    const invalid = ["", "   ", "unknown", "dev", "latest", "v", "vv1.0.0", "1.0.0-", "1.0.0+", "1..0", "1.0.0-a..b", "1.0.0+bad/meta"];
    for (const bad of invalid) {
      expect(parseSemver(bad), bad).toBeNull();
      expect(isNewerVersion(bad, "1.0.0"), `remote=${bad}`).toBe(false);
      expect(isNewerVersion("2.0.0", bad), `current=${bad}`).toBe(false);
      expect(compareSemver(bad, "1.0.0"), `cmp remote=${bad}`).toBe(0);
      expect(compareSemver("1.0.0", bad), `cmp current=${bad}`).toBe(0);
    }
  });
});

describe("Update 协议与版本透传 Zod 校验", () => {
  test("HubToBrowser authed 支持可选 hubVersion", () => {
    expect(parseTransport("hubToBrowser", {
      t: "authed", deviceId: "d1", browser: "b1", deviceOnline: true, hubVersion: "1.0.0",
    }).ok).toBe(true);
    expect(parseTransport("hubToBrowser", {
      t: "authed", deviceId: "d1", browser: "b1", deviceOnline: false,
    }).ok).toBe(true);
    expect(parseTransport("hubToBrowser", {
      t: "authed", deviceId: "d1", browser: "b1", deviceOnline: true, hubVersion: "",
    }).ok).toBe(false);
  });

  test("snapshot.device 支持 agentVersion / updateRepo / canSelfUpdate", () => {
    const ok = parseAgentMsg({
      type: "snapshot",
      v: 1,
      device: {
        name: "vps",
        workDirs: ["/opt/work"],
        allowAnyDir: true,
        agentVersion: "1.0.0",
        updateRepo: "ZgDaniel/cc-web-dock",
        canSelfUpdate: true,
      },
      sessions: [],
    });
    expect(ok.ok).toBe(true);
  });

  test("update.check 与 update.apply 合法解析，且严格拒绝 repo / url / mirror 等非法覆盖字段", () => {
    expect(UpdateCheckSchema.safeParse({ type: "update.check", v: 1 }).success).toBe(true);
    expect(UpdateCheckSchema.safeParse({ type: "update.check", v: 1, reqId: "r1", force: true }).success).toBe(true);
    expect(parseBrowserMsg({ type: "update.check", v: 1, reqId: "r1", force: false }).ok).toBe(true);

    expect(UpdateApplySchema.safeParse({ type: "update.apply", v: 1, target: "agent" }).success).toBe(true);
    expect(parseBrowserMsg({ type: "update.apply", v: 1, reqId: "r2", target: "agent" }).ok).toBe(true);

    // 非法 target 或注入 repo/url/mirror 必须被严格拒绝
    expect(parseBrowserMsg({ type: "update.apply", v: 1, reqId: "r2", target: "hub" }).ok).toBe(false);
    expect(parseBrowserMsg({ type: "update.apply", v: 1, reqId: "r2", target: "agent", repo: "evil/repo" }).ok).toBe(false);
    expect(parseBrowserMsg({ type: "update.apply", v: 1, reqId: "r2", target: "agent", url: "https://evil.test/a.zip" }).ok).toBe(false);
    expect(parseBrowserMsg({ type: "update.apply", v: 1, reqId: "r2", target: "agent", mirror: "https://evil.test/" }).ok).toBe(false);
    expect(parseBrowserMsg({ type: "update.check", v: 1, repo: "evil/repo" }).ok).toBe(false);
  });

  test("update.state 全状态枚举与可选字段解析", () => {
    const statuses = ["idle", "checking", "downloading", "verifying", "installing", "restarting", "done", "error"] as const;
    for (const status of statuses) {
      const parsed = UpdateStateSchema.safeParse({
        type: "update.state",
        v: 1,
        reqId: "r-st",
        status,
        agentVersion: "1.0.0",
        canSelfUpdate: true,
        repo: "ZgDaniel/cc-web-dock",
        latestVersion: "1.1.0",
        hasUpdate: true,
        required: false,
        releaseUrl: "https://github.com/ZgDaniel/cc-web-dock/releases/tag/v1.1.0",
        publishedAt: "2026-12-08T00:00:00Z",
        notes: "修复若干问题",
        checkedAt: 1700000000000,
        message: "处理中",
        ...(status === "error" ? { error: "boom", rolledBack: true } : {}),
      });
      expect(parsed.success, status).toBe(true);
    }
    expect(parseAgentMsg({
      type: "update.state",
      v: 1,
      status: "invalid_status",
      agentVersion: "1.0.0",
      canSelfUpdate: true,
      repo: "ZgDaniel/cc-web-dock",
    }).ok).toBe(false);
  });
});
