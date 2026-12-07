import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildChannelsStatusView, saveChannelConfig } from "../src/daemon/channels-config";
import { consumeBindCode, createBindCode, unbindChannel } from "../src/daemon/channels/store";

describe("channels-config", () => {
  test("validates, saves, masks secrets, preserves secret when omitted, and reflects bindings", () => {
    const home = mkdtempSync(join(tmpdir(), "cd-chan-"));
    try {
      const init = buildChannelsStatusView(home, []);
      expect(init.feishu.enabled).toBe(false);
      expect(init.feishu.configured).toBe(false);
      expect(init.telegram.enabled).toBe(false);
      expect(init.telegram.configured).toBe(false);

      // Invalid Feishu App ID
      const badFs = saveChannelConfig(home, {
        channel: "feishu",
        enabled: true,
        appId: "bad_id",
        appSecret: "secret_1234567890abcdef",
      });
      expect(badFs.ok).toBe(false);

      // Valid Feishu save
      const okFs = saveChannelConfig(home, {
        channel: "feishu",
        enabled: true,
        appId: "cli_abc12345",
        appSecret: "secret_1234567890abcdef",
      });
      expect(okFs.ok).toBe(true);

      const v1 = buildChannelsStatusView(home, ["feishu"]);
      expect(v1.feishu.enabled).toBe(true);
      expect(v1.feishu.configured).toBe(true);
      expect(v1.feishu.running).toBe(true);
      expect(v1.feishu.appId).toBe("cli_abc12345");
      expect(v1.feishu.hasSecret).toBe(true);
      expect(v1.feishu.secretHint).not.toContain("1234567890");
      expect(v1.feishu.secretHint).toContain("cdef");

      // Disable without re-sending secret preserves secret
      const disFs = saveChannelConfig(home, { channel: "feishu", enabled: false });
      expect(disFs.ok).toBe(true);
      const v2 = buildChannelsStatusView(home, []);
      expect(v2.feishu.enabled).toBe(false);
      expect(v2.feishu.configured).toBe(true);
      expect(v2.feishu.hasSecret).toBe(true);

      // Valid Telegram save + proxy validation
      const badProxy = saveChannelConfig(home, {
        channel: "telegram",
        enabled: true,
        botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
        proxy: "ftp://bad",
      });
      expect(badProxy.ok).toBe(false);

      const okTg = saveChannelConfig(home, {
        channel: "telegram",
        enabled: true,
        botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
        proxy: "http://127.0.0.1:7890",
      });
      expect(okTg.ok).toBe(true);

      const code = createBindCode(home);
      expect(code).toMatch(/^\d{6}$/);
      const bound = consumeBindCode(home, "telegram", code, { userId: "u1", chatId: "c1", userName: "dan" });
      expect(bound.ok).toBe(true);

      const v3 = buildChannelsStatusView(home, ["telegram"]);
      expect(v3.telegram.enabled).toBe(true);
      expect(v3.telegram.proxy).toBe("http://127.0.0.1:7890");
      expect(v3.telegram.binding?.userName).toBe("dan");

      unbindChannel(home, "telegram");
      expect(buildChannelsStatusView(home, ["telegram"]).telegram.binding).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
