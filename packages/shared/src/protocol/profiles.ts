import { z } from "zod";

const id = z.string().min(1).max(256);
const v1 = z.literal(1);

export const ProfileSummarySchema = z.object({
  /** 渠道名（不含 .cfg 后缀） */
  name: z.string().min(1).max(160),
  url: z.string().max(1024),
  model: z.string().max(256),
  /** 可选适用引擎标签（未设置则在 Claude、agy 与 Codex 下均显示） */
  engine: z.enum(["claude", "agy", "codex"]).optional(),
  /** 脱敏后的 Key 提示（如 sk-****47），绝不含明文 Key */
  keyHint: z.string().max(64),
  valid: z.boolean(),
  error: z.string().max(256).optional(),
});
export type ProfileSummary = z.infer<typeof ProfileSummarySchema>;

export const ProfileBrowserMsgSchemas = [
  z.object({ type: z.literal("profile.list"), v: v1, reqId: id }),
  z.object({
    type: z.literal("profile.save"), v: v1, reqId: id,
    name: z.string().min(1).max(160),
    prevName: z.string().min(1).max(160).optional(),
    url: z.string().min(1).max(1024),
    /** 编辑已有渠道时留空或省略表示保留原 Key 不变 */
    key: z.string().max(4096).optional(),
    model: z.string().min(1).max(256),
    engine: z.enum(["claude", "agy", "codex"]).nullable().optional(),
  }),
  z.object({ type: z.literal("profile.delete"), v: v1, reqId: id, name: z.string().min(1).max(160) }),
  z.object({ type: z.literal("profile.models"), v: v1, reqId: id, name: z.string().min(1).max(160) }),
] as const;

export const ProfileAgentMsgSchemas = [
  z.object({ type: z.literal("profile.state"), v: v1, profiles: z.array(ProfileSummarySchema) }),
  z.object({
    type: z.literal("profile.models.result"), v: v1, reqId: id,
    name: z.string().min(1).max(160),
    models: z.array(z.string().max(256)),
    error: z.string().max(512).optional(),
  }),
] as const;
