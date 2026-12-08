import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentEngine } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { newReqId } from "../../lib/hub-client";
import { enterSubmitted } from "../../lib/format";
import { formatFileSize, formatUploadPromptText, uploadFile } from "../../lib/file-transfer";
import { confirmDialog } from "../../lib/dialog";
import { compressImageFile } from "../../lib/image-compress";
import {
  canSubmitInput,
  executeInputSend,
  INPUT_SEND_TIMEOUT_MS,
  resolveInputPlaceholder,
} from "../../lib/input-state";
import { usePrefs } from "../../lib/settings";
import { filterSlashCommands, SLASH_COMMANDS } from "../../lib/slash-commands";
import { expandSlashMacro, useMacroConfig } from "../../lib/slash-macros";
import { isTransportReady, useStore } from "../../state/store";

export { canSubmitInput, resolveInputPlaceholder };

export interface AttachedFileItem {
  id: string;
  name: string;
  size: number;
  mime: string;
  status: "uploading" | "ready" | "error";
  percent: number;
  path?: string;
  error?: string;
  rawFile?: File;
  abort?: AbortController;
}

function isTouchMobile(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(max-width: 768px), (pointer: coarse)").matches;
}

export default function InputBar({
  sessionId,
  client,
  engine,
  sleeping,
  waking,
  onWakeBeforeSend,
  onWakeOnly,
  kbExpanded,
  onToggleKb,
  onSlashInteractive,
  externalAttachments,
  onConsumeExternal,
  droppedFiles,
  onConsumeDropped,
}: {
  sessionId: string;
  client: HubClient;
  engine?: AgentEngine;
  sleeping?: boolean;
  waking?: boolean;
  onWakeBeforeSend?: () => Promise<boolean>;
  onWakeOnly?: () => void;
  kbExpanded?: boolean;
  onToggleKb?: () => void;
  onSlashInteractive: () => void;
  externalAttachments?: Array<{ path: string; name: string; size: number; mime: string }>;
  onConsumeExternal?: () => void;
  droppedFiles?: File[];
  onConsumeDropped?: () => void;
}) {
  const state = useStore();
  const prefs = usePrefs();
  const macroConfig = useMacroConfig();
  const transportReady = isTransportReady(state);
  const phase = state.states[sessionId]?.phase;
  const running = phase === "thinking" || phase === "tool" || phase === "compacting";
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [attachments, setAttachments] = useState<AttachedFileItem[]>([]);
  const [slashIdx, setSlashIdx] = useState(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const shiftEnter = useRef(false);
  const sendingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const slashMatches = useMemo(() => filterSlashCommands(text, engine, macroConfig.macros), [text, engine, macroConfig.macros]);
  const slashOpen = slashMatches.length > 0;

  useEffect(() => {
    setSlashIdx(0);
  }, [text]);

  useEffect(() => {
    if (!externalAttachments?.length) return;
    setAttachments((prev) => {
      const next = [...prev];
      for (const ext of externalAttachments) {
        if (next.some((a) => a.path && a.path.toLowerCase() === ext.path.toLowerCase())) continue;
        next.push({ id: newReqId(), name: ext.name, size: ext.size, mime: ext.mime, status: "ready", percent: 100, path: ext.path });
      }
      return next;
    });
    onConsumeExternal?.();
  }, [externalAttachments, onConsumeExternal]);

  useEffect(() => {
    if (!droppedFiles?.length) return;
    void startUploads(droppedFiles);
    onConsumeDropped?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [droppedFiles]);

  function autoGrow() {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(168, el.scrollHeight)}px`;
  }

  function runUploadItem(id: string, file: File) {
    const ctl = new AbortController();
    setAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, status: "uploading", percent: 0, error: undefined, abort: ctl } : a)));
    void uploadFile(client, file, {
      sessionId,
      signal: ctl.signal,
      onProgress: (p) => {
        setAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, percent: p.percent } : a)));
      },
    }).then((res) => {
      setAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, status: "ready", percent: 100, path: res.path, name: res.name, size: res.size, mime: res.mime, error: undefined, abort: undefined } : a)));
    }).catch((err) => {
      if (ctl.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      setAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, status: "error", error: msg, abort: undefined } : a)));
    });
  }

  async function startUploads(files: File[]) {
    if (!files.length) return;
    if (sleeping) {
      setNote("会话当前处于休眠状态，请先点击「唤醒」后再上传附件或图片");
      return;
    }
    setNote("");
    for (const orig of files) {
      const file = prefs.compressImages ? await compressImageFile(orig) : orig;
      const id = newReqId();
      const entry: AttachedFileItem = {
        id,
        name: file.name || "image.png",
        size: file.size,
        mime: file.type || "application/octet-stream",
        status: "uploading",
        percent: 0,
        rawFile: file,
      };
      setAttachments((prev) => [...prev, entry]);
      runUploadItem(id, file);
    }
  }

  function retryAttachment(id: string) {
    const item = attachments.find((a) => a.id === id);
    if (!item?.rawFile) return;
    setNote("");
    runUploadItem(id, item.rawFile);
  }

  function removeAttachment(id: string) {
    setAttachments((prev) => {
      const item = prev.find((a) => a.id === id);
      item?.abort?.abort();
      return prev.filter((a) => a.id !== id);
    });
  }

  function pickSlash(cmd: string) {
    setText(`${cmd} `);
    requestAnimationFrame(() => {
      autoGrow();
      ref.current?.focus();
    });
  }

  const uploading = attachments.some((a) => a.status === "uploading");
  const hasFailed = attachments.some((a) => a.status === "error");
  const readyFiles = attachments.filter((a) => a.status === "ready" && a.path);

  async function send(force = false, value?: string) {
    if (sendingRef.current) return;
    const hasReadyFiles = readyFiles.length > 0;
    const outcome = await executeInputSend({
      rawText: value ?? text,
      hasReadyFiles,
      transportReady,
      waking: Boolean(waking),
      sleeping: Boolean(sleeping),
      uploading,
      hasFailedAttachments: hasFailed,
      force,
      isMounted: () => mountedRef.current,
      onWakeBeforeSend,
      buildPayload: (raw) => {
        const macro = expandSlashMacro(raw);
        const bodyText = macro.matched ? macro.expanded : raw;
        const payload = hasReadyFiles
          ? formatUploadPromptText(readyFiles.map((f) => ({ path: f.path!, size: f.size, mime: f.mime })), bodyText)
          : bodyText;
        return { payload, macroMatched: macro.matched };
      },
      sendRequest: (payload, forceFlag) => client.request(
        {
          type: "input.text",
          v: 1,
          reqId: newReqId(),
          sessionId,
          text: payload,
          ...(forceFlag ? { force: true } : {}),
        },
        INPUT_SEND_TIMEOUT_MS,
      ),
      onSendingChange: (next) => {
        sendingRef.current = next;
        setSending(next);
      },
      onNote: setNote,
      onCommitted: (raw, macroMatched) => {
        setText("");
        setAttachments([]);
        setNote("");
        requestAnimationFrame(() => {
          const el = ref.current;
          if (el) el.style.height = "";
          autoGrow();
        });
        const trimmed = raw.trim();
        if (!macroMatched && !hasReadyFiles && trimmed.startsWith("/")) {
          const bare = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
          const meta = SLASH_COMMANDS.find((c) => c.cmd === bare);
          if (trimmed === "/" || meta?.interactive) {
            onSlashInteractive();
          }
        }
      },
    });

    if (outcome.status === "pc_typing" && mountedRef.current) {
      const ok = await confirmDialog({
        title: "终端正在输入",
        message: "检测到服务器终端刚刚有键盘输入，仍要强制发送这条消息吗？",
        confirmText: "仍然发送",
      });
      if (ok && mountedRef.current) {
        void send(true, outcome.raw);
      }
    }
  }

  const sendRef = useRef(send);
  sendRef.current = send;
  const mobileNewlineRef = useRef(prefs.mobileEnterNewline);
  mobileNewlineRef.current = prefs.mobileEnterNewline;

  // 仅在移动端关闭了“回车换行”时启用 beforeinput 拦截，PC 端完全交给 onKeyDown 处理（避免误拦 Shift+Enter 换行）
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onBefore = (ev: Event) => {
      const ie = ev as InputEvent;
      if (ie.inputType !== "insertLineBreak" && ie.inputType !== "insertParagraph") return;
      if (!isTouchMobile() || mobileNewlineRef.current) return;
      if (shiftEnter.current) return;
      ie.preventDefault();
      void sendRef.current();
    };
    el.addEventListener("beforeinput", onBefore);
    return () => el.removeEventListener("beforeinput", onBefore);
  }, []);

  async function stop() {
    if (!transportReady) return;
    await client.request({ type: "input.keys", v: 1, reqId: newReqId(), sessionId, keys: ["esc"] });
  }

  const canSend = canSubmitInput({
    transportReady,
    sending,
    waking: Boolean(waking),
    uploading,
    hasFailedAttachments: hasFailed,
    hasText: text.trim().length > 0,
    hasReadyFiles: readyFiles.length > 0,
  });
  const mobileNewline = prefs.mobileEnterNewline && isTouchMobile();
  const placeholder = resolveInputPlaceholder({
    transportReady,
    waking: Boolean(waking),
    sleeping: Boolean(sleeping),
    hasReadyFiles: readyFiles.length > 0,
  });

  return (
    <div className="input-bar">
      {slashOpen && (
        <div className="slash-menu" role="listbox" aria-label="快捷斜杠命令">
          {slashMatches.map((item, idx) => (
            <button
              key={item.cmd}
              type="button"
              role="option"
              aria-selected={idx === slashIdx}
              className={idx === slashIdx ? "slash-item active" : "slash-item"}
              onMouseDown={(e) => { e.preventDefault(); pickSlash(item.cmd); }}
            >
              <span className="slash-cmd">{item.cmd}</span>
              <span className="slash-desc">{item.desc}</span>
              {item.isMacro && <span className="slash-tag macro">指令宏</span>}
              {item.interactive && <span className="slash-tag">终端交互</span>}
            </button>
          ))}
        </div>
      )}

      {sleeping && (
        <div className="sleep-input-bar" role="status">
          <span className="sleep-input-hint">
            {waking ? "⏳ 正在唤醒会话…" : "💤 已休眠 · 发消息自动唤醒"}
          </span>
          {onWakeOnly && (
            <button
              type="button"
              className="btn mini-action"
              disabled={!transportReady || waking || sending}
              onClick={onWakeOnly}
            >
              {waking ? "唤醒中…" : "仅唤醒"}
            </button>
          )}
        </div>
      )}

      {note && <div className="muted input-note" role="status">{note}</div>}

      {attachments.length > 0 && (
        <div className="attach-strip" aria-label="待发送附件">
          {attachments.map((a) => (
            <div key={a.id} className={`attach-chip st-${a.status}`}>
              <span className="attach-name" title={a.path ?? a.name}>
                {a.status === "uploading"
                  ? `⬆ ${a.name} (${a.percent}%)`
                  : a.status === "error"
                    ? `⚠ ${a.name}：${a.error ?? "失败"}`
                    : `✓ ${a.name} (${formatFileSize(a.size)})`}
              </span>
              {a.status === "error" && a.rawFile && (
                <button type="button" className="attach-retry" onClick={() => retryAttachment(a.id)}>重试</button>
              )}
              <button type="button" className="attach-del" aria-label={`移除 ${a.name}`} onClick={() => removeAttachment(a.id)}>✕</button>
            </div>
          ))}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onClick={(e) => { (e.currentTarget as HTMLInputElement).value = ""; }}
        onChange={(e) => {
          const files = e.target.files ? Array.from(e.target.files) : [];
          if (files.length) void startUploads(files);
        }}
      />

      <div className={`input-shell${sending ? " is-sending" : ""}`}>
        <button
          type="button"
          className="btn attach-btn"
          aria-label="上传图片或文件"
          title={sleeping ? "请先唤醒会话后再上传附件" : "上传图片或文件（支持拖拽与剪贴板粘贴）"}
          disabled={!transportReady || sleeping || waking || sending}
          onClick={() => fileInputRef.current?.click()}
        >
          📎
        </button>

        {onToggleKb && !sleeping && (
          <button
            type="button"
            className={kbExpanded ? "btn attach-btn kb-toggle-btn active" : "btn attach-btn kb-toggle-btn"}
            aria-label={kbExpanded ? "收起快捷键盘" : "展开快捷键盘"}
            title="终端快捷键 / 电脑键盘"
            onClick={onToggleKb}
          >
            ⌨
          </button>
        )}

        <textarea
          ref={ref}
          className="input-text"
          rows={1}
          value={text}
          disabled={sending || Boolean(waking)}
          placeholder={placeholder}
          enterKeyHint={mobileNewline ? "enter" : "send"}
          onPaste={(e) => {
            if (sending || waking || !transportReady) return;
            const pastedFiles = Array.from(e.clipboardData?.files ?? []);
            if (pastedFiles.length > 0) {
              e.preventDefault();
              void startUploads(pastedFiles);
            }
          }}
          onChange={(e) => {
            if (sendingRef.current || waking) return;
            const next = e.target.value;
            const wasShiftEnter = shiftEnter.current;
            shiftEnter.current = false;
            // 仅移动端开启“回车直接发送”且非 Shift+Enter 时，作为输入法兜底提交
            if (isTouchMobile() && !mobileNewline && !wasShiftEnter && !slashOpen && enterSubmitted(text, next)) {
              void send(false, text);
              return;
            }
            setText(next);
            autoGrow();
          }}
          onKeyDown={(e) => {
            if (slashOpen) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSlashIdx((i) => (i + 1) % slashMatches.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing)) {
                const chosen = slashMatches[slashIdx];
                if (chosen) {
                  e.preventDefault();
                  pickSlash(chosen.cmd);
                  return;
                }
              }
              if (e.key === "Escape") {
                setText((t) => `${t} `);
                return;
              }
            }
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            if (mobileNewline) return;
            if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) {
              shiftEnter.current = true;
              return;
            }
            e.preventDefault();
            void send();
          }}
        />

        {running && !sleeping && (
          <button
            type="button"
            className="btn btn-danger send-btn"
            title="发送 Esc 中断当前输出"
            disabled={!transportReady}
            onClick={() => void stop()}
          >
            停止
          </button>
        )}
        <button type="button" className="btn btn-primary send-btn" disabled={!canSend} onClick={() => void send()}>
          {sending ? "发送中…" : waking ? "唤醒中…" : sleeping ? "唤醒并发送" : "发送"}
        </button>
      </div>
    </div>
  );
}
