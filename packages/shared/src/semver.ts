/**
 * 标准 SemVer 2.0.0 版本号解析与语义化比较工具：
 * - 支持可选 v/V 前缀（如 v1.2.10）
 * - 支持多段数字（如 1.2.10 > 1.2.9、1.2 等价于 1.2.0）
 * - 完整支持 prerelease 排序（1.0.0 > 1.0.0-rc.1 > 1.0.0-beta.2 > 1.0.0-beta.1；数字标识符低于非数字标识符）
 * - 忽略 +build 元数据（遵循 SemVer 2.0.0 规范）
 */

export interface ParsedSemver {
  core: number[];
  prerelease: string[];
}

const CORE_RE = /^\d+(?:\.\d+)*$/;
const PRE_ID_RE = /^[0-9A-Za-z-]+$/;
const BUILD_RE = /^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/;
const DIGITS_RE = /^\d+$/;

/** 解析语义化版本号；非法/未知格式返回 null */
export function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s) return null;
  if (s[0] === "v" || s[0] === "V") s = s.slice(1);
  if (!s) return null;

  const plusIdx = s.indexOf("+");
  if (plusIdx >= 0) {
    const build = s.slice(plusIdx + 1);
    if (!build || !BUILD_RE.test(build)) return null;
    s = s.slice(0, plusIdx);
  }

  const dashIdx = s.indexOf("-");
  const coreRaw = dashIdx >= 0 ? s.slice(0, dashIdx) : s;
  const preRaw = dashIdx >= 0 ? s.slice(dashIdx + 1) : undefined;

  if (!CORE_RE.test(coreRaw)) return null;
  const core = coreRaw.split(".").map((seg) => Number.parseInt(seg, 10));
  if (core.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;

  let prerelease: string[] = [];
  if (preRaw !== undefined) {
    if (!preRaw) return null;
    prerelease = preRaw.split(".");
    if (prerelease.some((part) => !part || !PRE_ID_RE.test(part))) return null;
  }

  return { core, prerelease };
}

function compareParsed(a: ParsedSemver, b: ParsedSemver): number {
  const coreLen = Math.max(a.core.length, b.core.length, 3);
  for (let i = 0; i < coreLen; i++) {
    const da = a.core[i] ?? 0;
    const db = b.core[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }

  const aHasPre = a.prerelease.length > 0;
  const bHasPre = b.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre) return 1;
  if (!bHasPre) return -1;

  const preLen = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < preLen; i++) {
    const ia = a.prerelease[i]!;
    const ib = b.prerelease[i]!;
    if (ia === ib) continue;
    const aNum = DIGITS_RE.test(ia);
    const bNum = DIGITS_RE.test(ib);
    if (aNum && bNum) {
      const ba = BigInt(ia);
      const bb = BigInt(ib);
      if (ba > bb) return 1;
      if (ba < bb) return -1;
      continue;
    }
    if (aNum) return -1;
    if (bNum) return 1;
    return ia < ib ? -1 : 1;
  }

  if (a.prerelease.length > b.prerelease.length) return 1;
  if (a.prerelease.length < b.prerelease.length) return -1;
  return 0;
}

/** 比较两个语义化版本号：a > b 返回 1，a < b 返回 -1，相等或任一方非法返回 0 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  return compareParsed(pa, pb);
}

/** 严格语义化判定 remote 是否比 current 更新（非法或未知版本安全兜底返回 false） */
export function isNewerVersion(remote: string, current: string): boolean {
  const pr = parseSemver(remote);
  const pc = parseSemver(current);
  if (!pr || !pc) return false;
  return compareParsed(pr, pc) > 0;
}
