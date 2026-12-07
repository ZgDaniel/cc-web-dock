import { useEffect, useRef, useState } from "react";
import { resolveActiveDialog, useActiveDialog } from "../lib/dialog";

export default function AppDialog() {
  const active = useActiveDialog();
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!active) return;
    if (active.kind === "prompt") {
      setValue(active.opts.defaultValue ?? "");
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    } else {
      requestAnimationFrame(() => confirmBtnRef.current?.focus());
    }
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        resolveActiveDialog(active.kind === "confirm" ? false : null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  if (!active) return null;

  if (active.kind === "confirm") {
    const { title, message, confirmText = "确定", cancelText = "取消", danger } = active.opts;
    return (
      <div className="modal-backdrop dialog-backdrop" onClick={() => resolveActiveDialog(false)}>
        <div className="modal-panel dialog-panel" onClick={(e) => e.stopPropagation()} role="alertdialog" aria-modal="true" aria-label={title}>
          <div className="modal-head">
            <h2>{title}</h2>
            <button type="button" className="icon-btn-sm" aria-label="关闭" onClick={() => resolveActiveDialog(false)}>✕</button>
          </div>
          <div className="modal-body dialog-body">
            <p className="dialog-msg">{message}</p>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={() => resolveActiveDialog(false)}>{cancelText}</button>
            <button
              ref={confirmBtnRef}
              type="button"
              className={danger ? "btn btn-danger-solid" : "btn btn-primary"}
              onClick={() => resolveActiveDialog(true)}
            >
              {confirmText}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const { title, message, placeholder, confirmText = "确定", cancelText = "取消", allowEmpty = false } = active.opts;
  const canSubmit = allowEmpty || value.trim().length > 0;

  function submitPrompt(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    resolveActiveDialog(value);
  }

  return (
    <div className="modal-backdrop dialog-backdrop" onClick={() => resolveActiveDialog(null)}>
      <form className="modal-panel dialog-panel" onClick={(e) => e.stopPropagation()} onSubmit={submitPrompt} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn-sm" aria-label="关闭" onClick={() => resolveActiveDialog(null)}>✕</button>
        </div>
        <div className="modal-body dialog-body">
          {message && <p className="dialog-msg">{message}</p>}
          <input
            ref={inputRef}
            type="text"
            className="text-input dialog-input"
            placeholder={placeholder ?? ""}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            autoComplete="off"
          />
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={() => resolveActiveDialog(null)}>{cancelText}</button>
          <button type="submit" className="btn btn-primary" disabled={!canSubmit}>{confirmText}</button>
        </div>
      </form>
    </div>
  );
}
