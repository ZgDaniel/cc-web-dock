import { useSyncExternalStore } from "react";

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

export interface PromptOptions {
  title: string;
  message?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmText?: string;
  cancelText?: string;
  /** 允许留空提交（例如清空别名恢复默认标题） */
  allowEmpty?: boolean;
}

export type ActiveDialog =
  | { kind: "confirm"; opts: ConfirmOptions; resolve: (ok: boolean) => void }
  | { kind: "prompt"; opts: PromptOptions; resolve: (val: string | null) => void };

let queue: ActiveDialog[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

export function useActiveDialog(): ActiveDialog | null {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    () => queue[0] ?? null,
  );
}

export function resolveActiveDialog(value: boolean | string | null): void {
  const cur = queue[0];
  if (!cur) return;
  queue = queue.slice(1);
  emit();
  if (cur.kind === "confirm") cur.resolve(Boolean(value));
  else cur.resolve(typeof value === "string" ? value : null);
}

export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    queue = [...queue, { kind: "confirm", opts, resolve }];
    emit();
  });
}

export function promptDialog(opts: PromptOptions): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    queue = [...queue, { kind: "prompt", opts, resolve }];
    emit();
  });
}
