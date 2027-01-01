import { test, expect, afterAll } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, parseConfig, ConfigError, buildAccessUrl, writeAccessUrl, DEFAULT_CONFIG } from "../src/config";
import { computeFingerprintDetailed, ensureIdentity, rotateIdentity, ensureLocal, sha256HexSync } from "../src/identity";
import { tmpDir, cleanupDir } from "./util";

const dir = tmpDir("p4s2");
afterAll(() => cleanupDir(dir));
const FP = "a".repeat(64);

test("首次生成完整身份，再次不变", () => {
  const id1 = ensureIdentity(dir, { fingerprint: FP });
  expect(id1.deviceId).toMatch(/^pc-[0-9a-f]{32}$/);
  expect(id1.deviceKey).toMatch(/^[0-9a-f]{64}$/);
  expect(id1.accessToken).toMatch(/^[0-9a-f]{64}$/);
  expect(id1.fingerprint).toBe(FP);
  const id2 = ensureIdentity(dir, { fingerprint: FP });
  expect(id2).toEqual(id1);
});

test("指纹变化重新生成全部；只删 accessToken 只补该字段；非法字段补发", () => {
  const before = ensureIdentity(dir, { fingerprint: FP });
  const changed = ensureIdentity(dir, { fingerprint: "b".repeat(64) });
  expect(changed.deviceId).not.toBe(before.deviceId);
  expect(changed.accessToken).not.toBe(before.accessToken);
  // 回到 FP 并删 accessToken
  const base = ensureIdentity(dir, { fingerprint: FP });
  const file = join(dir, "state", "identity.json");
  const raw = JSON.parse(readFileSync(file, "utf8")); delete raw.accessToken;
  writeFileSync(file, JSON.stringify(raw));
  const fixed = ensureIdentity(dir, { fingerprint: FP });
  expect(fixed.deviceId).toBe(base.deviceId);
  expect(fixed.deviceKey).toBe(base.deviceKey);
  expect(fixed.accessToken).toMatch(/^[0-9a-f]{64}$/);
  expect(fixed.accessToken).not.toBe(base.accessToken);
  const raw2 = JSON.parse(readFileSync(file, "utf8")); raw2.deviceKey = "bad";
  writeFileSync(file, JSON.stringify(raw2));
  const fixed2 = ensureIdentity(dir, { fingerprint: FP });
  expect(fixed2.deviceKey).not.toBe("bad");
  expect(fixed2.deviceId).toBe(base.deviceId);
});

test("rotate 只换 accessToken 与 e2eKey；local 生成", () => {
  const before = ensureIdentity(dir, { fingerprint: FP });
  const rot = rotateIdentity(dir, { fingerprint: FP });
  expect(rot.deviceId).toBe(before.deviceId);
  expect(rot.deviceKey).toBe(before.deviceKey);
  expect(rot.accessToken).not.toBe(before.accessToken);
  expect(rot.e2eKey).not.toBe(before.e2eKey);
  const local = ensureLocal(dir);
  expect(local.port).toBe(0);
  expect(local.secret).toMatch(/^[0-9a-f]{64}$/);
  expect(ensureLocal(dir)).toEqual(local);
});

test("access-url 推导 https/http 与 k", () => {
  expect(buildAccessUrl("wss://h.example.com/agent", "tok", "key", true)).toBe("https://h.example.com/#t=tok&k=key");
  expect(buildAccessUrl("ws://localhost:3091/agent", "tok", "key", false)).toBe("http://localhost:3091/#t=tok");
  const id = ensureIdentity(dir, { fingerprint: FP });
  const url = writeAccessUrl(dir, { ...DEFAULT_CONFIG, hubUrl: "wss://h.example.com/agent", e2e: true }, id);
  expect(url).toBe(`https://h.example.com/#t=${id.accessToken}&k=${id.e2eKey}`);
  expect(readFileSync(join(dir, "state", "access-url.txt"), "utf8")).toBe(url);
  expect(existsSync(join(dir, "config.json.tmp"))).toBe(false);
});

test("配置缺字段补默认值，未知字段保留，类型错误报字段", () => {
  expect(parseConfig({}).hubUrl).toBe(DEFAULT_CONFIG.hubUrl);
  expect(parseConfig({}).notify.doneMinSeconds).toBe(30);
  const withExtra = parseConfig({ deviceName: "pc1", customX: 1 });
  expect(withExtra.deviceName).toBe("pc1");
  expect((withExtra as Record<string, unknown>).customX).toBe(1);
  // claudeArgs 去重 skip，冲突报 claudeArgs
  expect(parseConfig({ claudeArgs: ["--dangerously-skip-permissions", "--model", "x"] }).claudeArgs).toEqual(["--model", "x"]);
  expect(() => parseConfig({ claudeArgs: ["--permission-mode", "default"] })).toThrow(ConfigError);
  try { parseConfig({ claudeArgs: ["--allow-dangerously-skip-permissions"] }); expect.unreachable(); } catch (e) { expect((e as ConfigError).field).toBe("claudeArgs"); expect((e as ConfigError).exitCode).toBe(2); }
  try { parseConfig({ workDirs: "nope" }); expect.unreachable(); } catch (e) { expect((e as ConfigError).field).toBe("workDirs"); }
  writeFileSync(join(dir, "config.json"), JSON.stringify({ launcher: "wt" }));
  expect(loadConfig(dir).launcher).toBe("wt");
});

test("Windows 指纹采集偶发失败时不重置已有身份，恢复后平滑升级指纹", () => {
  const winEnv = { COMPUTERNAME: "DAN-LAPTOP", USERNAME: "dan" } as NodeJS.ProcessEnv;
  const goodRun = (cmd: string[]) => {
    if (cmd[0] === "reg") return "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    11111111-2222-3333-4444-555555555555\r\n";
    if (cmd[0] === "whoami") return '"DAN-LAPTOP\\dan, jr","S-1-5-21-100-200-300-1001"\r\n';
    return "";
  };
  const failWhoami = (cmd: string[]) => (cmd[0] === "reg" ? goodRun(cmd) : "");
  const failBoth = () => { throw new Error("spawn failed"); };

  const goodProbe = computeFingerprintDetailed(goodRun, "win32", winEnv);
  expect(goodProbe.reliable).toBe(true);
  expect(goodProbe.fingerprint).toBe(sha256HexSync("11111111-2222-3333-4444-555555555555|S-1-5-21-100-200-300-1001"));

  const degradedProbe = computeFingerprintDetailed(failWhoami, "win32", winEnv);
  expect(degradedProbe.reliable).toBe(false);
  expect(degradedProbe.fingerprint).not.toBe(goodProbe.fingerprint);

  // 场景 1：正常创建后，某次启动 whoami/reg 失败 -> 不应重置 deviceId / accessToken
  const d1 = tmpDir("win-fp-keep");
  try {
    const id1 = ensureIdentity(d1, { fingerprintProbe: () => goodProbe });
    const id2 = ensureIdentity(d1, { fingerprintProbe: () => degradedProbe });
    expect(id2).toEqual(id1);
    const id3 = ensureIdentity(d1, { fingerprintProbe: () => computeFingerprintDetailed(failBoth, "win32", winEnv) });
    expect(id3).toEqual(id1);

    // 换到另一台机器（可靠指纹不同）-> 应重新生成全部身份
    const otherProbe = computeFingerprintDetailed(
      (cmd) => (cmd[0] === "reg"
        ? "    MachineGuid    REG_SZ    99999999-8888-7777-6666-555555555555\r\n"
        : '"OTHER\\bob","S-1-5-21-999-888-777-1002"\r\n'),
      "win32",
      { COMPUTERNAME: "OTHER", USERNAME: "bob" } as NodeJS.ProcessEnv,
    );
    expect(otherProbe.reliable).toBe(true);
    const id4 = ensureIdentity(d1, { fingerprintProbe: () => otherProbe });
    expect(id4.deviceId).not.toBe(id1.deviceId);
    expect(id4.accessToken).not.toBe(id1.accessToken);
    expect(id4.fingerprint).toBe(otherProbe.fingerprint);
  } finally {
    cleanupDir(d1);
  }

  // 场景 2：首次创建时处于退化状态，后续恢复可靠探针 -> 保留 deviceId/accessToken，仅升级 fingerprint
  const d2 = tmpDir("win-fp-heal");
  try {
    const init = ensureIdentity(d2, { fingerprintProbe: () => degradedProbe });
    expect(init.fingerprint).toBe(degradedProbe.fingerprint);
    const healed = ensureIdentity(d2, { fingerprintProbe: () => goodProbe });
    expect(healed.deviceId).toBe(init.deviceId);
    expect(healed.deviceKey).toBe(init.deviceKey);
    expect(healed.accessToken).toBe(init.accessToken);
    expect(healed.e2eKey).toBe(init.e2eKey);
    expect(healed.fingerprint).toBe(goodProbe.fingerprint);
  } finally {
    cleanupDir(d2);
  }
});
