/**
 * 桌面端终端鼠标滚轮 / 触控板滚动折算工具：
 * 与 Agent 端 `terminal.scroll` 约定保持一致：
 * - `deltaLines < 0`（对应 WheelEvent `deltaY < 0`，向上滚动）= 向上翻阅更早的历史；
 * - `deltaLines > 0`（对应 WheelEvent `deltaY > 0`，向下滚动）= 向下翻阅更新内容。
 */

export const DOM_DELTA_PIXEL = 0;
export const DOM_DELTA_LINE = 1;
export const DOM_DELTA_PAGE = 2;

/** 像素模式（DOM_DELTA_PIXEL）下每行对应像素数：标准一格 100px = 3 行 */
export const WHEEL_PIXELS_PER_LINE = 100 / 3;
/** 协议单次 terminal.scroll 允许的最大行数绝对值 */
export const MAX_SCROLL_LINES = 60;

export interface WheelDeltaInput {
  deltaY: number;
  deltaMode?: number;
  /** 当前终端可见行数（用于 DOM_DELTA_PAGE 折算），默认 24 */
  pageRows?: number;
}

export interface WheelAccResult {
  /** 本次累计满整行后应发出的行数（0 表示尚不足 1 行） */
  lines: number;
  /** 扣减整数行后保留的小数余量（供触控板连续微幅滑动累计） */
  remainder: number;
}

/** 钳制单次滚动行数到协议合法范围 [-60, 60] 的整数 */
export function clampScrollLines(lines: number): number {
  if (!Number.isFinite(lines)) return 0;
  const n = Math.trunc(lines);
  return Math.max(-MAX_SCROLL_LINES, Math.min(MAX_SCROLL_LINES, n));
}

/** 将单次 WheelEvent 增量折算为带小数的逻辑行数 */
export function wheelEventToRawLines(input: WheelDeltaInput): number {
  const { deltaY, deltaMode = DOM_DELTA_PIXEL, pageRows = 24 } = input;
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
  if (deltaMode === DOM_DELTA_LINE) {
    return deltaY;
  }
  if (deltaMode === DOM_DELTA_PAGE) {
    const rows = Number.isFinite(pageRows) && pageRows > 0 ? Math.floor(pageRows) : 24;
    return deltaY * Math.max(1, rows - 2);
  }
  return deltaY / WHEEL_PIXELS_PER_LINE;
}

/**
 * 累加触控板/滚轮增量并拆分出整数行数与余量：
 * - 若方向发生反转，自动重置旧方向的残余小数，避免反向手势滞后；
 * - 取整后的 lines 会钳制在 [-60, 60]。
 */
export function accumulateWheelLines(prevRemainder: number, input: WheelDeltaInput): WheelAccResult {
  const raw = wheelEventToRawLines(input);
  if (raw === 0) {
    return { lines: 0, remainder: Number.isFinite(prevRemainder) ? prevRemainder : 0 };
  }
  const base = Number.isFinite(prevRemainder) && Math.sign(prevRemainder) === Math.sign(raw)
    ? prevRemainder
    : 0;
  const total = base + raw;
  const whole = Math.trunc(total);
  if (whole === 0) {
    return { lines: 0, remainder: total };
  }
  return {
    lines: clampScrollLines(whole),
    remainder: total - whole,
  };
}
