import { z } from "zod";

const v1 = z.literal(1);
const id = z.string().min(1).max(128);

export const ChannelIdSchema = z.enum(["feishu", "telegram"]);
export type ChannelId = z.infer<typeof ChannelIdSchema>;

export const ChannelBindingViewSchema = z.object({
  userName: z.string().optional(),
  boundAt: z.number(),
});
export type ChannelBindingView = z.infer<typeof ChannelBindingViewSchema>;

export const FeishuChannelStatusSchema = z.object({
  enabled: z.boolean(),
  configured: z.boolean(),
  running: z.boolean(),
  appId: z.string(),
  hasSecret: z.boolean(),
  secretHint: z.string(),
  binding: ChannelBindingViewSchema.nullable(),
});

export const TelegramChannelStatusSchema = z.object({
  enabled: z.boolean(),
  configured: z.boolean(),
  running: z.boolean(),
  hasToken: z.boolean(),
  tokenHint: z.string(),
  proxy: z.string(),
  binding: ChannelBindingViewSchema.nullable(),
});

export const ChannelsStatusViewSchema = z.object({
  feishu: FeishuChannelStatusSchema,
  telegram: TelegramChannelStatusSchema,
});
export type ChannelsStatusView = z.infer<typeof ChannelsStatusViewSchema>;

export const ChannelBrowserMsgSchemas = [
  z.object({ type: z.literal("channel.status"), v: v1, reqId: id }),
  z.object({
    type: z.literal("channel.save"),
    v: v1,
    reqId: id,
    channel: ChannelIdSchema,
    enabled: z.boolean(),
    appId: z.string().max(128).optional(),
    appSecret: z.string().max(512).optional(),
    botToken: z.string().max(512).optional(),
    proxy: z.string().max(512).optional(),
  }),
  z.object({ type: z.literal("channel.bindcode"), v: v1, reqId: id }),
  z.object({ type: z.literal("channel.unbind"), v: v1, reqId: id, channel: ChannelIdSchema }),
] as const;

export const ChannelAgentMsgSchemas = [
  z.object({
    type: z.literal("channel.state"),
    v: v1,
    channels: ChannelsStatusViewSchema,
  }),
  z.object({
    type: z.literal("channel.bindcode.result"),
    v: v1,
    reqId: id,
    code: z.string().min(1).max(32),
    ttlMinutes: z.number().int().positive(),
    expiresAt: z.number(),
  }),
] as const;
