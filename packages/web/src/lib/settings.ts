import { useSyncExternalStore } from "react";

export type FontSize = "small" | "medium" | "large";
export type ThemePref = "washi" | "coolvibe" | "editorial" | "dark";

export interface Prefs {
  fontSize: FontSize;
  theme: ThemePref;
  mobileEnterNewline: boolean;
  compressImages: boolean;
}

export const PREFS_KEY = "ccd.prefs";
export const FONT_PX: Record<FontSize, number> = { small: 14.5, medium: 15.5, large: 17.5 };
export const DEFAULT_PREFS: Prefs = {
  fontSize: "medium",
  theme: "washi",
  mobileEnterNewline: true,
  compressImages: true,
};

export interface ThemeMeta {
  id: ThemePref;
  name: string;
  subtitle: string;
  themeColor: string;
  swatches: [string, string, string];
}

export const THEME_OPTIONS: ThemeMeta[] = [
  { id: "washi", name: "和风暖色", subtitle: "Washi Warm · 默认", themeColor: "#faf6f0", swatches: ["#faf6f0", "#f2ebe2", "#c0553a"] },
  { id: "coolvibe", name: "清透青蓝", subtitle: "CoolVibe Light", themeColor: "#eef7f9", swatches: ["#eef7f9", "#ffffff", "#0891b2"] },
  { id: "editorial", name: "编辑部米砂", subtitle: "Editorial Sand", themeColor: "#f6f1e8", swatches: ["#f6f1e8", "#efe8dc", "#8b5e3c"] },
  { id: "dark", name: "夜间深色", subtitle: "Midnight Dark", themeColor: "#0f141d", swatches: ["#0f141d", "#182130", "#60a5fa"] },
];

export function parsePrefs(raw: string | null): Prefs {
  if (!raw) return { ...DEFAULT_PREFS };
  try {
    const v = JSON.parse(raw) as Partial<Prefs>;
    const theme: ThemePref =
      v.theme === "coolvibe" || v.theme === "editorial" || v.theme === "dark" || v.theme === "washi"
        ? v.theme
        : "washi";
    const fontSize: FontSize = v.fontSize === "small" || v.fontSize === "large" ? v.fontSize : "medium";
    return {
      fontSize,
      theme,
      mobileEnterNewline: typeof v.mobileEnterNewline === "boolean" ? v.mobileEnterNewline : true,
      compressImages: typeof v.compressImages === "boolean" ? v.compressImages : true,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function loadPrefs(storage?: Pick<Storage, "getItem">): Prefs {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    return s ? parsePrefs(s.getItem(PREFS_KEY)) : { ...DEFAULT_PREFS };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

const listeners = new Set<() => void>();
let cachedPrefs: Prefs = loadPrefs();

export function applyPrefs(p: Prefs): void {
  const root = document.documentElement;
  root.dataset.font = p.fontSize;
  root.dataset.theme = p.theme;
  root.style.setProperty("--font-body", `${FONT_PX[p.fontSize]}px`);
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const opt = THEME_OPTIONS.find((t) => t.id === p.theme);
  if (meta && opt) meta.content = opt.themeColor;
}

export function updatePrefs(patch: Partial<Prefs>): Prefs {
  const next: Prefs = { ...cachedPrefs, ...patch };
  cachedPrefs = next;
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  applyPrefs(next);
  for (const fn of listeners) fn();
  return next;
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    () => cachedPrefs,
    () => cachedPrefs,
  );
}
