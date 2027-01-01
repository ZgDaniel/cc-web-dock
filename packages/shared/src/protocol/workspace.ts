import { z } from "zod";

const id = z.string().min(1).max(256);
const v1 = z.literal(1);

export const WorkspaceGroupSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  collapsed: z.boolean().optional(),
});
export type WorkspaceGroup = z.infer<typeof WorkspaceGroupSchema>;

export const WorkspaceSessionSchema = z.object({
  sessionId: id,
  cwd: z.string().min(1).max(1024),
  engine: z.enum(["claude", "agy", "codex"]),
  resumeId: z.string().min(1).max(256).optional(),
  profile: z.string().max(160).optional(),
  subModel: z.string().max(256).optional(),
  alias: z.string().max(256).optional(),
  topic: z.string().max(256).optional(),
  groupId: z.string().max(128).optional(),
  lastActiveAt: z.number().finite(),
  startedAt: z.number().finite(),
  hasDialogue: z.boolean().optional(),
});
export type WorkspaceSession = z.infer<typeof WorkspaceSessionSchema>;

export const WorkspaceDataSchema = z.object({
  version: z.literal(1),
  updatedAt: z.number().finite(),
  groups: z.array(WorkspaceGroupSchema),
  sessions: z.record(z.string(), WorkspaceSessionSchema),
  pinnedDirs: z.array(z.string().max(1024)),
  recentDirs: z.array(z.string().max(1024)),
  /** 记录每个引擎最近一次使用的 API 渠道（空字符串表示默认/官方登录） */
  lastProfile: z.object({
    claude: z.string().max(160).optional(),
    agy: z.string().max(160).optional(),
    codex: z.string().max(160).optional(),
  }).optional(),
});
export type WorkspaceData = z.infer<typeof WorkspaceDataSchema>;

export const WorkspaceUpdateOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("group.create"), name: z.string().min(1).max(128), id: z.string().min(1).max(128).optional() }),
  z.object({ op: z.literal("group.rename"), groupId: z.string().min(1).max(128), name: z.string().min(1).max(128) }),
  z.object({ op: z.literal("group.delete"), groupId: z.string().min(1).max(128) }),
  z.object({ op: z.literal("group.collapse"), groupId: z.string().min(1).max(128), collapsed: z.boolean() }),
  z.object({ op: z.literal("session.alias"), sessionId: id, alias: z.string().max(256) }),
  z.object({ op: z.literal("session.group"), sessionId: id, groupId: z.string().max(128).nullable() }),
  z.object({ op: z.literal("session.profile"), sessionId: id, profile: z.string().max(160).nullable(), subModel: z.string().max(256).nullable().optional() }),
  z.object({ op: z.literal("session.delete"), sessionId: id }),
  z.object({ op: z.literal("dir.pin"), dir: z.string().min(1).max(1024), pinned: z.boolean() }),
  z.object({ op: z.literal("dir.recent"), dir: z.string().min(1).max(1024) }),
  z.object({
    op: z.literal("import"),
    groups: z.array(WorkspaceGroupSchema).optional(),
    sessionGroups: z.record(z.string(), z.string().max(128)).optional(),
    aliases: z.record(z.string(), z.string().max(256)).optional(),
    pinnedDirs: z.array(z.string().max(1024)).optional(),
    recentDirs: z.array(z.string().max(1024)).optional(),
  }),
]);
export type WorkspaceUpdateOp = z.infer<typeof WorkspaceUpdateOpSchema>;

export const WorkspaceBrowserMsgSchemas = [
  z.object({ type: z.literal("workspace.update"), v: v1, reqId: id, payload: WorkspaceUpdateOpSchema }),
] as const;

export const WorkspaceAgentMsgSchemas = [
  z.object({ type: z.literal("workspace.state"), v: v1, workspace: WorkspaceDataSchema }),
] as const;
