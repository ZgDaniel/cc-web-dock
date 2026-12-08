/**
 * 构建 CC-Web Dock 公开 GitHub Release 资产与 latest.json（不含任何私密令牌或个人域名）。
 * 用法：bun tools/package/build-github-release.ts [--repo ZgDaniel/cc-web-dock] [--out <dir>] [--notes "..."]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { zipSync } from "fflate";
import { APP_VERSION, DEFAULT_UPDATE_REPO } from "../../packages/shared/src/index";
import { fetchConpty } from "./fetch-conpty";
import { fetchTerminal } from "./fetch-terminal";
import { compileAgent, guideBytes, noticeText, RELEASE_DIR, sha256, SRC, TMP_DIR } from "./shared";

function argVal(name: string, fallback = ""): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

function walkFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walkFiles(p, base));
    else out.push(relative(base, p).replace(/\\/g, "/"));
  }
  return out;
}

/**
 * 从 CHANGELOG.md 提取指定版本（或顶部首个版本）的变更说明正文作为 latest.json.notes。
 * 匹配类似 `## v1.0.0 (2026-12-07)` 或 `## 1.0.0` 的二级标题，并截取至下一个 `## ` 标题之前。
 */
export function extractChangelogSection(markdown: string, version: string): string {
  const norm = markdown.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  const targetVer = version.trim().replace(/^v/i, "");
  const headingRe = /^##\s+v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/;

  let matchIdx = -1;
  let firstIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = headingRe.exec(lines[i]!.trim());
    if (!m) continue;
    if (firstIdx < 0) firstIdx = i;
    if (m[1] === targetVer) {
      matchIdx = i;
      break;
    }
  }

  const startIdx = matchIdx >= 0 ? matchIdx : firstIdx;
  if (startIdx < 0) return "";

  const body: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]!)) break;
    body.push(lines[i]!);
  }
  return body.join("\n").trim();
}

function resolveReleaseNotes(version: string, cliNotes: string): string {
  if (cliNotes.trim()) return cliNotes.trim();
  const changelogPath = join(SRC, "CHANGELOG.md");
  if (existsSync(changelogPath)) {
    try {
      const extracted = extractChangelogSection(readFileSync(changelogPath, "utf8"), version);
      if (extracted) return extracted;
    } catch { /* fallback below */ }
  }
  return `CC-Web Dock v${version}`;
}

async function main(): Promise<void> {
  const repo = argVal("--repo", DEFAULT_UPDATE_REPO)
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^\/+|\/+$/g, "");
  const tag = `v${APP_VERSION}`;
  const notes = resolveReleaseNotes(APP_VERSION, argVal("--notes", ""));
  const releaseUrl = `https://github.com/${repo}/releases/tag/${tag}`;
  const required = process.argv.includes("--required");
  const minVersion = argVal("--min-version", "").trim();
  const outDir = resolve(argVal("--out", join(RELEASE_DIR, `gh-release-core-${APP_VERSION}`)));
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const stage = join(TMP_DIR, `gh-stage-core-${APP_VERSION}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  // 1. 编译 Windows Agent 核心
  const exePath = join(stage, "claudedock.exe");
  compileAgent(exePath);
  const exeBytes = new Uint8Array(readFileSync(exePath));

  // 2. 准备 ConPTY 与便携 Windows Terminal Preview
  const conptyDir = await fetchConpty();
  const conptyDll = new Uint8Array(readFileSync(join(conptyDir, "conpty.dll")));
  const openConsole = new Uint8Array(readFileSync(join(conptyDir, "OpenConsole.exe")));
  const term = await fetchTerminal();

  const te = new TextEncoder();
  const coreFiles: Record<string, Uint8Array> = {
    "claudedock.exe": exeBytes,
    "conpty.dll": conptyDll,
    "OpenConsole.exe": openConsole,
    "THIRD_PARTY_NOTICES.txt": te.encode(noticeText(false)),
  };

  // Asset 1: 纯核心包（供各产品壳子独立拉取 / 自更新）
  const coreName = `claudedock-core-${tag}-win-x64.zip`;
  const coreZipBytes = zipSync(coreFiles, { level: 6 });
  writeFileSync(join(outDir, coreName), coreZipBytes);

  // Asset 2 & 3: 通用客户端标准包 & -wt 便携终端包（仅含 config.json.example 模板，零私密配置）
  const startBat = te.encode([
    "@echo off",
    "title Claude Dock",
    "\"%~dp0claudedock.exe\" menu",
    "exit /b %errorlevel%",
    "",
  ].join("\r\n"));
  const configExample = te.encode(JSON.stringify({
    hubUrl: "wss://dock.example.com/agent",
    deviceToken: "",
    deviceName: "",
    workDirs: [],
    allowAnyDir: false,
    launcher: "auto",
    e2e: true,
    updateMirror: "",
  }, null, 2) + "\n");
  const readmePath = join(SRC, "README.md");
  const readmeBytes = existsSync(readmePath) ? new Uint8Array(readFileSync(readmePath)) : te.encode("# CC-Web Dock\n");
  const guidePath = join(SRC, "使用说明.txt");

  const stdFiles: Record<string, Uint8Array> = {
    ...coreFiles,
    "start.bat": startBat,
    "config.json.example": configExample,
    "README.md": readmeBytes,
    ...(existsSync(guidePath) ? { "使用说明.txt": guideBytes(readFileSync(guidePath, "utf8")) } : {}),
  };
  const stdName = `claudedock-${tag}-win-x64.zip`;
  const stdZipBytes = zipSync(stdFiles, { level: 6 });
  writeFileSync(join(outDir, stdName), stdZipBytes);

  const wtFiles: Record<string, Uint8Array> = {
    ...stdFiles,
    "THIRD_PARTY_NOTICES.txt": te.encode(noticeText(true)),
  };
  for (const rel of Object.keys(term.files)) {
    wtFiles[`terminal/${rel}`] = new Uint8Array(readFileSync(join(term.dir, rel)));
  }
  wtFiles["terminal/.portable"] = new Uint8Array();
  const wtName = `claudedock-${tag}-win-x64-wt.zip`;
  const wtZipBytes = zipSync(wtFiles, { level: 6 });
  writeFileSync(join(outDir, wtName), wtZipBytes);

  // 3. 构建最新 Web 前端静态产物（显式清空本地 .env.local 覆盖变量，防止私有路径或配置打入公开包）
  const webDist = join(SRC, "packages", "web", "dist");
  const webBuild = Bun.spawnSync([process.execPath, "run", "build:web"], {
    cwd: SRC,
    env: {
      ...process.env,
      VITE_DEV_CONFIG_PATH: "",
      VITE_HUB_TARGET: "",
      VITE_UPDATE_REPO: repo,
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (webBuild.exitCode !== 0) process.exit(webBuild.exitCode ?? 1);
  if (!existsSync(join(webDist, "index.html"))) {
    throw new Error(`Web build finished but ${join(webDist, "index.html")} is missing`);
  }

  // Asset 4: 独立前端静态包（供独立 Nginx 静态部署或 --web-only 更新使用）
  const webFiles: Record<string, Uint8Array> = {};
  for (const rel of walkFiles(webDist)) {
    webFiles[rel] = new Uint8Array(readFileSync(join(webDist, rel)));
  }
  const webName = `cc-web-dock-web-${tag}.zip`;
  const webZipBytes = zipSync(webFiles, { level: 6 });
  writeFileSync(join(outDir, webName), webZipBytes);

  // Asset 5: Linux x64 自托管 Hub 包（含最新 web dist + deploy 模板）
  const hubBin = join(stage, "claudedock-hub");
  const hubBuild = Bun.spawnSync([
    process.execPath, "build", "--compile", "--target=bun-linux-x64",
    join(SRC, "packages", "hub", "src", "main.ts"),
    "--outfile", hubBin,
  ], { cwd: SRC, stdout: "inherit", stderr: "inherit" });
  if (hubBuild.exitCode !== 0) process.exit(hubBuild.exitCode ?? 1);

  const hubFiles: Record<string, Uint8Array> = {
    "claudedock-hub": new Uint8Array(readFileSync(hubBin)),
  };
  for (const [rel, bytes] of Object.entries(webFiles)) {
    hubFiles[`web/${rel}`] = bytes;
  }
  for (const rel of walkFiles(join(SRC, "deploy"))) {
    hubFiles[`deploy/${rel}`] = new Uint8Array(readFileSync(join(SRC, "deploy", rel)));
  }
  const hubName = `claudedock-hub-${tag}-linux-x64.zip`;
  const hubZipBytes = zipSync(hubFiles, { level: 6 });
  writeFileSync(join(outDir, hubName), hubZipBytes);

  // Asset 6: Linux x64 独立 Agent 包（适用于无 PC / 全天候云端 Linux VPS）
  const linuxAgentBin = join(stage, "claudedock");
  const linuxAgentBuild = Bun.spawnSync([
    process.execPath, "build", "--compile", "--target=bun-linux-x64",
    join(SRC, "packages", "agent", "src", "main.ts"),
    "--outfile", linuxAgentBin,
  ], { cwd: SRC, stdout: "inherit", stderr: "inherit" });
  if (linuxAgentBuild.exitCode !== 0) process.exit(linuxAgentBuild.exitCode ?? 1);

  const linuxAgentFiles: Record<string, Uint8Array> = {
    "claudedock": new Uint8Array(readFileSync(linuxAgentBin)),
    "config.json.example": configExample,
    "README.md": readmeBytes,
  };
  const agentServicePath = join(SRC, "deploy", "claudedock-agent.service");
  if (existsSync(agentServicePath)) {
    linuxAgentFiles["deploy/claudedock-agent.service"] = new Uint8Array(readFileSync(agentServicePath));
  }
  const linuxAgentName = `claudedock-agent-${tag}-linux-x64.zip`;
  const linuxAgentZipBytes = zipSync(linuxAgentFiles, { level: 6 });
  writeFileSync(join(outDir, linuxAgentName), linuxAgentZipBytes);

  const dlUrl = (name: string) => `https://github.com/${repo}/releases/download/${tag}/${name}`;
  const assetMeta = (name: string, bytes: Uint8Array) => ({
    name,
    file: name,
    url: dlUrl(name),
    size: bytes.byteLength,
    sha256: sha256(bytes),
  });
  const manifest = {
    schema: 1,
    kind: "core",
    version: APP_VERSION,
    tag,
    publishedAt: new Date().toISOString(),
    releaseUrl,
    notes,
    ...(required ? { required: true } : {}),
    ...(minVersion ? { minVersion } : {}),
    assets: {
      core: assetMeta(coreName, coreZipBytes),
      agentLinux: assetMeta(linuxAgentName, linuxAgentZipBytes),
      standard: assetMeta(stdName, stdZipBytes),
      wt: assetMeta(wtName, wtZipBytes),
      hub: assetMeta(hubName, hubZipBytes),
      web: assetMeta(webName, webZipBytes),
    },
  };
  writeFileSync(join(outDir, "latest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  rmSync(stage, { recursive: true, force: true });

  console.log(`Built public GitHub Release for ${repo} ${tag} -> ${outDir}`);
  for (const [k, v] of Object.entries(manifest.assets)) {
    console.log(`  [${k}] ${v.name}  ${v.size} bytes  sha256 ${v.sha256}`);
  }
}

if (import.meta.main) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
