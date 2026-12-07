import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDevConfigView, saveDevConfig, validateDevConfigPath } from "../src/devconfig-store";

const dirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) {
    try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("devconfig-store", () => {
  test("validates path strictly (only dev.json inside allowed dirs, never dockHome)", () => {
    const userHome = makeTmp("cd-user-");
    const dockHome = join(userHome, ".claudedock");
    const prevEnv = process.env.CLAUDEDOCK_DEV_CONFIG_PATH;
    try {
      delete process.env.CLAUDEDOCK_DEV_CONFIG_PATH;
      const defaultRes = validateDevConfigPath(undefined, { dockHome, userHome });
      expect(defaultRes.ok).toBe(true);
      if (defaultRes.ok) expect(defaultRes.path).toBe(join(userHome, ".config", "cc-web-dock", "dev.json"));

      const envPath = join(userHome, "custom", "dev.json");
      process.env.CLAUDEDOCK_DEV_CONFIG_PATH = envPath;
      const envRes = validateDevConfigPath("", { dockHome, userHome });
      expect(envRes.ok).toBe(true);
      if (envRes.ok) expect(envRes.path).toBe(envPath);
    } finally {
      if (prevEnv === undefined) delete process.env.CLAUDEDOCK_DEV_CONFIG_PATH;
      else process.env.CLAUDEDOCK_DEV_CONFIG_PATH = prevEnv;
    }

    expect(validateDevConfigPath(join(userHome, "workspace/cc-web/config/dev.json"), { dockHome, userHome }).ok).toBe(true);
    expect(validateDevConfigPath(join(userHome, "workspace/cc-web/config/other.json"), { dockHome, userHome }).ok).toBe(false);
    expect(validateDevConfigPath(join(dockHome, "dev.json"), { dockHome, userHome }).ok).toBe(false);
    expect(validateDevConfigPath("/etc/passwd", { dockHome, userHome }).ok).toBe(false);
    expect(validateDevConfigPath("relative/dev.json", { dockHome, userHome }).ok).toBe(false);
  });

  test("masks secrets on read and merges keep/set/clear cleanly while preserving cc-web format", () => {
    const root = makeTmp("cd-devcfg-");
    const file = join(root, "dev.json");

    // 初始写入并保留一个额外顶级字段
    writeFileSync(file, JSON.stringify({ customFlag: true }, null, 2));

    const s1 = saveDevConfig(file, {
      cloudflare: {
        tokenAction: "set",
        apiToken: "cf_secret_token_987654321",
        zones: [{ id: "", name: "example.com", notes: "主站" }],
      },
      github: {
        tokenAction: "set",
        token: "ghp_secret_abcdef123456",
        repos: [{ id: "", name: "cc-web", url: "https://github.com/a/b", branch: "main", notes: "前端" }],
      },
      ssh: {
        hosts: [
          {
            id: "",
            name: "vps-1",
            host: "10.0.0.1",
            port: 2222,
            user: "demo",
            authType: "password",
            identityFile: "~/.ssh/ignored",
            passwordAction: "set",
            password: "ssh_super_password_99",
            description: "测试机",
          },
          {
            id: "",
            name: "vps-2",
            host: "10.0.0.2",
            port: 22,
            user: "root",
            authType: "key",
            identityFile: "~/.ssh/id_ed25519",
            passwordAction: "set",
            password: "ignored_password",
            description: "私钥机",
          },
        ],
      },
    });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;

    // 视图中绝不包含任何明文密钥
    const viewJson = JSON.stringify(s1.config);
    expect(viewJson).not.toContain("cf_secret_token_987654321");
    expect(viewJson).not.toContain("ghp_secret_abcdef123456");
    expect(viewJson).not.toContain("ssh_super_password_99");
    expect(s1.config.cloudflare.hasToken).toBe(true);
    expect(s1.config.cloudflare.tokenHint).toBe("cf_s****4321");
    expect(s1.config.cloudflare.zones[0]?.id.startsWith("z_")).toBe(true);
    expect(s1.config.github.repos[0]?.id.startsWith("r_")).toBe(true);
    expect(s1.config.ssh.hosts[0]?.id.startsWith("h_")).toBe(true);
    expect(s1.config.ssh.hosts[0]?.identityFile).toBe("");
    expect(s1.config.ssh.hosts[0]?.hasPassword).toBe(true);
    expect(s1.config.ssh.hosts[1]?.hasPassword).toBe(false);
    expect(s1.config.ssh.hosts[1]?.identityFile).toBe("~/.ssh/id_ed25519");

    // 再次保存：cf 保持 keep，gh 执行 clear，vps-1 保持原密码并改备注
    const host1 = s1.config.ssh.hosts[0]!;
    const s2 = saveDevConfig(file, {
      cloudflare: { tokenAction: "keep", zones: s1.config.cloudflare.zones },
      github: { tokenAction: "clear", repos: [] },
      ssh: {
        hosts: [
          {
            id: host1.id,
            name: host1.name,
            host: host1.host,
            port: host1.port,
            user: host1.user,
            authType: "password",
            identityFile: "",
            passwordAction: "keep",
            description: "已更新说明",
          },
        ],
      },
    });
    expect(s2.ok).toBe(true);

    const disk = JSON.parse(readFileSync(file, "utf8"));
    expect(disk.customFlag).toBe(true);
    expect(disk.cloudflare.apiToken).toBe("cf_secret_token_987654321");
    expect(disk.github.token).toBe("");
    expect(disk.ssh.hosts[0].password).toBe("ssh_super_password_99");
    expect(disk.ssh.hosts[0].description).toBe("已更新说明");

    const loaded = loadDevConfigView(file);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.exists).toBe(true);
      expect(loaded.config.cloudflare.hasToken).toBe(true);
      expect(loaded.config.github.hasToken).toBe(false);
    }
  });
});
