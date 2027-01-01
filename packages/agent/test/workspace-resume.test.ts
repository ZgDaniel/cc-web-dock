import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSummary } from "@claudedock/shared";
import { normalizeDirKey, WorkspaceStore } from "../src/daemon/workspace";
import { checkResumeAvailable, encodeClaudeProjectDir, findSessionTranscript } from "../src/session/resume-check";
import { BlockEngine } from "../src/session/block-engine";
import { BlockStore } from "../src/session/block-store";
import { buildAgyArgs, buildClaudeArgs, parseSessionArgs } from "../src/session/host";

const dirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: "slot-1",
    title: "plan · slot-1",
    cwd: "/home/demo/workspace",
    origin: "phone",
    startedAt: 1000,
    engine: "agy",
    state: { phase: "idle", since: 1000, activeTools: 0 },
    pendingDecisions: 0,
    lastSeq: 0,
    ...overrides,
  };
}

describe("WorkspaceStore", () => {
  test("persists groups, aliases, and preserves sessions with dialogue as sleeping bookmarks", () => {
    const home = makeTmpDir("cd-ws-");
    const closed: string[] = [];
    const ws = new WorkspaceStore({
      home,
      onCloseSession: (sid) => closed.push(sid),
    });

    const r1 = ws.applyUpdate({ op: "group.create", id: "g1", name: "主力项目" });
    expect(r1.ok).toBe(true);

    // 打开一个新会话（还没对话）
    ws.noteSessionOpened({ sessionId: "slot-empty", cwd: "/home/demo/workspace", engine: "agy" });
    ws.noteSessionSummary(makeSummary({ sessionId: "slot-empty", claudeSessionId: "conv-empty", lastSeq: 0 }));
    // 未产生对话直接关闭 -> 不留僵尸冷会话
    ws.noteSessionRemoved("slot-empty");
    expect(ws.snapshot().sessions["slot-empty"]).toBeUndefined();

    // 打开另一个会话并产生对话 + 分组 + 别名 + /clear 换新 ID
    ws.noteSessionOpened({ sessionId: "slot-work", cwd: "/home/demo/workspace", engine: "agy" });
    ws.noteSessionSummary(makeSummary({ sessionId: "slot-work", claudeSessionId: "conv-v1", topic: "部署服务", lastSeq: 3 }));
    ws.applyUpdate({ op: "session.group", sessionId: "slot-work", groupId: "g1" });
    ws.applyUpdate({ op: "session.alias", sessionId: "slot-work", alias: "后端架构" });
    ws.applyUpdate({ op: "session.profile", sessionId: "slot-work", profile: "Any-gemini-neon", subModel: "gemini-3.8-flash" });
    // /clear 后底层 ID 更新且 topic 为空时清除旧 topic（保留自定义别名与分组）
    ws.noteSessionSummary(makeSummary({ sessionId: "slot-work", claudeSessionId: "conv-v2", lastSeq: 5 }));
    expect(ws.snapshot().sessions["slot-work"]?.topic).toBeUndefined();
    expect(ws.snapshot().sessions["slot-work"]?.alias).toBe("后端架构");
    // 产生新主题后同步写入
    ws.noteSessionSummary(makeSummary({ sessionId: "slot-work", claudeSessionId: "conv-v2", topic: "部署服务", lastSeq: 6 }));
    // 休眠 / 进程退出 -> 保留在原分组中，指向最新 conv-v2
    ws.noteSessionRemoved("slot-work");

    const snap = ws.snapshot();
    expect(snap.sessions["slot-work"]).toBeDefined();
    expect(snap.sessions["slot-work"]?.resumeId).toBe("conv-v2");
    expect(snap.sessions["slot-work"]?.groupId).toBe("g1");
    expect(snap.sessions["slot-work"]?.alias).toBe("后端架构");
    expect(snap.sessions["slot-work"]?.profile).toBe("Any-gemini-neon");
    expect(snap.sessions["slot-work"]?.subModel).toBe("gemini-3.8-flash");

    // 重启后重新从磁盘加载
    const reloaded = new WorkspaceStore({ home });
    expect(reloaded.snapshot().groups).toHaveLength(1);
    expect(reloaded.snapshot().sessions["slot-work"]?.resumeId).toBe("conv-v2");

    // 显式删除 -> 立即关闭运行中会话且彻底删除，不因后续 noteSessionRemoved 复活
    ws.applyUpdate({ op: "session.delete", sessionId: "slot-work" }, makeSummary({ sessionId: "slot-work" }));
    expect(closed).toEqual(["slot-work"]);
    ws.noteSessionRemoved("slot-work");
    expect(ws.snapshot().sessions["slot-work"]).toBeUndefined();
  });

  test("normalizeDirKey deduplicates Windows paths across slash styles, trailing slashes, and casing", () => {
    expect(normalizeDirKey("C:/Work/Demo/", "win32")).toBe("c:\\work\\demo");
    expect(normalizeDirKey("c:\\work\\demo\\", "win32")).toBe("c:\\work\\demo");
    expect(normalizeDirKey("C:\\", "win32")).toBe("c:\\");
    expect(normalizeDirKey("/home/demo/proj/", "linux")).toBe("/home/demo/proj");
    expect(normalizeDirKey("/", "linux")).toBe("/");

    const home = makeTmpDir("cd-ws-norm-");
    const ws = new WorkspaceStore({ home });
    ws.applyUpdate({ op: "dir.pin", dir: "D:\\Projects\\App\\", pinned: true });
    ws.applyUpdate({ op: "dir.pin", dir: "d:/projects/app", pinned: true });
    expect(ws.snapshot().pinnedDirs).toHaveLength(1);

    ws.applyUpdate({ op: "dir.recent", dir: "D:\\Projects\\App\\" });
    ws.applyUpdate({ op: "dir.recent", dir: "d:/projects/app" });
    expect(ws.snapshot().recentDirs).toEqual(["d:/projects/app"]);

    ws.applyUpdate({ op: "dir.pin", dir: "d:/projects/app", pinned: false });
    expect(ws.snapshot().pinnedDirs).toEqual([]);
  });
});

describe("resume-check & host args", () => {
  test("checkResumeAvailable detects existing and missing agy/claude sessions", () => {
    const fakeHome = makeTmpDir("cd-home-");
    const agyId = "aaaa1111-2222-3333-4444-555566667777";
    const claudeId = "bbbb1111-2222-3333-4444-555566667777";

    // 未创建时均返回 false
    expect(checkResumeAvailable("agy", agyId, "/home/demo/workspace", { userHome: fakeHome }).ok).toBe(false);
    expect(checkResumeAvailable("claude", claudeId, "/home/demo/workspace", { userHome: fakeHome }).ok).toBe(false);

    // 创建 agy conversation db + transcript
    mkdirSync(join(fakeHome, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
    writeFileSync(join(fakeHome, ".gemini", "antigravity-cli", "conversations", `${agyId}.db`), "sqlite");
    const agyLogs = join(fakeHome, ".gemini", "antigravity-cli", "brain", agyId, ".system_generated", "logs");
    mkdirSync(agyLogs, { recursive: true });
    const agyTp = join(agyLogs, "transcript_full.jsonl");
    writeFileSync(agyTp, `${JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" })}\n`);

    const agyRes = checkResumeAvailable("agy", agyId, "/home/demo/workspace", { userHome: fakeHome });
    expect(agyRes.ok).toBe(true);
    if (agyRes.ok) expect(agyRes.transcriptPath).toBe(agyTp);

    // 创建 claude transcript
    const cDir = join(fakeHome, ".claude", "projects", encodeClaudeProjectDir("/home/demo/workspace"));
    mkdirSync(cDir, { recursive: true });
    const cTp = join(cDir, `${claudeId}.jsonl`);
    writeFileSync(cTp, `${JSON.stringify({ type: "user", message: { content: "hello" } })}\n`);

    const cRes = checkResumeAvailable("claude", claudeId, "/home/demo/workspace", { userHome: fakeHome });
    expect(cRes.ok).toBe(true);
    expect(findSessionTranscript("claude", claudeId, "/other/dir", { userHome: fakeHome })).toBe(cTp);
  });

  test("parseSessionArgs and buildAgyArgs/buildClaudeArgs support --resume", () => {
    const parsed = parseSessionArgs({ "host-id": "h1", cwd: "/tmp", origin: "phone", engine: "agy", resume: "conv-123" });
    expect(parsed?.resumeId).toBe("conv-123");
    expect(buildAgyArgs({ agyCmd: ["agy"], continueLast: false, resumeId: "conv-123", agyArgs: [] }))
      .toEqual(["agy", "--resume", "conv-123", "--dangerously-skip-permissions"]);
    expect(buildClaudeArgs({ claudeCmd: ["claude"], claudeSessionId: "new", continueLast: false, resumeId: "c-123", pluginDir: "/p", claudeArgs: [] }))
      .toEqual(["claude", "--resume", "c-123", "--plugin-dir", "/p", "--dangerously-skip-permissions"]);
  });
});

describe("BlockEngine resume history backfill & BlockStore reset", () => {
  test("seedHistoryFromTranscript backfills agy transcript once without duplicating on subsequent SessionStart", () => {
    const dir = makeTmpDir("cd-hist-");
    const tp = join(dir, "transcript_full.jsonl");
    writeFileSync(tp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\n第一轮问题\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "第一轮回答" }),
      JSON.stringify({ step_index: 2, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\n第二轮问题\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "第二轮回答" }),
    ].join("\n") + "\n");

    const store = new BlockStore();
    const engine = new BlockEngine({ cwd: dir, store });
    const count = engine.seedHistoryFromTranscript(tp, "conv-old");
    expect(count).toBe(4);
    expect(store.all().map((b) => b.kind)).toEqual(["user", "assistant", "user", "assistant"]);

    // 后续即便收到 SessionStart(resume) 也不会重复回填
    engine.handleEvent("SessionStart", { source: "resume", session_id: "conv-old", transcript_path: tp });
    expect(store.all()).toHaveLength(4);

    // BlockStore.since 遇到比当前 seqCounter 更大的旧 lastSeq 时，触发全量 reset
    const synced = store.since(99);
    expect(synced.reset).toBe(true);
    expect(synced.blocks).toHaveLength(4);
  });

  test("manual /resume in agy backfills prior history on first UserPromptSubmit without duplicating current prompt", () => {
    const dir = makeTmpDir("cd-manual-resume-");
    const tp = join(dir, "old_transcript.jsonl");
    writeFileSync(tp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\n旧对话问题\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "旧对话回复" }),
      JSON.stringify({ step_index: 2, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\n继续推进\n</USER_REQUEST>" }),
    ].join("\n") + "\n");

    const store = new BlockStore();
    const engine = new BlockEngine({ cwd: dir, store });
    // 模拟 agy 手动 /resume 后没发 SessionStart，直接发 UserPromptSubmit 带上老 transcriptPath
    engine.handleEvent("UserPromptSubmit", {
      session_id: "conv-resumed",
      transcript_path: tp,
      prompt: "继续推进",
    });

    const blocks = store.all();
    expect(blocks.map((b) => b.kind)).toEqual(["user", "assistant", "user"]);
    expect(blocks[0]?.kind === "user" && blocks[0].text).toBe("旧对话问题");
    expect(blocks[1]?.kind === "assistant" && blocks[1].markdown).toBe("旧对话回复");
    expect(blocks[2]?.kind === "user" && blocks[2].text).toBe("继续推进");
  });
});
