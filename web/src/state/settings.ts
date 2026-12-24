/** Settings: read once at startup, saved on every change, and the theme that follows them. */
import type { Settings } from '../contracts';
import { DEFAULT_CONTEXT, DEFAULT_SETTINGS } from '../contracts';
import { kvGet, kvSet } from '../workspace';
import * as s from './store';

const SETTINGS_KEY = 'settings';

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;

const numberIn = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

/** Saved settings are data from an older version or an edited store: take only what has the right shape. */
export function readSettings(saved: unknown): Settings {
  const d = DEFAULT_SETTINGS;
  if (typeof saved !== 'object' || saved === null) return { ...d, context: { ...DEFAULT_CONTEXT } };
  const v = saved as Record<string, unknown>;
  const ctx = (typeof v.context === 'object' && v.context !== null ? v.context : {}) as Record<string, unknown>;
  return {
    theme: oneOf(v.theme, ['dark', 'light', 'system'] as const, d.theme),
    mode: oneOf(v.mode, ['ask', 'auto', 'plan'] as const, d.mode),
    pinned: typeof v.pinned === 'string' && v.pinned !== '' ? v.pinned : null,
    disabledProviders: Array.isArray(v.disabledProviders) ? v.disabledProviders.filter((x): x is string => typeof x === 'string') : [],
    // checked again, field by field, by the provider layer before any of it is used
    customProviders: Array.isArray(v.customProviders) ? (v.customProviders.filter((x) => typeof x === 'object' && x !== null) as Settings['customProviders']) : [],
    showReasoning: typeof v.showReasoning === 'boolean' ? v.showReasoning : d.showReasoning,
    editorFontSize: Math.round(numberIn(v.editorFontSize, 10, 24, d.editorFontSize)),
    wordWrap: typeof v.wordWrap === 'boolean' ? v.wordWrap : d.wordWrap,
    maxSteps: Math.round(numberIn(v.maxSteps, 5, 200, d.maxSteps)),
    context: {
      cap: Math.round(numberIn(ctx.cap, 0, 1_000_000, DEFAULT_CONTEXT.cap)),
      autoCompact: typeof ctx.autoCompact === 'boolean' ? ctx.autoCompact : DEFAULT_CONTEXT.autoCompact,
      compactAt: numberIn(ctx.compactAt, 0.5, 0.95, DEFAULT_CONTEXT.compactAt),
    },
  };
}

export async function loadSettings(): Promise<void> {
  let saved: unknown;
  try {
    saved = await kvGet<unknown>(SETTINGS_KEY);
  } catch {
    saved = undefined;
  }
  s.settings.value = readSettings(saved);
  applyTheme();
}

export function saveSettings(): void {
  // losing a settings write is not worth a message: the next change writes again
  void kvSet(SETTINGS_KEY, s.settings.value).catch(() => undefined);
}

const systemLight = (): MediaQueryList => matchMedia('(prefers-color-scheme: light)');

export function applyTheme(): void {
  const wanted = s.settings.value.theme;
  const theme = wanted === 'system' ? (systemLight().matches ? 'light' : 'dark') : wanted;
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#faf7f0' : '#1a1816');
}

/** Follows the system when the setting says so. */
export function watchSystemTheme(): void {
  systemLight().addEventListener('change', () => {
    if (s.settings.value.theme === 'system') applyTheme();
  });
}
