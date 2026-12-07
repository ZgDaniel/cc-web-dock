/**
 * 聊天通道配置读写与脱敏视图（供网页端设置弹窗通过 E2EE 调用）：
 * - 密钥（Feishu App Secret、Telegram Bot Token）仅在 VPS 侧读写，绝不向浏览器回传明文；
 * - 复用 config.json 与 state/channels.json，与 CLI `claudedock channel` 完全互通。
 */
import type { ChannelId, ChannelsStatusView } from "@claudedock/shared";
import { loadConfig, loadRawConfig, saveConfig } from "../config";
import { maskApiKey } from "../profiles-store";
import { loadChannelsState } from "./channels/store";

export interface SaveChannelInput {
  channel: ChannelId;
  enabled: boolean;
  appId?: string;
  appSecret?: string;
  botToken?: string;
  proxy?: string;
}

export type SaveChannelResult = { ok: true } | { ok: false; code: string; message: string };

export function buildChannelsStatusView(home: string, running: ChannelId[] = []): ChannelsStatusView {
  const cfg = loadConfig(home);
  const st = loadChannelsState(home);
  const runSet = new Set<ChannelId>(running);

  const fs = cfg.channels.feishu;
  const fsAppId = (fs.appId ?? "").trim();
  const fsSecret = (fs.appSecret ?? "").trim();
  const fsBind = st.bindings.feishu;

  const tg = cfg.channels.telegram;
  const tgToken = (tg.botToken ?? "").trim();
  const tgProxy = (tg.proxy ?? "").trim();
  const tgBind = st.bindings.telegram;

  return {
    feishu: {
      enabled: fs.enabled === true,
      configured: Boolean(fsAppId && fsSecret),
      running: runSet.has("feishu"),
      appId: fsAppId,
      hasSecret: Boolean(fsSecret),
      secretHint: fsSecret ? maskApiKey(fsSecret) : "",
      binding: fsBind ? { ...(fsBind.userName ? { userName: fsBind.userName } : {}), boundAt: fsBind.boundAt } : null,
    },
    telegram: {
      enabled: tg.enabled === true,
      configured: Boolean(tgToken),
      running: runSet.has("telegram"),
      hasToken: Boolean(tgToken),
      tokenHint: tgToken ? maskApiKey(tgToken) : "",
      proxy: tgProxy,
      binding: tgBind ? { ...(tgBind.userName ? { userName: tgBind.userName } : {}), boundAt: tgBind.boundAt } : null,
    },
  };
}

export function saveChannelConfig(home: string, input: SaveChannelInput): SaveChannelResult {
  const raw = loadRawConfig(home);
  if (input.channel === "feishu") {
    const prev = raw.channels.feishu;
    const nextAppId = input.appId !== undefined ? input.appId.trim() : (prev.appId ?? "").trim();
    const incomingSecret = input.appSecret?.trim() ?? "";
    const nextSecret = incomingSecret || (prev.appSecret ?? "").trim();

    if (input.enabled || nextAppId || incomingSecret) {
      if (input.enabled && (!nextAppId || !nextSecret)) {
        return { ok: false, code: "invalid_input", message: "启用飞书通道需填写完整的 App ID 与 App Secret" };
      }
      if (nextAppId && !/^cli_[A-Za-z0-9]+$/.test(nextAppId)) {
        return { ok: false, code: "invalid_input", message: "App ID 格式不对（应以 cli_ 开头）" };
      }
      if (incomingSecret && incomingSecret.length < 16) {
        return { ok: false, code: "invalid_input", message: "App Secret 太短（至少 16 位）" };
      }
    }

    raw.channels = {
      ...raw.channels,
      feishu: { ...prev, enabled: input.enabled, appId: nextAppId, appSecret: nextSecret },
    };
    saveConfig(home, raw);
    return { ok: true };
  }

  const prev = raw.channels.telegram;
  const incomingToken = input.botToken?.trim() ?? "";
  const nextToken = incomingToken || (prev.botToken ?? "").trim();
  const nextProxy = input.proxy !== undefined ? input.proxy.trim() : (prev.proxy ?? "").trim();

  if (input.enabled && !nextToken) {
    return { ok: false, code: "invalid_input", message: "启用 Telegram 通道需填写 Bot Token" };
  }
  if (incomingToken && !/^\d+:[A-Za-z0-9_-]{20,}$/.test(incomingToken)) {
    return { ok: false, code: "invalid_input", message: "Telegram Bot Token 格式不对（应类似 123456789:AA…）" };
  }
  if (nextProxy && !/^(https?|socks5h?):\/\/[^\s]+$/i.test(nextProxy)) {
    return { ok: false, code: "invalid_input", message: "代理地址格式不对（应以 http://、https:// 或 socks5:// 开头）" };
  }

  raw.channels = {
    ...raw.channels,
    telegram: { ...prev, enabled: input.enabled, botToken: nextToken, proxy: nextProxy },
  };
  saveConfig(home, raw);
  return { ok: true };
}
