import { describe, expect, test } from "bun:test";
import { dirShortName } from "../src/lib/format";
import {
  buildCandidateDirs,
  dedupePaths,
  findActiveRootId,
  isSameOrInsidePath,
  isWindowsDriveRoot,
  isWindowsPath,
  normalizeJumpPath,
  normalizePathKey,
  shortDirLabel,
} from "../src/lib/path-utils";
import { recordRecentDir, togglePinDir } from "../src/lib/session-meta";
import {
  DEFAULT_DEV_CONFIG_PATH,
  FALLBACK_DEV_CONFIG_PATH,
  expandSlashMacro,
  getMacroConfigSnapshot,
  resolveEffectiveConfigPath,
  setMacroConfigPath,
  syncHostDevConfigPath,
} from "../src/lib/slash-macros";
import {
  DOM_DELTA_LINE,
  DOM_DELTA_PAGE,
  DOM_DELTA_PIXEL,
  accumulateWheelLines,
  clampScrollLines,
  wheelEventToRawLines,
} from "../src/lib/terminal-wheel";
import { store } from "../src/state/store";

describe("跨平台路径识别、归一化与盘符短标签", () => {
  test("isWindowsPath 与 isWindowsDriveRoot 识别 Windows / POSIX 路径", () => {
    expect(isWindowsPath("C:\\")).toBe(true);
    expect(isWindowsPath("C:/")).toBe(true);
    expect(isWindowsPath("C:")).toBe(true);
    expect(isWindowsPath("d:\\workspace\\acme-api")).toBe(true);
    expect(isWindowsPath("D:/projects/demo")).toBe(true);
    expect(isWindowsPath("  E:\\  ")).toBe(true);

    expect(isWindowsPath("/home/user/app")).toBe(false);
    expect(isWindowsPath("/")).toBe(false);
    expect(isWindowsPath("C:relative")).toBe(false);
    expect(isWindowsPath("")).toBe(false);

    expect(isWindowsDriveRoot("C:\\")).toBe(true);
    expect(isWindowsDriveRoot("d:/")).toBe(true);
    expect(isWindowsDriveRoot("D:")).toBe(true);
    expect(isWindowsDriveRoot("C:\\\\")).toBe(true);
    expect(isWindowsDriveRoot("C:\\Users")).toBe(false);
    expect(isWindowsDriveRoot("/")).toBe(false);
    expect(isWindowsDriveRoot("")).toBe(false);
  });

  test("normalizePathKey 跨平台统一分隔符与大小写策略并保留根目录", () => {
    // Windows 盘符根统一保留反斜杠并小写
    expect(normalizePathKey("C:\\")).toBe("c:\\");
    expect(normalizePathKey("c:/")).toBe("c:\\");
    expect(normalizePathKey("C:")).toBe("c:\\");
    expect(normalizePathKey("C:\\\\\\")).toBe("c:\\");

    // Windows 子路径忽略大小写、统一反斜杠、去尾部斜杠
    expect(normalizePathKey("C:\\Proj")).toBe("c:\\proj");
    expect(normalizePathKey("c:\\proj\\")).toBe("c:\\proj");
    expect(normalizePathKey("C:/Proj/")).toBe("c:\\proj");
    expect(normalizePathKey("C:\\Proj\\\\Sub//")).toBe("c:\\proj\\sub");

    // POSIX 保留大小写敏感并保留根目录 "/"
    expect(normalizePathKey("/")).toBe("/");
    expect(normalizePathKey("///")).toBe("/");
    expect(normalizePathKey("/workspace/demo-app/")).toBe("/workspace/demo-app");
    expect(normalizePathKey("/Workspace/Demo-App/")).toBe("/Workspace/Demo-App");
    expect(normalizePathKey("/Workspace/Demo-App")).not.toBe(normalizePathKey("/workspace/demo-app"));
    expect(normalizePathKey("   ")).toBe("");
  });

  test("shortDirLabel 与 dirShortName 对 Windows 盘符根返回规范盘符，绝不返回空字符串", () => {
    expect(shortDirLabel("C:\\")).toBe("C:\\");
    expect(shortDirLabel("d:/")).toBe("D:\\");
    expect(shortDirLabel("e:")).toBe("E:\\");
    expect(shortDirLabel("C:\\Users\\Alice\\acme-api\\")).toBe("acme-api");
    expect(shortDirLabel("D:/workspace/web-app")).toBe("web-app");
    expect(shortDirLabel("/")).toBe("/");
    expect(shortDirLabel("/workspace/demo-app/")).toBe("demo-app");
    expect(shortDirLabel("")).toBe("");
    expect(shortDirLabel(undefined)).toBe("");

    expect(dirShortName("C:\\")).toBe("C:\\");
    expect(dirShortName("d:/")).toBe("D:\\");
    expect(dirShortName("D:\\projects\\demo\\")).toBe("demo");
    expect(dirShortName("/")).toBe("/");
  });

  test("isSameOrInsidePath 与 findActiveRootId 准确区分盘符根与工作区子目录，避免选中态冲突", () => {
    expect(isSameOrInsidePath("D:\\projects", "D:\\")).toBe(true);
    expect(isSameOrInsidePath("d:/projects/app", "D:\\")).toBe(true);
    expect(isSameOrInsidePath("C:\\projects", "D:\\")).toBe(false);
    expect(isSameOrInsidePath("D:\\workspace-extra", "D:\\workspace")).toBe(false);
    expect(isSameOrInsidePath("/workspace/app", "/")).toBe(true);
    expect(isSameOrInsidePath("/", "/")).toBe(true);

    const roots = [
      { id: "work:acme", path: "D:\\workspace\\acme-api" },
      { id: "drive:c", path: "C:\\" },
      { id: "drive:d", path: "D:\\" },
    ];
    expect(findActiveRootId("D:\\workspace\\acme-api", roots)).toBe("work:acme");
    expect(findActiveRootId("d:/workspace/acme-api/src", roots)).toBe("work:acme");
    expect(findActiveRootId("D:\\projects", roots)).toBe("drive:d");
    expect(findActiveRootId("d:/", roots)).toBe("drive:d");
    expect(findActiveRootId("c:", roots)).toBe("drive:c");
    expect(findActiveRootId("E:\\other", roots)).toBeNull();
  });

  test("normalizeJumpPath 与 dedupePaths", () => {
    expect(normalizeJumpPath("d:")).toBe("D:\\");
    expect(normalizeJumpPath("  D:\\projects  ")).toBe("D:\\projects");
    expect(normalizeJumpPath("/home/user/app")).toBe("/home/user/app");
    expect(normalizeJumpPath("   ")).toBe("");

    expect(dedupePaths(["C:\\Proj", "c:\\proj\\", "C:/Proj/", "D:\\", "d:/"])).toEqual(["C:\\Proj", "D:\\"]);
  });

  test("buildCandidateDirs 与 session-meta 置顶/最近目录按规范路径去重与切换", () => {
    const candidates = buildCandidateDirs({
      cwd: "c:/proj/",
      pinnedDirs: ["C:\\Proj"],
      recentDirs: ["c:\\proj\\", "D:\\workspace\\api"],
      workDirs: ["C:\\Proj\\", "D:/workspace/api/"],
    });
    expect(candidates.map((c) => c.key)).toEqual(["c:\\proj", "d:\\workspace\\api"]);
    expect(candidates[0]!.tag).toBe("pinned");
    expect(candidates[1]!.tag).toBe("recent");

    // 验证 session-meta 在服务端 workspace 模式下大小写/斜杠异形路径能准确取消置顶且不重复记录
    store.set({
      workspace: {
        version: 1,
        updatedAt: Date.now(),
        groups: [],
        sessions: {},
        pinnedDirs: ["C:\\Proj"],
        recentDirs: ["C:\\Proj"],
      },
    });

    togglePinDir("c:/proj/");
    expect(store.getSnapshot().workspace?.pinnedDirs).toEqual([]);

    togglePinDir("D:\\Apps\\Demo");
    expect(store.getSnapshot().workspace?.pinnedDirs).toEqual(["D:\\Apps\\Demo"]);
    togglePinDir("d:\\apps\\demo\\");
    expect(store.getSnapshot().workspace?.pinnedDirs).toEqual([]);

    recordRecentDir("c:/proj/");
    expect(store.getSnapshot().workspace?.recentDirs).toEqual(["c:/proj/"]);
    recordRecentDir("C:\\Proj\\");
    expect(store.getSnapshot().workspace?.recentDirs).toEqual(["C:\\Proj\\"]);
  });
});

describe("网页实时终端桌面端滚轮折算（terminal-wheel）", () => {
  test("像素模式（DOM_DELTA_PIXEL）保持正确正负方向与小数余量累计", () => {
    // 向上滚（deltaY < 0）-> deltaLines < 0（向上翻阅历史）
    const up = accumulateWheelLines(0, { deltaY: -100, deltaMode: DOM_DELTA_PIXEL });
    expect(up.lines).toBe(-3);
    expect(Math.abs(up.remainder)).toBeLessThan(1e-9);

    // 向下滚（deltaY > 0）-> deltaLines > 0（向下回底部）
    const down = accumulateWheelLines(0, { deltaY: 100, deltaMode: DOM_DELTA_PIXEL });
    expect(down.lines).toBe(3);
    expect(Math.abs(down.remainder)).toBeLessThan(1e-9);

    // 触控板微幅连续滑动（-10px × 4）累计余量直到满 1 行
    let rem = 0;
    const emitted: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = accumulateWheelLines(rem, { deltaY: -10, deltaMode: DOM_DELTA_PIXEL });
      rem = r.remainder;
      emitted.push(r.lines);
    }
    expect(emitted).toEqual([0, 0, 0, -1]);
    expect(rem).toBeLessThan(0);

    // 反向滚动自动清空旧方向残余，不滞后
    const reversed = accumulateWheelLines(rem, { deltaY: 35, deltaMode: DOM_DELTA_PIXEL });
    expect(reversed.lines).toBe(1);
    expect(reversed.remainder).toBeGreaterThan(0);
  });

  test("行模式（DOM_DELTA_LINE）与页模式（DOM_DELTA_PAGE）折算正确", () => {
    expect(accumulateWheelLines(0, { deltaY: -3, deltaMode: DOM_DELTA_LINE }).lines).toBe(-3);
    expect(accumulateWheelLines(0, { deltaY: 4, deltaMode: DOM_DELTA_LINE }).lines).toBe(4);

    expect(accumulateWheelLines(0, { deltaY: -1, deltaMode: DOM_DELTA_PAGE, pageRows: 24 }).lines).toBe(-22);
    expect(accumulateWheelLines(0, { deltaY: 1, deltaMode: DOM_DELTA_PAGE, pageRows: 30 }).lines).toBe(28);
  });

  test("单次增量钳制在 [-60, 60] 且非法/零值安全返回 0", () => {
    expect(clampScrollLines(150)).toBe(60);
    expect(clampScrollLines(-150)).toBe(-60);
    expect(clampScrollLines(Number.NaN)).toBe(0);

    expect(accumulateWheelLines(0, { deltaY: -99999, deltaMode: DOM_DELTA_PIXEL }).lines).toBe(-60);
    expect(accumulateWheelLines(0, { deltaY: 200, deltaMode: DOM_DELTA_LINE }).lines).toBe(60);
    expect(wheelEventToRawLines({ deltaY: 0, deltaMode: DOM_DELTA_PIXEL })).toBe(0);
    expect(wheelEventToRawLines({ deltaY: Number.NaN, deltaMode: DOM_DELTA_PIXEL })).toBe(0);
  });
});

describe("快捷指令凭据路径跨平台同步与 {{configPath}} 非空展开", () => {
  test("resolveEffectiveConfigPath 与 expandSlashMacro 绝不展开为空字符串并支持 Windows 主机路径同步", () => {
    const prev = getMacroConfigSnapshot();
    try {
      // 1. 未自定义且无主机路径时，回退至编译期默认值或跨平台兜底路径，绝不为空
      expect(resolveEffectiveConfigPath({ configPath: "", hostDefaultPath: "" })).toBe(
        DEFAULT_DEV_CONFIG_PATH || FALLBACK_DEV_CONFIG_PATH,
      );

      // 2. 同步 Windows 主机通过 devconfig.result 返回的真实默认路径（优先级高于编译期默认值）
      const winPath = "C:\\Users\\alice\\.config\\cc-web-dock\\dev.json";
      setMacroConfigPath("");
      syncHostDevConfigPath(winPath);

      const expandedDefault = expandSlashMacro("/cf 列出域名");
      expect(expandedDefault.matched).toBe(true);
      if (expandedDefault.matched) {
        expect(expandedDefault.expanded).toContain(winPath);
        expect(expandedDefault.expanded).not.toContain("{{configPath}}");
        expect(expandedDefault.expanded).not.toContain("查看  中的");
      }

      // 3. 用户显式自定义路径时优先使用自定义路径，且同步主机路径不会覆盖用户自定义值
      const customPath = "D:\\secure\\dev.json";
      setMacroConfigPath(customPath);
      syncHostDevConfigPath("C:\\Users\\bob\\.config\\cc-web-dock\\dev.json");
      expect(getMacroConfigSnapshot().configPath).toBe(customPath);

      const expandedCustom = expandSlashMacro("/ssh 检查节点");
      expect(expandedCustom.matched).toBe(true);
      if (expandedCustom.matched) {
        expect(expandedCustom.expanded).toContain(customPath);
      }

      // 4. 清空自定义路径后自动回落到最新同步的主机默认路径
      setMacroConfigPath("");
      expect(resolveEffectiveConfigPath(getMacroConfigSnapshot())).toBe(
        "C:\\Users\\bob\\.config\\cc-web-dock\\dev.json",
      );
    } finally {
      setMacroConfigPath(prev.configPath);
      if (prev.hostDefaultPath) syncHostDevConfigPath(prev.hostDefaultPath);
    }
  });
});
