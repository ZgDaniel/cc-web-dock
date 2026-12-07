/**
 * 全栈版本一致性校验脚本：
 * 验证 packages/shared/src/version.ts（APP_VERSION）、根 package.json、
 * 四个子包 package.json 以及 CHANGELOG.md 首个版本标题全部一致且符合 SemVer 规范。
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP_VERSION, parseSemver } from "../../packages/shared/src/index";

const ROOT = resolve(import.meta.dir, "..", "..");

interface VersionEntry {
  label: string;
  version: string | null;
}

function readPackageVersion(relPath: string): string | null {
  const full = join(ROOT, relPath);
  if (!existsSync(full)) return null;
  const parsed = JSON.parse(readFileSync(full, "utf8")) as { version?: unknown };
  return typeof parsed.version === "string" ? parsed.version.trim() : null;
}

function readChangelogTopVersion(relPath: string): string | null {
  const full = join(ROOT, relPath);
  if (!existsSync(full)) return null;
  const content = readFileSync(full, "utf8").replace(/\r\n/g, "\n");
  const m = /^##\s+v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/m.exec(content);
  return m ? m[1]! : null;
}

function main(): void {
  if (!parseSemver(APP_VERSION)) {
    console.error(`[version:check] FAIL: APP_VERSION ("${APP_VERSION}") is not a valid SemVer string`);
    process.exit(1);
  }

  const entries: VersionEntry[] = [
    { label: "packages/shared/src/version.ts (APP_VERSION)", version: APP_VERSION },
    { label: "package.json", version: readPackageVersion("package.json") },
    { label: "packages/shared/package.json", version: readPackageVersion("packages/shared/package.json") },
    { label: "packages/hub/package.json", version: readPackageVersion("packages/hub/package.json") },
    { label: "packages/agent/package.json", version: readPackageVersion("packages/agent/package.json") },
    { label: "packages/web/package.json", version: readPackageVersion("packages/web/package.json") },
    { label: "CHANGELOG.md (first heading)", version: readChangelogTopVersion("CHANGELOG.md") },
  ];

  const mismatches = entries.filter((e) => e.version !== APP_VERSION);
  if (mismatches.length > 0) {
    console.error(`[version:check] FAIL: expected all sources to match ${APP_VERSION}:`);
    for (const e of entries) {
      const mark = e.version === APP_VERSION ? "OK  " : "DIFF";
      console.error(`  [${mark}] ${e.label}: ${e.version ?? "<missing>"}`);
    }
    process.exit(1);
  }

  console.log(`[version:check] OK: all ${entries.length} sources match v${APP_VERSION}`);
  for (const e of entries) {
    console.log(`  [OK] ${e.label}: ${e.version}`);
  }
}

main();
