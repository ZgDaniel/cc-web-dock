import { afterAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zipSync } from "fflate";
import { ensureConfigFromExample, isHubConfigured, loadConfig } from "../src/config";
import { runHubSetup } from "../src/menu/update-hub-ui";
import { loadProduct } from "../src/product";
import { ensureProfileFromExample } from "../src/profile";
import {
  applyCoreUpdate, applyMirror, applyProductUpdate, canSelfUpdateBinary, checkForUpdates,
  cleanupOldPosixBackups, clearUpdateCheckCache, compareVersions, isProtectedUserPath,
  latestManifestUrl, parseWindowsProxyServer, rollbackWindowsFiles, runFinishUpdate, UpdateApplyError,
  type FinishUpdateSpawnArgs, type UpdateProgressStage,
} from "../src/updater";
import { cleanupDir, tmpDir } from "./util";

const dirs: string[] = [];
beforeEach(() => clearUpdateCheckCache());
afterAll(() => dirs.forEach(cleanupDir));

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function setupProductDir(): { root: string; home: string } {
  const root = tmpDir("upd-prod");
  dirs.push(root);
  const home = join(root, "data");
  mkdirSync(join(root, "core", "terminal"), { recursive: true });
  mkdirSync(join(root, "profiles"), { recursive: true });
  mkdirSync(join(root, "templates"), { recursive: true });
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(root, "product.json"), JSON.stringify({
    schema: 1,
    id: "demo-agent",
    name: "demo-claude",
    version: "1.3.0",
    exeName: "demo-agent.exe",
    windowTitle: "demo-claude",
    hubUrl: "wss://dock.example.com/agent",
    profile: { dir: "profiles", template: "templates/claudecode.tpl.json", defaultModel: "demo-claude", clearProxyEnv: true, keyLabel: "API Key" },
    workDirs: { ini: "launcher.config.ini", defaultEntryLabel: "Agent 默认" },
    update: { coreRepo: "ZgDaniel/cc-web-dock", productRepo: "example/demo-product" },
    launcher: { closeAfterOpen: true },
  }, null, 2), "utf8");
  writeFileSync(join(root, "core", "demo-agent.exe"), "OLD-EXE-BINARY", "utf8");
  writeFileSync(join(root, "core", "conpty.dll"), "OLD-CONPTY", "utf8");
  writeFileSync(join(root, "core", "terminal", "wt.exe"), "PORTABLE-WT-KEEP", "utf8");
  writeFileSync(join(root, "profiles", "demo-claude.cfg"), "url = https://my-api.test\nkey = sk-my-real-secret-key\nmodel = demo-claude\n", "utf8");
  writeFileSync(join(root, "launcher.config.ini"), "[WorkDirs]\nD:\\MyProj\n", "utf8");
  writeFileSync(join(home, "config.json"), JSON.stringify({ hubUrl: "wss://my-hub.test/agent", deviceToken: "tok-real-1234567890abcdef" }), "utf8");
  writeFileSync(join(home, "state", "identity.json"), "{\"keep\":true}", "utf8");
  writeFileSync(join(root, "templates", "claudecode.tpl.json"), "{\"model\":\"old\"}", "utf8");
  return { root, home };
}

test("版本号比较、镜像拼接与受保护路径过滤", () => {
  expect(compareVersions("1.3.1", "1.3.0")).toBe(1);
  expect(compareVersions("v1.3.0", "1.3.0")).toBe(0);
  expect(compareVersions("1.2.9", "1.3.0")).toBe(-1);
  expect(applyMirror("https://github.com/a/b", "https://ghfast.top")).toBe("https://ghfast.top/https://github.com/a/b");
  expect(latestManifestUrl("ZgDaniel/cc-web-dock")).toBe("https://github.com/ZgDaniel/cc-web-dock/releases/latest/download/latest.json");

  // 用户实际配置文件必须受保护
  expect(isProtectedUserPath("profiles/demo-claude.cfg")).toBe(true);
  expect(isProtectedUserPath("data/config.json")).toBe(true);
  expect(isProtectedUserPath("data/state/identity.json")).toBe(true);
  expect(isProtectedUserPath("launcher.config.ini")).toBe(true);
  expect(isProtectedUserPath("core/demo-agent.exe")).toBe(true);
  expect(isProtectedUserPath("core/terminal/wt.exe")).toBe(true);
  expect(isProtectedUserPath("../escape.txt")).toBe(true);

  // 模板、产品配置、文档允许更新
  expect(isProtectedUserPath("profiles/demo-claude.cfg.example")).toBe(false);
  expect(isProtectedUserPath("data/config.json.example")).toBe(false);
  expect(isProtectedUserPath("templates/claudecode.tpl.json")).toBe(false);
  expect(isProtectedUserPath("product.json")).toBe(false);
  expect(isProtectedUserPath("README.md")).toBe(false);
  expect(parseWindowsProxyServer("127.0.0.1:10808")).toBe("http://127.0.0.1:10808");
  expect(parseWindowsProxyServer("http=127.0.0.1:7890;https=127.0.0.1:7891")).toBe("http://127.0.0.1:7891");
  expect(parseWindowsProxyServer("socks5://127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
  expect(parseWindowsProxyServer("")).toBeUndefined();
});

test(".example 首次运行自动初始化且绝不覆盖已有配置", () => {
  const root = tmpDir("upd-example");
  dirs.push(root);
  const home = join(root, "data");
  mkdirSync(join(root, "profiles"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, "product.json"), JSON.stringify({
    schema: 1, id: "demo-agent", name: "yy", exeName: "demo-agent.exe", windowTitle: "yy", hubUrl: "wss://dock.example.com/agent",
    profile: { dir: "profiles", template: "templates/claudecode.tpl.json", defaultModel: "demo-claude", clearProxyEnv: true, keyLabel: "API Key" },
  }), "utf8");
  writeFileSync(join(root, "profiles", "demo-claude.cfg.example"), "url = https://api.example.com\nkey =\nmodel = demo-claude\n", "utf8");
  writeFileSync(join(home, "config.json.example"), JSON.stringify({ hubUrl: "wss://dock.example.com/agent", deviceToken: "" }), "utf8");

  const lp = loadProduct(home);
  expect(ensureProfileFromExample(lp)).toBe(join(root, "profiles", "demo-claude.cfg"));
  expect(ensureConfigFromExample(home)).toBe(true);
  expect(existsSync(join(root, "profiles", "demo-claude.cfg"))).toBe(true);
  expect(existsSync(join(home, "config.json"))).toBe(true);
  expect(isHubConfigured(loadConfig(home))).toBe(false);

  // 修改用户配置后再次调用不得覆盖
  writeFileSync(join(root, "profiles", "demo-claude.cfg"), "url = https://real\nkey = sk-123\n", "utf8");
  expect(ensureProfileFromExample(lp)).toBeNull();
  expect(ensureConfigFromExample(home)).toBe(false);
  expect(readFileSync(join(root, "profiles", "demo-claude.cfg"), "utf8")).toContain("sk-123");
});

test("双轨自更新：独立检查核心与产品、SHA-256 校验拦截、热替换核心与产品配置且 100% 保留用户文件", async () => {
  const { root, home } = setupProductDir();
  const te = new TextEncoder();

  const newCoreZip = zipSync({
    "claudedock.exe": te.encode("NEW-CORE-1.3.1"),
    "conpty.dll": te.encode("NEW-CONPTY-1.3.1"),
    "OpenConsole.exe": te.encode("NEW-OC-1.3.1"),
    "THIRD_PARTY_NOTICES.txt": te.encode("NOTICES"),
  });
  const newProdZip = zipSync({
    "product.json": te.encode(JSON.stringify({
      schema: 1, id: "demo-agent", name: "demo-claude", version: "1.3.2", exeName: "demo-agent.exe", windowTitle: "demo-claude",
      hubUrl: "wss://dock.example.com/agent",
      update: { coreRepo: "ZgDaniel/cc-web-dock", productRepo: "example/demo-product" },
    })),
    "templates/claudecode.tpl.json": te.encode("{\"model\":\"new-1.3.2\"}"),
    "profiles/demo-claude.cfg.example": te.encode("url = https://api.example.com\nkey =\n"),
    // 故意塞入受保护路径，验证更新器绝对不会覆盖用户配置
    "profiles/demo-claude.cfg": te.encode("SHOULD-NOT-OVERWRITE"),
    "data/config.json": te.encode("{\"deviceToken\":\"SHOULD-NOT-OVERWRITE\"}"),
    "launcher.config.ini": te.encode("SHOULD-NOT-OVERWRITE"),
  });

  const coreManifest = {
    schema: 1, kind: "core", version: "9.1.0",
    assets: { core: { name: "claudedock-core-v9.1.0-win-x64.zip", url: "https://dl.test/core.zip", size: newCoreZip.byteLength, sha256: sha(newCoreZip) } },
  };
  const prodManifest = {
    schema: 1, kind: "product", version: "1.3.2",
    assets: { config: { name: "demo-claude-config-v1.3.2.zip", url: "https://dl.test/prod.zip", size: newProdZip.byteLength, sha256: sha(newProdZip) } },
  };

  const mockFetch = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("cc-web-dock/releases/latest/download/latest.json")) return Response.json(coreManifest);
    if (u.includes("demo-product/releases/latest/download/latest.json")) return Response.json(prodManifest);
    if (u === "https://dl.test/core.zip") return new Response(newCoreZip);
    if (u === "https://dl.test/prod.zip") return new Response(newProdZip);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const check = await checkForUpdates(home, { fetchFn: mockFetch, platform: "win32" });
  expect(check.core.hasUpdate).toBe(true);
  expect(check.core.latest).toBe("9.1.0");
  expect(check.product?.hasUpdate).toBe(true);
  expect(check.product?.latest).toBe("1.3.2");

  // 错误哈希必须拒绝，不改磁盘
  await expect(applyCoreUpdate(home, "9.1.0", { ...coreManifest.assets.core, sha256: "0".repeat(64) }, { fetchFn: mockFetch, platform: "win32" })).rejects.toThrow("SHA-256");
  expect(readFileSync(join(root, "core", "demo-agent.exe"), "utf8")).toBe("OLD-EXE-BINARY");

  // 正常核心更新
  let stopped = 0; let started = 0;
  const coreRes = await applyCoreUpdate(home, "9.1.0", coreManifest.assets.core, {
    fetchFn: mockFetch,
    platform: "win32",
    smokeTestFn: async () => ({ ok: true, output: "9.1.0" }),
    stopDaemonFn: async () => { stopped++; },
    startDaemonFn: async () => { started++; },
  });
  expect(stopped).toBe(1);
  expect(started).toBe(1);
  expect(readFileSync(join(root, "core", "demo-agent.exe"), "utf8")).toBe("NEW-CORE-1.3.1");
  expect(readFileSync(join(coreRes.backupDir, "demo-agent.exe"), "utf8")).toBe("OLD-EXE-BINARY");
  expect(readFileSync(join(root, "core", "CORE_VERSION.txt"), "utf8")).toContain("core 9.1.0");
  expect(readFileSync(join(root, "core", "terminal", "wt.exe"), "utf8")).toBe("PORTABLE-WT-KEEP");

  // 正常产品配置更新
  const prodRes = await applyProductUpdate(home, "1.3.2", prodManifest.assets.config, { fetchFn: mockFetch });
  expect(prodRes.updatedFiles).toContain("templates/claudecode.tpl.json");
  expect(prodRes.skippedProtected).toContain("profiles/demo-claude.cfg");
  expect(prodRes.skippedProtected).toContain("data/config.json");
  expect(prodRes.skippedProtected).toContain("launcher.config.ini");
  // 验证全部用户数据丝毫无损
  expect(readFileSync(join(root, "templates", "claudecode.tpl.json"), "utf8")).toContain("new-1.3.2");
  expect(readFileSync(join(root, "profiles", "demo-claude.cfg"), "utf8")).toContain("sk-my-real-secret-key");
  expect(readFileSync(join(home, "config.json"), "utf8")).toContain("tok-real-1234567890abcdef");
  expect(readFileSync(join(home, "state", "identity.json"), "utf8")).toContain("keep");
  expect(readFileSync(join(root, "launcher.config.ini"), "utf8")).toContain("MyProj");
});

test("[h] 远程服务配置：在产品模式下保存真实 hubUrl 与 deviceToken 并生效", async () => {
  const { home } = setupProductDir();
  writeFileSync(join(home, "config.json"), JSON.stringify({ hubUrl: "wss://dock.example.com/agent", deviceToken: "" }), "utf8");
  expect(isHubConfigured(loadConfig(home))).toBe(false);

  const answers = ["1", "wss://real-hub.myorg.net/agent", "real-device-token-0123456789"];
  const printed: string[] = [];
  await runHubSetup(home, {
    print: (l) => printed.push(l),
    readLine: async () => answers.shift() ?? "",
  });
  const cfg = loadConfig(home);
  expect(cfg.hubUrl).toBe("wss://real-hub.myorg.net/agent");
  expect(cfg.deviceToken).toBe("real-device-token-0123456789");
  expect(isHubConfigured(cfg)).toBe(true);
});

test("已配 Hub 时优先经 Hub /updates/ 携带 Bearer 令牌拉取，Hub 不可用时自动回退 GitHub", async () => {
  const { home } = setupProductDir();
  const te = new TextEncoder();
  const coreZip = zipSync({ "claudedock.exe": te.encode("NEW-VIA-HUB") });
  const coreManifest = {
    schema: 1,
    kind: "core",
    version: "9.5.0",
    assets: {
      core: {
        name: "claudedock-core-v9.5.0-win-x64.zip",
        url: "https://github.com/ZgDaniel/cc-web-dock/releases/download/v9.5.0/claudedock-core-v9.5.0-win-x64.zip",
        size: coreZip.byteLength,
        sha256: sha(coreZip),
      },
    },
  };
  const prodManifest = { schema: 1, kind: "product", version: "1.3.0", assets: {} };
  const calls: Array<{ url: string; auth?: string }> = [];

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: u, auth: hdrs.authorization });
    // core 经 Hub 中转成功
    if (u === "https://my-hub.test/updates/ZgDaniel/cc-web-dock/latest.json" && hdrs.authorization === "Bearer tok-real-1234567890abcdef") {
      return Response.json(coreManifest);
    }
    if (u === "https://my-hub.test/updates/ZgDaniel/cc-web-dock/download/v9.5.0/claudedock-core-v9.5.0-win-x64.zip" && hdrs.authorization === "Bearer tok-real-1234567890abcdef") {
      return new Response(coreZip);
    }
    // product 模拟旧 Hub 返回 404 → 自动回退直连 GitHub
    if (u === "https://my-hub.test/updates/example/demo-product/latest.json") {
      return new Response("not found", { status: 404 });
    }
    if (u === "https://github.com/example/demo-product/releases/latest/download/latest.json") {
      return Response.json(prodManifest);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const check = await checkForUpdates(home, { fetchFn: mockFetch, platform: "win32" });
  expect(check.core.hasUpdate).toBe(true);
  expect(check.core.via).toBe("hub");
  expect(check.product?.via).toBe("github");
  expect(calls.some((c) => c.url.startsWith("https://my-hub.test/updates/ZgDaniel/cc-web-dock/latest.json") && c.auth === "Bearer tok-real-1234567890abcdef")).toBe(true);

  const res = await applyCoreUpdate(home, "9.5.0", check.core.asset!, {
    fetchFn: mockFetch,
    platform: "win32",
    smokeTestFn: async () => ({ ok: true, output: "9.5.0" }),
    stopDaemonFn: async () => undefined,
    startDaemonFn: async () => undefined,
  });
  expect(res.updatedFiles).toContain("demo-agent.exe");
  expect(calls.some((c) => c.url.includes("/updates/ZgDaniel/cc-web-dock/download/v9.5.0/"))).toBe(true);
});

test("canSelfUpdateBinary 精准区分源码开发态与单文件编译态", () => {
  expect(canSelfUpdateBinary("/usr/local/bin/bun")).toBe(false);
  expect(canSelfUpdateBinary("C:\\Users\\demo\\.bun\\bin\\bun.exe")).toBe(false);
  expect(canSelfUpdateBinary("/usr/bin/node")).toBe(false);
  expect(canSelfUpdateBinary("C:\\Program Files\\nodejs\\node.exe")).toBe(false);
  expect(canSelfUpdateBinary("/usr/local/bin/bunx")).toBe(false);
  expect(canSelfUpdateBinary("/opt/claudedock/bin/claudedock")).toBe(true);
  expect(canSelfUpdateBinary("C:\\Dock\\core\\claudedock.exe")).toBe(true);
});

test("checkForUpdates 60s 内存缓存、force 刷新与并发 in-flight 合并", async () => {
  const home = tmpDir("upd-cache");
  dirs.push(home);
  let nowMs = 1_700_000_000_000;
  let fetchHits = 0;
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => { releaseGate = r; });

  const mockFetch = (async () => {
    fetchHits++;
    if (fetchHits === 1) await gate;
    return Response.json({
      schema: 1,
      kind: "core",
      version: `9.${fetchHits}.0`,
      publishedAt: "2026-12-08T00:00:00Z",
      releaseUrl: "https://github.com/ZgDaniel/cc-web-dock/releases/tag/v9.1.0",
      notes: "### 修复\n- 增强自更新回滚",
      assets: {
        agentLinux: {
          name: "claudedock-agent-v9.1.0-linux-x64.zip",
          url: "https://dl.test/agent.zip",
          size: 10,
          sha256: "a".repeat(64),
        },
      },
    });
  }) as unknown as typeof fetch;

  // 并发两次请求应合并为 1 次上游 fetch
  const p1 = checkForUpdates(home, { fetchFn: mockFetch, platform: "linux", now: () => nowMs });
  const p2 = checkForUpdates(home, { fetchFn: mockFetch, platform: "linux", now: () => nowMs });
  releaseGate();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(fetchHits).toBe(1);
  expect(r1.core.latest).toBe("9.1.0");
  expect(r2.core.latest).toBe("9.1.0");
  expect(r1.core.releaseUrl).toBe("https://github.com/ZgDaniel/cc-web-dock/releases/tag/v9.1.0");
  expect(r1.core.publishedAt).toBe("2026-12-08T00:00:00Z");
  expect(r1.core.notes).toContain("增强自更新回滚");
  expect(r1.checkedAt).toBe(nowMs);

  // 60s 内再次查询直接命中缓存
  nowMs += 30_000;
  const r3 = await checkForUpdates(home, { fetchFn: mockFetch, platform: "linux", now: () => nowMs });
  expect(fetchHits).toBe(1);
  expect(r3.core.latest).toBe("9.1.0");

  // force=true 绕过缓存重新请求
  const r4 = await checkForUpdates(home, { fetchFn: mockFetch, platform: "linux", force: true, now: () => nowMs });
  expect(fetchHits).toBe(2);
  expect(r4.core.latest).toBe("9.2.0");

  // 超过 60s TTL 自动失效并重新拉取
  nowMs += 61_000;
  const r5 = await checkForUpdates(home, { fetchFn: mockFetch, platform: "linux", now: () => nowMs });
  expect(fetchHits).toBe(3);
  expect(r5.core.latest).toBe("9.3.0");
});

test("POSIX 冒烟预检失败时立即删除临时文件并中止，绝不触碰旧二进制", async () => {
  const root = tmpDir("upd-posix-smoke");
  dirs.push(root);
  const home = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const targetExe = join(binDir, "claudedock");
  writeFileSync(targetExe, "#!/bin/sh\necho old-1.0.0\n", "utf8");
  chmodSync(targetExe, 0o755);

  const badBin = new TextEncoder().encode("#!/bin/sh\nexit 1\n");
  const zipBytes = zipSync({ claudedock: badBin });
  const asset = {
    name: "claudedock-agent-v9.9.0-linux-x64.zip",
    url: "https://dl.test/bad-agent.zip",
    size: zipBytes.byteLength,
    sha256: sha(zipBytes),
  };
  const mockFetch = (async () => new Response(zipBytes)) as unknown as typeof fetch;

  let caught: unknown;
  try {
    await applyCoreUpdate(home, "9.9.0", asset, {
      fetchFn: mockFetch,
      platform: "linux",
      targetBinaryPath: targetExe,
      // 使用真实 defaultSmokeTest：上面的 #!/bin/sh exit 1 会以非 0 退出
    });
  } catch (e) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(UpdateApplyError);
  expect((caught as UpdateApplyError).rolledBack).toBe(false);
  expect((caught as Error).message).toContain("冒烟预检失败");
  // 旧二进制毫发无损，且无临时文件或备份残留
  expect(readFileSync(targetExe, "utf8")).toContain("old-1.0.0");
  const leftover = readdirSync(binDir).filter((f) => f.startsWith(".claudedock."));
  expect(leftover).toEqual([]);
});

test("POSIX 更新成功：通过冒烟预检、原子替换、保留最新备份并自动清理超过 24h 的陈旧备份", async () => {
  const root = tmpDir("upd-posix-ok");
  dirs.push(root);
  const home = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const targetExe = join(binDir, "claudedock");
  writeFileSync(targetExe, "#!/bin/sh\necho old-1.0.0\n", "utf8");
  chmodSync(targetExe, 0o755);

  // 制造两份历史备份：一份 48h 前（应被清理），一份 2h 前（应保留）
  const nowMs = Date.now();
  const ancientBak = join(binDir, ".claudedock.bak-0.8.0-old");
  const recentBak = join(binDir, ".claudedock.bak-0.9.0-recent");
  writeFileSync(ancientBak, "ancient", "utf8");
  writeFileSync(recentBak, "recent", "utf8");
  const t48h = new Date(nowMs - 48 * 3600 * 1000);
  const t2h = new Date(nowMs - 2 * 3600 * 1000);
  utimesSync(ancientBak, t48h, t48h);
  utimesSync(recentBak, t2h, t2h);

  const goodBin = new TextEncoder().encode("#!/bin/sh\necho claudedock 9.8.0\n");
  const zipBytes = zipSync({ claudedock: goodBin });
  const asset = {
    name: "claudedock-agent-v9.8.0-linux-x64.zip",
    url: "https://dl.test/good-agent.zip",
    size: zipBytes.byteLength,
    sha256: sha(zipBytes),
  };
  const stages: UpdateProgressStage[] = [];
  let stopped = 0;
  let started = 0;

  const res = await applyCoreUpdate(home, "9.8.0", asset, {
    fetchFn: (async () => new Response(zipBytes)) as unknown as typeof fetch,
    platform: "linux",
    targetBinaryPath: targetExe,
    now: () => nowMs,
    stopDaemonFn: async () => { stopped++; },
    startDaemonFn: async () => { started++; },
    probeDaemonFn: async () => true,
    restartProbeTimeoutMs: 500,
    restartProbeIntervalMs: 20,
    onProgress: (stage) => stages.push(stage),
  });

  expect(stopped).toBe(1);
  expect(started).toBe(1);
  expect(stages).toEqual(["downloading", "verifying", "verifying", "installing", "restarting"]);
  expect(readFileSync(targetExe, "utf8")).toContain("claudedock 9.8.0");
  expect((statSync(targetExe).mode & 0o111) !== 0).toBe(true);
  expect(res.backupPath).toBeTruthy();
  expect(existsSync(res.backupPath!)).toBe(true);
  expect(readFileSync(res.backupPath!, "utf8")).toContain("old-1.0.0");
  // 48h 前陈旧备份被清理，2h 前备份与最新备份均保留
  expect(existsSync(ancientBak)).toBe(false);
  expect(existsSync(recentBak)).toBe(true);

  // 即使唯一一份备份已超过 24h，cleanupOldPosixBackups 也必须始终保留最新一份
  const soloDir = tmpDir("upd-posix-solo");
  dirs.push(soloDir);
  const onlyBak = join(soloDir, ".claudedock.bak-1.0.0-only");
  writeFileSync(onlyBak, "only", "utf8");
  utimesSync(onlyBak, t48h, t48h);
  cleanupOldPosixBackups(soloDir, "claudedock", nowMs);
  expect(existsSync(onlyBak)).toBe(true);
});

test("POSIX 重启健康探测失败时自动原子回滚并重拉旧版（rolledBack: true）", async () => {
  const root = tmpDir("upd-posix-rollback");
  dirs.push(root);
  const home = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const targetExe = join(binDir, "claudedock");
  writeFileSync(targetExe, "#!/bin/sh\necho old-stable-1.0.0\n", "utf8");
  chmodSync(targetExe, 0o755);

  const flakyNewBin = new TextEncoder().encode("#!/bin/sh\necho new-broken-9.7.0\n");
  const zipBytes = zipSync({ claudedock: flakyNewBin });
  const asset = {
    name: "claudedock-agent-v9.7.0-linux-x64.zip",
    url: "https://dl.test/flaky-agent.zip",
    size: zipBytes.byteLength,
    sha256: sha(zipBytes),
  };

  let startCalls = 0;
  let caught: unknown;
  try {
    await applyCoreUpdate(home, "9.7.0", asset, {
      fetchFn: (async () => new Response(zipBytes)) as unknown as typeof fetch,
      platform: "linux",
      targetBinaryPath: targetExe,
      stopDaemonFn: async () => undefined,
      startDaemonFn: async () => { startCalls++; },
      probeDaemonFn: async () => false, // 模拟新版守护进程启动后始终无法通过健康探测
      restartProbeTimeoutMs: 60,
      restartProbeIntervalMs: 15,
    });
  } catch (e) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(UpdateApplyError);
  expect((caught as UpdateApplyError).rolledBack).toBe(true);
  expect(startCalls).toBe(2); // 第 1 次尝试启新版，第 2 次回滚后拉起旧版
  // 目标二进制已被原子还原为旧稳定版本
  expect(readFileSync(targetExe, "utf8")).toContain("old-stable-1.0.0");
});

test("inDaemon 模式下不自杀，推送 restarting 后派发 detached __finish-update 交接；runFinishUpdate 探测失败自动回滚", async () => {
  const root = tmpDir("upd-posix-handoff");
  dirs.push(root);
  const home = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const targetExe = join(binDir, "claudedock");
  writeFileSync(targetExe, "#!/bin/sh\necho old-daemon-1.0.0\n", "utf8");
  chmodSync(targetExe, 0o755);

  const newBin = new TextEncoder().encode("#!/bin/sh\necho new-daemon-9.6.0\n");
  const zipBytes = zipSync({ claudedock: newBin });
  const asset = {
    name: "claudedock-agent-v9.6.0-linux-x64.zip",
    url: "https://dl.test/handoff-agent.zip",
    size: zipBytes.byteLength,
    sha256: sha(zipBytes),
  };

  let stoppedDirectly = 0;
  let spawned: FinishUpdateSpawnArgs | null = null;
  const res = await applyCoreUpdate(home, "9.6.0", asset, {
    fetchFn: (async () => new Response(zipBytes)) as unknown as typeof fetch,
    platform: "linux",
    targetBinaryPath: targetExe,
    inDaemon: true,
    handoffFlushMs: 0,
    isAutostartEnabledFn: () => false,
    stopDaemonFn: async () => { stoppedDirectly++; },
    spawnFinishUpdateFn: (args) => { spawned = args; },
  });

  expect(res.handoffSpawned).toBe(true);
  expect(stoppedDirectly).toBe(0); // 绝不能在 daemon 进程内直接停自己
  expect(spawned).not.toBeNull();
  expect(spawned!.target).toBe(targetExe);
  expect(spawned!.backup).toBe(res.backupPath!);
  expect(spawned!.home).toBe(home);
  expect(readFileSync(targetExe, "utf8")).toContain("new-daemon-9.6.0");

  // 模拟独立恢复子进程执行 runFinishUpdate：新版健康探测失败 -> 自动原子还原旧版并重启
  let finishStops = 0;
  let finishStarts = 0;
  const finishRes = await runFinishUpdate({
    target: spawned!.target,
    backup: spawned!.backup,
    home: spawned!.home,
    oldPid: 0,
    serviceManaged: false,
    probeTimeoutMs: 50,
    probeIntervalMs: 10,
    stopDaemonFn: async () => { finishStops++; },
    startDaemonFn: async () => { finishStarts++; },
    probeDaemonFn: async () => false,
    sleepFn: async () => undefined,
  });

  expect(finishRes).toEqual({ ok: false, rolledBack: true });
  expect(finishStops).toBe(1);
  expect(finishStarts).toBe(2);
  expect(readFileSync(targetExe, "utf8")).toContain("old-daemon-1.0.0");
});

test("Windows 非产品独立二进制模式定位 dirname(execPath) 并支持完整多文件热替换", async () => {
  const root = tmpDir("upd-win-standalone");
  dirs.push(root);
  const home = join(root, "home");
  const appDir = join(root, "app");
  mkdirSync(home, { recursive: true });
  mkdirSync(appDir, { recursive: true });
  const exePath = join(appDir, "claudedock.exe");
  writeFileSync(exePath, "OLD-STANDALONE-EXE", "utf8");
  writeFileSync(join(appDir, "conpty.dll"), "OLD-STANDALONE-DLL", "utf8");

  const te = new TextEncoder();
  const zipBytes = zipSync({
    "claudedock.exe": te.encode("NEW-STANDALONE-EXE"),
    "conpty.dll": te.encode("NEW-STANDALONE-DLL"),
    "OpenConsole.exe": te.encode("NEW-STANDALONE-OC"),
  });
  const asset = {
    name: "claudedock-core-v9.2.0-win-x64.zip",
    url: "https://dl.test/win-standalone.zip",
    size: zipBytes.byteLength,
    sha256: sha(zipBytes),
  };

  let smokeCheckedPath = "";
  const res = await applyCoreUpdate(home, "9.2.0", asset, {
    fetchFn: (async () => new Response(zipBytes)) as unknown as typeof fetch,
    platform: "win32",
    execPath: exePath,
    smokeTestFn: async (p) => { smokeCheckedPath = p; return { ok: true, output: "9.2.0" }; },
    stopDaemonFn: async () => undefined,
    startDaemonFn: async () => undefined,
  });

  expect(smokeCheckedPath).toContain(join(appDir, ".update-stage-"));
  expect(readFileSync(exePath, "utf8")).toBe("NEW-STANDALONE-EXE");
  expect(readFileSync(join(appDir, "conpty.dll"), "utf8")).toBe("NEW-STANDALONE-DLL");
  expect(readFileSync(join(appDir, "OpenConsole.exe"), "utf8")).toBe("NEW-STANDALONE-OC");
  expect(existsSync(join(home, "claudedock.exe"))).toBe(false);
  expect(readFileSync(join(res.backupDir, "claudedock.exe"), "utf8")).toBe("OLD-STANDALONE-EXE");
  expect(readFileSync(join(res.backupDir, "conpty.dll"), "utf8")).toBe("OLD-STANDALONE-DLL");
  expect(readdirSync(appDir).filter((n) => n.startsWith(".update-stage-"))).toEqual([]);
});

test("Windows 冒烟预检失败时立即清理暂存目录并中止，绝不触碰现网文件或停守护进程", async () => {
  const { root, home } = setupProductDir();
  const te = new TextEncoder();
  const zipBytes = zipSync({
    "claudedock.exe": te.encode("CORRUPTED-EXE"),
    "conpty.dll": te.encode("CORRUPTED-DLL"),
  });
  const asset = {
    name: "claudedock-core-v9.3.0-win-x64.zip",
    url: "https://dl.test/win-bad-smoke.zip",
    size: zipBytes.byteLength,
    sha256: sha(zipBytes),
  };

  let stopped = 0;
  let caught: unknown;
  try {
    await applyCoreUpdate(home, "9.3.0", asset, {
      fetchFn: (async () => new Response(zipBytes)) as unknown as typeof fetch,
      platform: "win32",
      smokeTestFn: async () => ({ ok: false, exitCode: 1, error: "smoke failed" }),
      stopDaemonFn: async () => { stopped++; },
    });
  } catch (e) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(UpdateApplyError);
  expect((caught as UpdateApplyError).rolledBack).toBe(false);
  expect((caught as Error).message).toContain("冒烟预检失败");
  expect(stopped).toBe(0);
  expect(readFileSync(join(root, "core", "demo-agent.exe"), "utf8")).toBe("OLD-EXE-BINARY");
  expect(readFileSync(join(root, "core", "conpty.dll"), "utf8")).toBe("OLD-CONPTY");
  expect(readdirSync(join(root, "core")).filter((n) => n.startsWith(".update-stage-"))).toEqual([]);
});

test("Windows 多文件事务替换中途失败自动全量回滚并清理暂存目录", async () => {
  const { root, home } = setupProductDir();
  const te = new TextEncoder();
  const zipBytes = zipSync({
    "claudedock.exe": te.encode("NEW-EXE-MIDFAIL"),
    "conpty.dll": te.encode("NEW-DLL-MIDFAIL"),
    "OpenConsole.exe": te.encode("NEW-OC-MIDFAIL"),
  });
  const asset = {
    name: "claudedock-core-v9.3.1-win-x64.zip",
    url: "https://dl.test/win-midfail.zip",
    size: zipBytes.byteLength,
    sha256: sha(zipBytes),
  };

  let caught: unknown;
  let failedOnce = false;
  try {
    await applyCoreUpdate(home, "9.3.1", asset, {
      fetchFn: (async () => new Response(zipBytes)) as unknown as typeof fetch,
      platform: "win32",
      smokeTestFn: async () => ({ ok: true, output: "9.3.1" }),
      stopDaemonFn: async () => undefined,
      renameSyncFn: (src, dest) => {
        // 模拟把暂存的新 conpty.dll 放入 coreDir 时发生不可恢复错误
        if (!failedOnce && src.includes(".update-stage-") && dest.endsWith("conpty.dll")) {
          failedOnce = true;
          const err = new Error("ENOENT simulated") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        renameSync(src, dest);
      },
    });
  } catch (e) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(UpdateApplyError);
  expect((caught as UpdateApplyError).rolledBack).toBe(true);
  expect(readFileSync(join(root, "core", "demo-agent.exe"), "utf8")).toBe("OLD-EXE-BINARY");
  expect(readFileSync(join(root, "core", "conpty.dll"), "utf8")).toBe("OLD-CONPTY");
  expect(existsSync(join(root, "core", "OpenConsole.exe"))).toBe(false);
  expect(readdirSync(join(root, "core")).filter((n) => n.startsWith(".update-stage-"))).toEqual([]);
});

test("Windows inDaemon 防自杀交接 __finish-update 与多文件健康探测失败全量回滚", async () => {
  const { root, home } = setupProductDir();
  writeFileSync(join(root, "core", "OpenConsole.exe"), "OLD-OC", "utf8");
  const te = new TextEncoder();
  const zipBytes = zipSync({
    "claudedock.exe": te.encode("NEW-WIN-DAEMON-9.4.0"),
    "conpty.dll": te.encode("NEW-WIN-CONPTY-9.4.0"),
    "OpenConsole.exe": te.encode("NEW-WIN-OC-9.4.0"),
  });
  const asset = {
    name: "claudedock-core-v9.4.0-win-x64.zip",
    url: "https://dl.test/win-handoff.zip",
    size: zipBytes.byteLength,
    sha256: sha(zipBytes),
  };

  let stoppedDirectly = 0;
  let spawned: FinishUpdateSpawnArgs | null = null;
  const stages: UpdateProgressStage[] = [];

  const res = await applyCoreUpdate(home, "9.4.0", asset, {
    fetchFn: (async () => new Response(zipBytes)) as unknown as typeof fetch,
    platform: "win32",
    inDaemon: true,
    handoffFlushMs: 0,
    smokeTestFn: async () => ({ ok: true, output: "9.4.0" }),
    stopDaemonFn: async () => { stoppedDirectly++; },
    spawnFinishUpdateFn: (args) => { spawned = args; },
    onProgress: (stage) => stages.push(stage),
  });

  expect(res.handoffSpawned).toBe(true);
  expect(stoppedDirectly).toBe(0);
  expect(stages).toContain("restarting");
  expect(spawned).not.toBeNull();
  expect(spawned!.platform).toBe("win32");
  expect(spawned!.serviceManaged).toBe(false);
  expect(spawned!.coreDir).toBe(join(root, "core"));
  expect(spawned!.backupDir).toBe(res.backupDir);
  expect(spawned!.files).toEqual(expect.arrayContaining(["demo-agent.exe", "conpty.dll", "OpenConsole.exe"]));
  expect(readFileSync(join(root, "core", "demo-agent.exe"), "utf8")).toBe("NEW-WIN-DAEMON-9.4.0");
  expect(readFileSync(join(root, "core", "conpty.dll"), "utf8")).toBe("NEW-WIN-CONPTY-9.4.0");
  expect(readFileSync(join(root, "core", "OpenConsole.exe"), "utf8")).toBe("NEW-WIN-OC-9.4.0");

  // 模拟独立 __finish-update 恢复子进程：即使误传 serviceManaged=true 在 win32 下也强制直接拉新；探测失败后全量回滚多文件
  let finishStops = 0;
  let finishStarts = 0;
  const finishRes = await runFinishUpdate({
    target: spawned!.target,
    backup: spawned!.backup,
    backupDir: spawned!.backupDir,
    coreDir: spawned!.coreDir,
    files: spawned!.files,
    platform: "win32",
    home: spawned!.home,
    oldPid: 0,
    serviceManaged: true,
    probeTimeoutMs: 50,
    probeIntervalMs: 10,
    stopDaemonFn: async () => { finishStops++; },
    startDaemonFn: async () => { finishStarts++; },
    probeDaemonFn: async () => false,
    sleepFn: async () => undefined,
  });

  expect(finishRes).toEqual({ ok: false, rolledBack: true });
  expect(finishStops).toBe(1);
  expect(finishStarts).toBe(2);
  expect(readFileSync(join(root, "core", "demo-agent.exe"), "utf8")).toBe("OLD-EXE-BINARY");
  expect(readFileSync(join(root, "core", "conpty.dll"), "utf8")).toBe("OLD-CONPTY");
  expect(readFileSync(join(root, "core", "OpenConsole.exe"), "utf8")).toBe("OLD-OC");
  // 未被进程句柄锁定时，rollbackWindowsFiles 会顺带清理 failed-<ts> 目录不留垃圾
  expect(readdirSync(res.backupDir).filter((n) => n.startsWith("failed-"))).toEqual([]);

  // 直接验证 rollbackWindowsFiles 的执行顺序：必须先把运行中/新版 dest 移入 failed-<ts>/，再把 bak 移回 dest
  const rRoot = tmpDir("upd-win-rb-order");
  dirs.push(rRoot);
  const cDir = join(rRoot, "core");
  const bDir = join(rRoot, "bak");
  mkdirSync(cDir, { recursive: true });
  mkdirSync(bDir, { recursive: true });
  writeFileSync(join(cDir, "claudedock.exe"), "NEW-LOCKED", "utf8");
  writeFileSync(join(bDir, "claudedock.exe"), "OLD-GOOD", "utf8");
  const ops: Array<[string, string]> = [];
  const ok = rollbackWindowsFiles(cDir, bDir, ["claudedock.exe"], "t1", (s, d) => {
    ops.push([s, d]);
    renameSync(s, d);
  });
  expect(ok).toBe(true);
  expect(ops).toEqual([
    [join(cDir, "claudedock.exe"), join(bDir, "failed-t1", "claudedock.exe")],
    [join(bDir, "claudedock.exe"), join(cDir, "claudedock.exe")],
  ]);
  expect(readFileSync(join(cDir, "claudedock.exe"), "utf8")).toBe("OLD-GOOD");
});

test("Windows CLI 模式健康探测失败自动多文件全量回滚并重拉旧版", async () => {
  const { root, home } = setupProductDir();
  const te = new TextEncoder();
  const zipBytes = zipSync({
    "claudedock.exe": te.encode("NEW-WIN-FLAKY"),
    "conpty.dll": te.encode("NEW-DLL-FLAKY"),
  });
  const asset = {
    name: "claudedock-core-v9.4.1-win-x64.zip",
    url: "https://dl.test/win-cli-flaky.zip",
    size: zipBytes.byteLength,
    sha256: sha(zipBytes),
  };

  let startCalls = 0;
  let caught: unknown;
  try {
    await applyCoreUpdate(home, "9.4.1", asset, {
      fetchFn: (async () => new Response(zipBytes)) as unknown as typeof fetch,
      platform: "win32",
      smokeTestFn: async () => ({ ok: true, output: "9.4.1" }),
      stopDaemonFn: async () => undefined,
      startDaemonFn: async () => { startCalls++; },
      probeDaemonFn: async () => false,
      restartProbeTimeoutMs: 50,
      restartProbeIntervalMs: 10,
    });
  } catch (e) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(UpdateApplyError);
  expect((caught as UpdateApplyError).rolledBack).toBe(true);
  expect(startCalls).toBe(2);
  expect(readFileSync(join(root, "core", "demo-agent.exe"), "utf8")).toBe("OLD-EXE-BINARY");
  expect(readFileSync(join(root, "core", "conpty.dll"), "utf8")).toBe("OLD-CONPTY");
});
