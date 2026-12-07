import { dlopen, FFIType, ptr } from "bun:ffi";
import type { PtyProcess } from "./pty";
import { Mirror9001Filter } from "./mirror-filter";

export const STD_OUTPUT_HANDLE = -11;
export const ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004;
export const DISABLE_NEWLINE_AUTO_RETURN = 0x0008;

export interface WinConsoleVtApi {
  getStdHandle(nStdHandle: number): unknown;
  getConsoleMode(handle: unknown): number | null;
  setConsoleMode(handle: unknown, mode: number): boolean;
}

let winVtApiCache: WinConsoleVtApi | null | undefined;
function defaultWinConsoleVtApi(): WinConsoleVtApi | null {
  if (winVtApiCache !== undefined) return winVtApiCache;
  if (process.platform !== "win32") return (winVtApiCache = null);
  try {
    const lib = dlopen("kernel32.dll", {
      GetStdHandle: { args: [FFIType.i32], returns: FFIType.ptr },
      GetConsoleMode: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      SetConsoleMode: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    });
    const syms = lib.symbols as unknown as {
      GetStdHandle: (n: number) => unknown;
      GetConsoleMode: (h: unknown, p: unknown) => number;
      SetConsoleMode: (h: unknown, mode: number) => number;
    };
    winVtApiCache = {
      getStdHandle: (n) => syms.GetStdHandle(n),
      getConsoleMode: (h) => {
        const buf = new Uint32Array(1);
        return syms.GetConsoleMode(h, ptr(buf)) ? (buf[0]! >>> 0) : null;
      },
      setConsoleMode: (h, mode) => Boolean(syms.SetConsoleMode(h, mode >>> 0)),
    };
  } catch {
    winVtApiCache = null;
  }
  return winVtApiCache;
}

/**
 * Windows 控制台开启 VT 输出与禁用自动换行回折（ENABLE_VIRTUAL_TERMINAL_PROCESSING | DISABLE_NEWLINE_AUTO_RETURN），
 * 防止 ConPTY 转发 ANSI 序列（如 TUI 整屏重绘）时出现叠字/错行；返回幂等恢复函数以便退出时还原原模式。
 */
export function enableWindowsConsoleVt(opts: {
  platform?: NodeJS.Platform;
  api?: WinConsoleVtApi | null;
} = {}): (() => void) | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return null;
  const api = opts.api !== undefined ? opts.api : defaultWinConsoleVtApi();
  if (!api) return null;
  try {
    const handle = api.getStdHandle(STD_OUTPUT_HANDLE);
    if (!handle || handle === -1 || handle === -1n || handle === 0xffffffff || handle === 0xffffffffffffffffn) {
      return null;
    }
    const origMode = api.getConsoleMode(handle);
    if (origMode === null || !Number.isFinite(origMode)) return null;
    const desired = (origMode | ENABLE_VIRTUAL_TERMINAL_PROCESSING | DISABLE_NEWLINE_AUTO_RETURN) >>> 0;
    const ok = api.setConsoleMode(handle, desired)
      || api.setConsoleMode(handle, (origMode | ENABLE_VIRTUAL_TERMINAL_PROCESSING) >>> 0);
    if (!ok) return null;
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      try { api.setConsoleMode(handle, origMode >>> 0); } catch { /* ignore */ }
    };
  } catch {
    return null;
  }
}

export interface MirrorStdin {
  on(event: "data", cb: (d: string | Uint8Array) => void): unknown;
  setRawMode?: (raw: boolean) => void;
}
export interface MirrorStdout {
  write(s: string): unknown;
  columns?: number;
  rows?: number;
  on?: (event: "resize", cb: () => void) => unknown;
}
export interface WindowSize { cols: number; rows: number }

export interface ConsoleMirrorOptions {
  pty: PtyProcess;
  stdin: MirrorStdin;
  stdout: MirrorStdout;
  onOutput?: (chunk: string) => void;
  debounceMs?: number;
  getWindowSize?: () => WindowSize | null;
  isNarrow?: () => boolean;
  onExitNarrow?: (size: WindowSize) => void;
  onPcKey?: () => void;
  /** 测试用：替换 Windows 控制台 VT 模式开启逻辑 */
  enableWinConsoleVt?: () => (() => void) | null;
}

/**
 * 终端自动应答（整块只由应答组成时不计为用户按键，仍照常转发）。
 * P18-S7：新版 ConPTY 会请求 DA1 与焦点通知，应答可能与其他应答粘在一起到达，因此按"去掉所有应答后为空"判断。
 */
const AUTO_REPLY_ANY = new RegExp([
  /\x1b\[[?>][\d;]*c/.source, // DA1 / DA2
  /\x1b\[[IO]/.source, // 焦点进入/离开
  /\x1b\[\d+;\d+R/.source, // 光标位置
  /\x1b\[\?[\d;]*\$y/.source, // DECRQM 模式应答
  /\x1b\[\?\d*u/.source, // 键盘协议查询应答
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.source, // OSC 应答（颜色等）
  /\x1bP[^\x1b]*\x1b\\/.source, // DCS 应答（XTVERSION 等）
  /\x1b\[<\d+;\d+;\d+[Mm]/.source, // SGR 鼠标报告：鼠标移动/滚轮不是"电脑正在打字"（新版 ConPTY 下鼠标可用）
].join("|"), "g");
export function isTerminalAutoReply(s: string): boolean {
  return !!s && s.replace(AUTO_REPLY_ANY, "") === "";
}

export function initialPtySize(size: WindowSize | null | undefined): WindowSize {
  if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return { cols: 120, rows: 40 };
  return { cols: Math.max(20, Math.floor(size.cols)), rows: Math.max(10, Math.floor(size.rows)) };
}

export class ConsoleMirror {
  lastPcKeyAt = 0;
  cols: number;
  rows: number;
  private pty: PtyProcess;
  private stdin: MirrorStdin;
  private stdout: MirrorStdout;
  private onOutput: (chunk: string) => void;
  private filter: Mirror9001Filter;
  private debounceMs: number;
  private getWindowSize: () => WindowSize | null;
  private isNarrowFn: () => boolean;
  private onExitNarrow?: (size: WindowSize) => void;
  private onPcKey?: () => void;
  private enableWinVt: () => (() => void) | null;
  private restoreWinVt: (() => void) | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSize: WindowSize | null = null;
  private started = false;

  constructor(opts: ConsoleMirrorOptions) {
    this.pty = opts.pty;
    this.stdin = opts.stdin;
    this.stdout = opts.stdout;
    this.onOutput = opts.onOutput ?? (() => {});
    this.debounceMs = opts.debounceMs ?? 300;
    this.getWindowSize = opts.getWindowSize ?? (() => {
      const c = this.stdout.columns;
      const r = this.stdout.rows;
      return typeof c === "number" && typeof r === "number" && c > 0 && r > 0 ? { cols: c, rows: r } : null;
    });
    this.isNarrowFn = opts.isNarrow ?? (() => false);
    this.onExitNarrow = opts.onExitNarrow;
    this.onPcKey = opts.onPcKey;
    this.enableWinVt = opts.enableWinConsoleVt ?? (() => enableWindowsConsoleVt());
    const init = initialPtySize(this.getWindowSize());
    this.cols = init.cols;
    this.rows = init.rows;
    this.filter = new Mirror9001Filter((s) => {
      try { this.stdout.write(s); } catch { /* ignore */ }
    });
  }

  get windowSize(): WindowSize { return { cols: this.cols, rows: this.rows }; }

  start(): void {
    if (this.started) return;
    this.started = true;
    try { this.restoreWinVt = this.enableWinVt(); } catch { this.restoreWinVt = null; }
    try { this.stdin.setRawMode?.(true); } catch { /* 非 TTY 时忽略 */ }
    this.stdin.on("data", (d) => this.handlePcInput(d));
    this.pty.onData((s) => this.handlePtyOutput(s));
    if (this.stdout.on) {
      try {
        this.stdout.on("resize", () => {
          const size = this.getWindowSize();
          if (size) this.notifyWindowResize(size);
        });
      } catch { /* ignore */ }
    }
  }

  stop(): void {
    if (this.resizeTimer) { clearTimeout(this.resizeTimer); this.resizeTimer = null; }
    try { this.filter.flush(); } catch { /* ignore */ }
    try { this.stdin.setRawMode?.(false); } catch { /* ignore */ }
    try { this.restoreWinVt?.(); } catch { /* ignore */ }
    this.restoreWinVt = null;
  }

  /** 电脑键盘输入（含 daemon.testPcInput 复用同一路径）：转发伪终端并更新 lastPcKeyAt */
  handlePcInput(d: string | Uint8Array): void {
    const s = typeof d === "string" ? d : new TextDecoder().decode(d);
    if (!s) return;
    if (!isTerminalAutoReply(s)) { this.lastPcKeyAt = Date.now(); try { this.onPcKey?.(); } catch { /* ignore */ } }
    this.pty.write(s);
  }

  handlePtyOutput(s: string): void {
    this.onOutput(s);
    this.filter.push(s);
  }

  /** 窗口尺寸变化：去抖后非窄屏调整伪终端，窄屏则请求退出窄屏 */
  notifyWindowResize(size: WindowSize): void {
    const norm = initialPtySize(size);
    // 记录窗口当前尺寸（窄屏恢复时以此为准）；窄屏判定用伪终端当前尺寸在执行时处理
    this.pendingSize = norm;
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      const target = this.pendingSize;
      this.pendingSize = null;
      if (!target) return;
      this.cols = target.cols;
      this.rows = target.rows;
      if (this.isNarrowFn()) this.onExitNarrow?.(target);
      else this.pty.resize(target.cols, target.rows);
    }, this.debounceMs);
    (this.resizeTimer as unknown as { unref?: () => void }).unref?.();
  }
}
