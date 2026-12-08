import type { AckResult } from "./hub-client";
import { isTransportReady, type WebState } from "../state/store";

/** 对话与终端输入请求超时（配合 HubClient 断线秒级失败，避免长时间僵尸挂起） */
export const INPUT_SEND_TIMEOUT_MS = 12_000;

export interface CanSubmitInputParams {
  transportReady: boolean;
  sending: boolean;
  waking: boolean;
  hasText: boolean;
  hasReadyFiles: boolean;
  uploading?: boolean;
  hasFailedAttachments?: boolean;
}

/**
 * 单一提交门禁：发送按钮 disabled、键盘 Enter、beforeinput、输入法回车与 send() 入口全部共用，
 * 彻底杜绝按钮态与快捷键态分裂导致的弱网吞字或误发。
 */
export function canSubmitInput(p: CanSubmitInputParams): boolean {
  if (!p.transportReady || p.sending || p.waking) return false;
  if (p.uploading || p.hasFailedAttachments) return false;
  return p.hasText || p.hasReadyFiles;
}

export interface InputPlaceholderParams {
  transportReady: boolean;
  waking: boolean;
  sleeping: boolean;
  hasReadyFiles: boolean;
}

/**
 * 精简输入框占位文案：全场景短句，保证 360px 手机窄屏及大字号下完整单行展示无截断。
 */
export function resolveInputPlaceholder(p: InputPlaceholderParams): string {
  if (!p.transportReady) return "网络重连中…";
  if (p.waking) return "正在唤醒…";
  if (p.sleeping) return "发消息自动唤醒";
  if (p.hasReadyFiles) return "输入说明（可留空）";
  return "输入消息或 /";
}

/** 统一会话顶部连接异常横幅文案（与 isTransportReady 严格同源） */
export function resolveTransportBanner(state: Pick<WebState, "conn" | "deviceOnline">): string | null {
  if (isTransportReady(state)) return null;
  if (state.conn === "open" && !state.deviceOnline) {
    return "电脑离线，正在显示本地离线缓存（恢复在线后将自动同步）";
  }
  return "网络重连中，正在显示本地离线缓存（恢复连接后将自动同步）";
}

/** 统一发送失败提示：向用户明确说明草稿与附件已完整保留 */
export function formatSendFailureNote(res: Pick<AckResult, "code" | "message">): string {
  if (res.code === "disconnected" || res.code === "device_offline" || res.code === "timeout") {
    return "发送未送达，内容已保留，请稍后重试";
  }
  const msg = res.message?.trim();
  if (msg) {
    return msg.includes("已保留") ? msg : `${msg}（内容已保留）`;
  }
  return `发送未送达（${res.code ?? "unknown"}），内容已保留，请稍后重试`;
}

export interface InputSendTransactionParams {
  rawText: string;
  hasReadyFiles: boolean;
  transportReady: boolean;
  waking: boolean;
  sleeping: boolean;
  uploading: boolean;
  hasFailedAttachments: boolean;
  force: boolean;
  isMounted?: () => boolean;
  onWakeBeforeSend?: () => Promise<boolean>;
  buildPayload: (raw: string) => { payload: string; macroMatched: boolean };
  sendRequest: (payload: string, force: boolean) => Promise<AckResult>;
  onSendingChange: (sending: boolean) => void;
  onNote: (note: string) => void;
  onCommitted: (raw: string, macroMatched: boolean) => void;
}

export type InputSendOutcome =
  | { status: "ignored" }
  | { status: "blocked"; reason: "offline" | "uploading" | "failed_attachments" }
  | { status: "wake_failed" }
  | { status: "committed" }
  | { status: "pc_typing"; raw: string }
  | { status: "failed"; ack: AckResult };

/**
 * 事务型发送编排（Commit-on-Ack）：
 * - 入口复用唯一门禁 `canSubmitInput`；
 * - 整个唤醒与发送等待期间不清空草稿和附件；
 * - 仅收到服务端 `ack.ok === true` 才调用 `onCommitted` 清空输入；
 * - 任一环节失败或断线时原样保留草稿与附件，立即解除发送锁并给出保留提示。
 */
export async function executeInputSend(p: InputSendTransactionParams): Promise<InputSendOutcome> {
  const isAlive = p.isMounted ?? (() => true);
  if (p.waking) return { status: "ignored" };
  const raw = p.rawText.trimEnd();
  const hasText = raw.trim().length > 0;
  if (!hasText && !p.hasReadyFiles) return { status: "ignored" };

  if (!p.transportReady) {
    p.onNote("网络重连中，内容已保留，恢复后请重试");
    return { status: "blocked", reason: "offline" };
  }
  if (p.uploading) {
    p.onNote("文件正在上传，请等待上传完成后再发送…");
    return { status: "blocked", reason: "uploading" };
  }
  if (p.hasFailedAttachments) {
    p.onNote("有附件上传失败，请先点击「重试」或移除失败附件");
    return { status: "blocked", reason: "failed_attachments" };
  }
  if (!canSubmitInput({
    transportReady: p.transportReady,
    sending: false,
    waking: p.waking,
    uploading: p.uploading,
    hasFailedAttachments: p.hasFailedAttachments,
    hasText,
    hasReadyFiles: p.hasReadyFiles,
  })) {
    return { status: "ignored" };
  }

  p.onSendingChange(true);
  p.onNote("");
  try {
    if (p.sleeping && p.onWakeBeforeSend) {
      p.onNote("正在唤醒会话并恢复上下文，请稍候…");
      const woke = await p.onWakeBeforeSend();
      if (!isAlive()) return { status: "ignored" };
      if (!woke) {
        p.onNote("唤醒未完成，内容已保留，请稍后重试");
        return { status: "wake_failed" };
      }
      p.onNote("");
    }

    const { payload, macroMatched } = p.buildPayload(raw);
    const ack = await p.sendRequest(payload, p.force);
    if (!isAlive()) return { status: "ignored" };

    if (ack.ok) {
      p.onCommitted(raw, macroMatched);
      return { status: "committed" };
    }
    if (ack.code === "pc_typing" && !p.force) {
      return { status: "pc_typing", raw };
    }
    p.onNote(formatSendFailureNote(ack));
    return { status: "failed", ack };
  } finally {
    if (isAlive()) {
      p.onSendingChange(false);
    }
  }
}
