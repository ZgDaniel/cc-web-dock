/**
 * 守护进程扩展消息路由器（独立于 daemon.ts 核心流程，降低后续同步上游时的合并冲突面）：
 * - API 渠道管理（profile.*）
 * - 快捷指令凭据库（devconfig.*）
 * - 跨设备工作区与热/冷会话状态（workspace.update）
 */
import type { AgentMsg, ChannelId, SessionSummary } from "@claudedock/shared";
import { loadDevConfigView, saveDevConfig, validateDevConfigPath } from "../devconfig-store";
import { deleteStoredProfile, fetchProfileModels, listProfileSummaries, saveStoredProfile } from "../profiles-store";
import { buildChannelsStatusView, saveChannelConfig } from "./channels-config";
import { BIND_CODE_TTL_MS, createBindCode, unbindChannel } from "./channels/store";
import type { RegistryOptions } from "./registry";
import { createUpdateHandler } from "./update-handler";
import type { WorkspaceStore } from "./workspace";

export interface DaemonExtensionsDeps {
  home: string;
  getWorkDirs: () => string[];
  getWorkspace: () => WorkspaceStore | undefined;
  getSession: (sessionId: string) => SessionSummary | undefined;
  getRunningChannels: () => ChannelId[];
  onConfigChanged: () => void;
  sendToBrowser: (to: string, msg: AgentMsg) => void | Promise<void>;
}

export function createDaemonExtensionHandlers(deps: DaemonExtensionsDeps): Pick<
  RegistryOptions,
  "onProfileMsg" | "onDevConfigMsg" | "onWorkspaceMsg" | "onChannelMsg" | "onUpdateMsg"
> {
  const updateHandler = createUpdateHandler({
    home: deps.home,
    sendToBrowser: deps.sendToBrowser,
    inDaemon: true,
  });

  return {
    onUpdateMsg: (from, msg) => updateHandler.handle(from, msg),
    onProfileMsg: async (from, msg) => {
      if (msg.type === "profile.list") {
        await deps.sendToBrowser(from, { type: "profile.state", v: 1, profiles: listProfileSummaries(deps.home) });
        await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
        return true;
      }
      if (msg.type === "profile.save") {
        const r = saveStoredProfile(deps.home, {
          name: msg.name,
          ...(msg.prevName ? { prevName: msg.prevName } : {}),
          url: msg.url,
          ...(msg.key !== undefined ? { key: msg.key } : {}),
          model: msg.model,
          ...(msg.engine !== undefined ? { engine: msg.engine } : {}),
        });
        if (r.ok) {
          void deps.sendToBrowser("*", { type: "profile.state", v: 1, profiles: listProfileSummaries(deps.home) });
        }
        await deps.sendToBrowser(from, {
          type: "ack", v: 1, reqId: msg.reqId, ok: r.ok,
          ...(!r.ok ? { code: r.code, message: r.message } : {}),
        });
        return true;
      }
      if (msg.type === "profile.delete") {
        const r = deleteStoredProfile(deps.home, msg.name);
        if (r.ok) {
          void deps.sendToBrowser("*", { type: "profile.state", v: 1, profiles: listProfileSummaries(deps.home) });
        }
        await deps.sendToBrowser(from, {
          type: "ack", v: 1, reqId: msg.reqId, ok: r.ok,
          ...(!r.ok ? { code: r.code, message: r.message } : {}),
        });
        return true;
      }
      if (msg.type === "profile.models") {
        const r = await fetchProfileModels(deps.home, msg.name);
        await deps.sendToBrowser(from, {
          type: "profile.models.result", v: 1, reqId: msg.reqId, name: msg.name,
          models: r.models, ...(!r.ok ? { error: r.error } : {}),
        });
        await deps.sendToBrowser(from, {
          type: "ack", v: 1, reqId: msg.reqId, ok: r.ok,
          ...(!r.ok ? { code: "fetch_failed", message: r.error } : {}),
        });
        return true;
      }
      return false;
    },

    onDevConfigMsg: async (from, msg) => {
      if (msg.type === "devconfig.get") {
        const pCheck = validateDevConfigPath(msg.path, { dockHome: deps.home, workDirs: deps.getWorkDirs() });
        if (!pCheck.ok) {
          await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: pCheck.code, message: pCheck.message });
          return true;
        }
        const r = loadDevConfigView(pCheck.path);
        if (!r.ok) {
          await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: r.code, message: r.message });
          return true;
        }
        await deps.sendToBrowser(from, {
          type: "devconfig.result", v: 1, reqId: msg.reqId, path: pCheck.path, exists: r.exists, config: r.config,
        });
        await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
        return true;
      }
      if (msg.type === "devconfig.save") {
        const pCheck = validateDevConfigPath(msg.path, { dockHome: deps.home, workDirs: deps.getWorkDirs() });
        if (!pCheck.ok) {
          await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: pCheck.code, message: pCheck.message });
          return true;
        }
        const r = saveDevConfig(pCheck.path, msg.config);
        if (!r.ok) {
          await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: r.code, message: r.message });
          return true;
        }
        await deps.sendToBrowser(from, {
          type: "devconfig.result", v: 1, reqId: msg.reqId, path: pCheck.path, exists: true, config: r.config,
        });
        await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
        return true;
      }
      return false;
    },

    onWorkspaceMsg: async (from, msg) => {
      const ws = deps.getWorkspace();
      if (!ws) {
        await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "unavailable", message: "workspace not ready" });
        return;
      }
      const live = msg.payload.op === "session.alias"
        || msg.payload.op === "session.group"
        || msg.payload.op === "session.profile"
        || msg.payload.op === "session.delete"
        ? deps.getSession(msg.payload.sessionId)
        : undefined;
      const r = ws.applyUpdate(msg.payload, live);
      await deps.sendToBrowser(from, {
        type: "ack", v: 1, reqId: msg.reqId, ok: r.ok,
        ...(!r.ok ? { code: r.code, message: r.message } : {}),
      });
    },

    onChannelMsg: async (from, msg) => {
      if (msg.type === "channel.status") {
        const view = buildChannelsStatusView(deps.home, deps.getRunningChannels());
        await deps.sendToBrowser(from, { type: "channel.state", v: 1, channels: view });
        await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
        return true;
      }
      if (msg.type === "channel.save") {
        const r = saveChannelConfig(deps.home, {
          channel: msg.channel,
          enabled: msg.enabled,
          ...(msg.appId !== undefined ? { appId: msg.appId } : {}),
          ...(msg.appSecret !== undefined ? { appSecret: msg.appSecret } : {}),
          ...(msg.botToken !== undefined ? { botToken: msg.botToken } : {}),
          ...(msg.proxy !== undefined ? { proxy: msg.proxy } : {}),
        });
        if (!r.ok) {
          await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: r.code, message: r.message });
          return true;
        }
        deps.onConfigChanged();
        const view = buildChannelsStatusView(deps.home, deps.getRunningChannels());
        void deps.sendToBrowser("*", { type: "channel.state", v: 1, channels: view });
        await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
        return true;
      }
      if (msg.type === "channel.bindcode") {
        const view = buildChannelsStatusView(deps.home, deps.getRunningChannels());
        if (!view.feishu.configured && !view.telegram.configured) {
          await deps.sendToBrowser(from, {
            type: "ack", v: 1, reqId: msg.reqId, ok: false,
            code: "not_configured", message: "请先保存飞书或 Telegram 机器人凭据",
          });
          return true;
        }
        const now = Date.now();
        const code = createBindCode(deps.home, now);
        const ttlMinutes = Math.round(BIND_CODE_TTL_MS / 60000);
        await deps.sendToBrowser(from, {
          type: "channel.bindcode.result", v: 1, reqId: msg.reqId,
          code, ttlMinutes, expiresAt: now + BIND_CODE_TTL_MS,
        });
        await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
        return true;
      }
      if (msg.type === "channel.unbind") {
        unbindChannel(deps.home, msg.channel);
        const view = buildChannelsStatusView(deps.home, deps.getRunningChannels());
        void deps.sendToBrowser("*", { type: "channel.state", v: 1, channels: view });
        await deps.sendToBrowser(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
        return true;
      }
      return false;
    },
  };
}
