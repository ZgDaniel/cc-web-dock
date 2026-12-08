import { describe, expect, test } from "bun:test";
import type { FileRoot } from "@claudedock/shared";
import {
  filterBrowseRoots,
  isDriveFileRoot,
  partitionBrowseRoots,
  pickDefaultBrowseRoot,
} from "../src/components/files/FileDrawer";
import { findActiveRootId } from "../src/lib/path-utils";

function makeRoot(partial: Partial<FileRoot> & Pick<FileRoot, "id" | "kind" | "path">): FileRoot {
  return {
    label: partial.label ?? partial.path,
    readOnly: partial.readOnly ?? false,
    ...partial,
  };
}

describe("FileDrawer 工作区根目录过滤与分组", () => {
  test("彻底剔除 uploads 与任意数量的 artifact_dir，保留 cwd、work 与 Windows drive:", () => {
    const rawRoots: FileRoot[] = [
      makeRoot({ id: "artifact:1", kind: "artifact_dir", path: "C:\\Temp\\out1", label: "本次涉及外部目录 · out1", readOnly: true }),
      makeRoot({ id: "drive:d", kind: "work", path: "D:\\", label: "本地磁盘 (D:)" }),
      makeRoot({ id: "cwd:s1", kind: "cwd", path: "D:\\workspace\\demo-app", label: "当前项目 · demo-app" }),
      makeRoot({ id: "uploads", kind: "uploads", path: "C:\\Users\\dev\\.claudedock\\state\\uploads", label: "上传收件箱 (uploads)" }),
      makeRoot({ id: "work:projects", kind: "work", path: "D:\\workspace", label: "workspace" }),
      makeRoot({ id: "artifact:2", kind: "artifact_dir", path: "C:\\Users\\dev\\Desktop", label: "本次涉及外部目录 · Desktop", readOnly: true }),
      makeRoot({ id: "drive:c", kind: "work", path: "C:\\", label: "本地磁盘 (C:)" }),
      makeRoot({ id: "artifact:3", kind: "artifact_dir", path: "/var/tmp/report", label: "本次涉及外部目录 · report", readOnly: true }),
    ];

    const { all, dirRoots, driveRoots } = partitionBrowseRoots(rawRoots);

    // 常规工作区目录在前，Windows 盘符在后且按盘符字母有序
    expect(dirRoots.map((r) => r.id)).toEqual(["cwd:s1", "work:projects"]);
    expect(driveRoots.map((r) => r.id)).toEqual(["drive:c", "drive:d"]);
    expect(all.map((r) => r.id)).toEqual(["cwd:s1", "work:projects", "drive:c", "drive:d"]);
    expect(filterBrowseRoots(rawRoots).map((r) => r.id)).toEqual(["cwd:s1", "work:projects", "drive:c", "drive:d"]);

    // 绝不包含 uploads 或 artifact_dir
    expect(all.some((r) => r.kind === "uploads" || r.kind === "artifact_dir")).toBe(false);
    expect(driveRoots.every((r) => isDriveFileRoot(r))).toBe(true);
    expect(dirRoots.every((r) => !isDriveFileRoot(r))).toBe(true);
  });

  test("无 Windows 盘符时保持简洁单区，并按跨平台规范路径去重", () => {
    const rawRoots: FileRoot[] = [
      makeRoot({ id: "cwd:s1", kind: "cwd", path: "/home/dev/workspace/demo-app/", label: "当前项目 · demo-app" }),
      makeRoot({ id: "work:dup", kind: "work", path: "/home/dev/workspace/demo-app", label: "demo-app" }),
      makeRoot({ id: "work:ws", kind: "work", path: "/home/dev/workspace", label: "workspace" }),
      makeRoot({ id: "uploads", kind: "uploads", path: "/home/dev/.claudedock/state/uploads" }),
      makeRoot({ id: "artifact:tmp", kind: "artifact_dir", path: "/tmp/out", readOnly: true }),
    ];

    const { all, dirRoots, driveRoots } = partitionBrowseRoots(rawRoots);
    expect(driveRoots).toEqual([]);
    expect(dirRoots.map((r) => r.id)).toEqual(["cwd:s1", "work:ws"]);
    expect(all).toEqual(dirRoots);
  });

  test("仅存在 uploads 与 artifact_dir 时过滤结果为空", () => {
    const onlyExternal: FileRoot[] = [
      makeRoot({ id: "uploads", kind: "uploads", path: "/home/dev/.claudedock/state/uploads" }),
      makeRoot({ id: "artifact:1", kind: "artifact_dir", path: "/tmp/a", readOnly: true }),
      makeRoot({ id: "artifact:2", kind: "artifact_dir", path: "/var/tmp/b", readOnly: true }),
    ];

    const { all, dirRoots, driveRoots } = partitionBrowseRoots(onlyExternal);
    expect(all).toEqual([]);
    expect(dirRoots).toEqual([]);
    expect(driveRoots).toEqual([]);
  });
});

describe("FileDrawer 默认根目录选取（pickDefaultBrowseRoot）", () => {
  test("优先选取 cwd，跳过前面的 artifact_dir、uploads 与 work", () => {
    const roots: FileRoot[] = [
      makeRoot({ id: "artifact:1", kind: "artifact_dir", path: "/tmp/out", readOnly: true }),
      makeRoot({ id: "uploads", kind: "uploads", path: "/home/dev/.claudedock/state/uploads" }),
      makeRoot({ id: "work:1", kind: "work", path: "/home/dev/workspace" }),
      makeRoot({ id: "cwd:s1", kind: "cwd", path: "/home/dev/workspace/demo-app" }),
    ];

    expect(pickDefaultBrowseRoot(roots)?.id).toBe("cwd:s1");
  });

  test("无 cwd 时选取首个常规 work，跳过 artifact_dir、uploads 且优先于 Windows 盘符", () => {
    const roots: FileRoot[] = [
      makeRoot({ id: "artifact:1", kind: "artifact_dir", path: "C:\\Temp", readOnly: true }),
      makeRoot({ id: "uploads", kind: "uploads", path: "C:\\Users\\dev\\.claudedock\\state\\uploads" }),
      makeRoot({ id: "drive:c", kind: "work", path: "C:\\" }),
      makeRoot({ id: "work:1", kind: "work", path: "D:\\workspace" }),
      makeRoot({ id: "work:2", kind: "work", path: "D:\\docs" }),
    ];

    expect(pickDefaultBrowseRoot(roots)?.id).toBe("work:1");
  });

  test("无 cwd 与常规 work 时可回退至首个 Windows 盘符，但绝不选中 artifact_dir 或 uploads", () => {
    const onlyDrivesAndExternal: FileRoot[] = [
      makeRoot({ id: "artifact:1", kind: "artifact_dir", path: "C:\\Temp", readOnly: true }),
      makeRoot({ id: "uploads", kind: "uploads", path: "C:\\Users\\dev\\.claudedock\\state\\uploads" }),
      makeRoot({ id: "drive:d", kind: "work", path: "D:\\" }),
      makeRoot({ id: "drive:c", kind: "work", path: "C:\\" }),
    ];
    expect(pickDefaultBrowseRoot(onlyDrivesAndExternal)?.id).toBe("drive:c");

    const noWorkspaceRoots: FileRoot[] = [
      makeRoot({ id: "artifact:1", kind: "artifact_dir", path: "/tmp/ext1", readOnly: true }),
      makeRoot({ id: "artifact:2", kind: "artifact_dir", path: "/tmp/ext2", readOnly: true }),
      makeRoot({ id: "uploads", kind: "uploads", path: "/home/dev/.claudedock/state/uploads" }),
    ];
    expect(pickDefaultBrowseRoot(noWorkspaceRoots)).toBeUndefined();
    expect(pickDefaultBrowseRoot([])).toBeUndefined();
  });
});

describe("进入子目录时高亮所属工作区根目录（findActiveRootId）", () => {
  test("Linux 路径区分大小写并按最长祖先根目录准确高亮", () => {
    const browseRoots = filterBrowseRoots([
      makeRoot({ id: "cwd:s1", kind: "cwd", path: "/home/dev/workspace/demo-app" }),
      makeRoot({ id: "work:ws", kind: "work", path: "/home/dev/workspace" }),
      makeRoot({ id: "artifact:tmp", kind: "artifact_dir", path: "/tmp/ext", readOnly: true }),
    ]);

    expect(findActiveRootId("/home/dev/workspace/demo-app", browseRoots)).toBe("cwd:s1");
    expect(findActiveRootId("/home/dev/workspace/demo-app/packages/web/src", browseRoots)).toBe("cwd:s1");
    expect(findActiveRootId("/home/dev/workspace/other-project/docs", browseRoots)).toBe("work:ws");
    // Linux 大小写敏感：不同大小写不应误高亮
    expect(findActiveRootId("/Home/Dev/workspace/demo-app/packages", browseRoots)).toBeNull();
    // 路径前缀相似但非子目录不应误匹配
    expect(findActiveRootId("/home/dev/workspace-backup/sub", browseRoots)).toBeNull();
    // 外部产物目录不在工作区根列表中，不高亮任何工作区按钮
    expect(findActiveRootId("/tmp/ext", browseRoots)).toBeNull();
  });

  test("Windows 路径大小写与斜杠不敏感，且子目录准确高亮最具体的工作区根或盘符", () => {
    const browseRoots = filterBrowseRoots([
      makeRoot({ id: "cwd:s1", kind: "cwd", path: "D:\\Workspace\\Demo-App" }),
      makeRoot({ id: "work:ws", kind: "work", path: "D:\\Workspace" }),
      makeRoot({ id: "drive:c", kind: "work", path: "C:\\" }),
      makeRoot({ id: "drive:d", kind: "work", path: "D:\\" }),
      makeRoot({ id: "artifact:temp", kind: "artifact_dir", path: "C:\\Temp\\artifacts", readOnly: true }),
    ]);

    expect(findActiveRootId("d:\\workspace\\demo-app", browseRoots)).toBe("cwd:s1");
    expect(findActiveRootId("d:/workspace/demo-app/packages/web/src", browseRoots)).toBe("cwd:s1");
    expect(findActiveRootId("D:\\WORKSPACE\\other-app\\sub", browseRoots)).toBe("work:ws");
    // 前缀相近但非子目录，应回退到盘符 D:\ 而非误高亮 D:\Workspace
    expect(findActiveRootId("d:\\workspace-extra\\demo", browseRoots)).toBe("drive:d");
    expect(findActiveRootId("D:/Downloads", browseRoots)).toBe("drive:d");
    // 外部产物目录被过滤后，若恰好位于 C:\ 盘符下则自然高亮 C:\
    expect(findActiveRootId("c:/temp/artifacts", browseRoots)).toBe("drive:c");
    expect(findActiveRootId("E:\\Unlisted", browseRoots)).toBeNull();
  });
});
