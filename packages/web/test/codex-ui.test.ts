import { describe, expect, test } from "bun:test";
import { engineMeta } from "../src/lib/engine";
import { filterSlashCommands } from "../src/lib/slash-commands";

describe("Codex Web UI helpers", () => {
  test("engineMeta returns Codex icon, badge class, and ChatGPT OAuth default auth label", () => {
    const meta = engineMeta("codex");
    expect(meta.id).toBe("codex");
    expect(meta.icon).toBe("/codex.svg");
    expect(meta.badgeClass).toBe("badge-codex");
    expect(meta.defaultAuthLabel).toBe("ChatGPT OAuth 官方登录");
    expect(meta.defaultProfilePillLabel).toBe("OAuth 默认");

    expect(engineMeta("agy").defaultAuthLabel).toBe("Google OAuth 官方登录");
    expect(engineMeta("claude").defaultAuthLabel).toBe("系统默认");
  });

  test("filterSlashCommands exposes Codex commands and hides claude/agy-only commands", () => {
    const codexCmds = filterSlashCommands("/", "codex").map((c) => c.cmd);
    expect(codexCmds).toContain("/new");
    expect(codexCmds).toContain("/review");
    expect(codexCmds).toContain("/diff");
    expect(codexCmds).toContain("/permissions");
    expect(codexCmds).toContain("/clear");
    expect(codexCmds).not.toContain("/goal");
    expect(codexCmds).not.toContain("/cost");
  });
});
