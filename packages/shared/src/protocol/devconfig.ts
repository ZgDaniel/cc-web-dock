import { z } from "zod";

const id = z.string().min(1).max(256);
const v1 = z.literal(1);

export const SecretActionSchema = z.enum(["keep", "set", "clear"]);
export type SecretAction = z.infer<typeof SecretActionSchema>;

export const DevCfZoneSchema = z.object({
  id: z.string().max(128).optional().default(""),
  name: z.string().min(1).max(256),
  notes: z.string().max(512).optional().default(""),
});
export type DevCfZone = z.infer<typeof DevCfZoneSchema>;

export const DevGithubRepoSchema = z.object({
  id: z.string().max(128).optional().default(""),
  name: z.string().min(1).max(256),
  url: z.string().min(1).max(1024),
  branch: z.string().max(128).optional().default("main"),
  notes: z.string().max(512).optional().default(""),
});
export type DevGithubRepo = z.infer<typeof DevGithubRepoSchema>;

export const DevSshHostViewSchema = z.object({
  id: z.string().max(128),
  name: z.string().min(1).max(256),
  host: z.string().min(1).max(256),
  port: z.number().int().min(1).max(65535),
  user: z.string().max(128),
  authType: z.enum(["key", "password"]),
  identityFile: z.string().max(512),
  hasPassword: z.boolean(),
  passwordHint: z.string().max(64),
  description: z.string().max(512),
});
export type DevSshHostView = z.infer<typeof DevSshHostViewSchema>;

export const DevSshHostSaveSchema = z.object({
  id: z.string().max(128).optional().default(""),
  name: z.string().min(1).max(256),
  host: z.string().min(1).max(256),
  port: z.number().int().min(1).max(65535).optional().default(22),
  user: z.string().max(128).optional().default(""),
  authType: z.enum(["key", "password"]).optional().default("key"),
  identityFile: z.string().max(512).optional().default(""),
  passwordAction: SecretActionSchema.optional().default("keep"),
  password: z.string().max(4096).optional(),
  description: z.string().max(512).optional().default(""),
});
export type DevSshHostSave = z.infer<typeof DevSshHostSaveSchema>;

/** 下发给前端的脱敏视图（绝不含明文 Token 或 SSH 密码） */
export const DevConfigViewSchema = z.object({
  cloudflare: z.object({
    hasToken: z.boolean(),
    tokenHint: z.string().max(64),
    zones: z.array(DevCfZoneSchema),
  }),
  github: z.object({
    hasToken: z.boolean(),
    tokenHint: z.string().max(64),
    repos: z.array(DevGithubRepoSchema),
  }),
  ssh: z.object({
    hosts: z.array(DevSshHostViewSchema),
  }),
});
export type DevConfigView = z.infer<typeof DevConfigViewSchema>;

/** 前端提交保存的结构（通过 keep/set/clear 精确处理敏感字段） */
export const DevConfigSaveSchema = z.object({
  cloudflare: z.object({
    tokenAction: SecretActionSchema.optional().default("keep"),
    apiToken: z.string().max(4096).optional(),
    zones: z.array(DevCfZoneSchema),
  }),
  github: z.object({
    tokenAction: SecretActionSchema.optional().default("keep"),
    token: z.string().max(4096).optional(),
    repos: z.array(DevGithubRepoSchema),
  }),
  ssh: z.object({
    hosts: z.array(DevSshHostSaveSchema),
  }),
});
export type DevConfigSave = z.infer<typeof DevConfigSaveSchema>;

export const DevConfigBrowserMsgSchemas = [
  z.object({ type: z.literal("devconfig.get"), v: v1, reqId: id, path: z.string().max(1024).optional() }),
  z.object({ type: z.literal("devconfig.save"), v: v1, reqId: id, path: z.string().max(1024).optional(), config: DevConfigSaveSchema }),
] as const;

export const DevConfigAgentMsgSchemas = [
  z.object({
    type: z.literal("devconfig.result"), v: v1, reqId: id,
    path: z.string().max(1024),
    exists: z.boolean(),
    config: DevConfigViewSchema,
  }),
] as const;
