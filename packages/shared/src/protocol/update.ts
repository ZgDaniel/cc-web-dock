import { z } from "zod";

const id = z.string().min(1).max(256);
const v1 = z.literal(1);

export const UpdateStatusSchema = z.enum([
  "idle",
  "checking",
  "downloading",
  "verifying",
  "installing",
  "restarting",
  "done",
  "error",
]);
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;

/** Browser -> Agent：检查更新（支持 force 跳过 60s 缓存） */
export const UpdateCheckSchema = z.strictObject({
  type: z.literal("update.check"),
  v: v1,
  reqId: id.optional(),
  force: z.boolean().optional(),
});
export type UpdateCheckMsg = z.infer<typeof UpdateCheckSchema>;

/**
 * Browser -> Agent：触发受控 Agent 自更新。
 * 安全硬约束：采用 strictObject，绝不接受前端传入 repo / url / mirror 等任何覆盖参数。
 */
export const UpdateApplySchema = z.strictObject({
  type: z.literal("update.apply"),
  v: v1,
  reqId: id.optional(),
  target: z.literal("agent"),
});
export type UpdateApplyMsg = z.infer<typeof UpdateApplySchema>;

/** Agent -> Browser：更新状态与进度实时推送 */
export const UpdateStateSchema = z.object({
  type: z.literal("update.state"),
  v: v1,
  reqId: id.optional(),
  status: UpdateStatusSchema,
  agentVersion: z.string().min(1).max(64),
  canSelfUpdate: z.boolean(),
  repo: z.string().min(1).max(256),
  latestVersion: z.string().max(64).optional(),
  hasUpdate: z.boolean().optional(),
  required: z.boolean().optional(),
  releaseUrl: z.string().max(1024).optional(),
  publishedAt: z.string().max(128).optional(),
  notes: z.string().max(16384).optional(),
  checkedAt: z.number().finite().optional(),
  message: z.string().max(1024).optional(),
  error: z.string().max(1024).optional(),
  rolledBack: z.boolean().optional(),
});
export type UpdateStateMsg = z.infer<typeof UpdateStateSchema>;

export const UpdateBrowserMsgSchemas = [
  UpdateCheckSchema,
  UpdateApplySchema,
] as const;

export const UpdateAgentMsgSchemas = [
  UpdateStateSchema,
] as const;
