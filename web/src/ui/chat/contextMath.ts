/** The numbers behind the context meter and the context panel. Pure: no DOM, no store. */
import type { ContextOptions, ContextReport } from '../../contracts';

export type PartId = 'system' | 'tools' | 'notes' | 'pinned' | 'messages' | 'toolResults' | 'free';

export interface ContextPart {
  id: PartId;
  label: string;
  tokens: number;
  /** share of the bar, 0 to 1; the shares of all parts add up to 1 */
  share: number;
  /** whole percent of the bar; the percents of all parts add up to 100 */
  percent: number;
}

export interface ContextBar {
  parts: ContextPart[];
  /** what is in use: the sum of every part except Free */
  used: number;
  budget: number;
  /** what the bar stands for: the budget, or what is in use when that is more */
  total: number;
  /** tokens past the budget, 0 when it fits */
  over: number;
}

const LABELS: Record<PartId, string> = {
  system: 'System',
  tools: 'Tools',
  notes: 'Project notes',
  pinned: 'Pinned files',
  messages: 'Conversation',
  toolResults: 'Tool output',
  free: 'Free',
};

const USED_PARTS: Exclude<PartId, 'free'>[] = ['system', 'tools', 'notes', 'pinned', 'messages', 'toolResults'];

const count = (n: number | undefined): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0);

/**
 * Whole percents that add up to exactly 100 (largest remainder), so the legend never reads 99% or 101%.
 * All zeros when there is nothing to share out.
 */
export function wholePercents(values: number[]): number[] {
  const total = values.reduce((a, b) => a + b, 0);
  if (total <= 0) return values.map(() => 0);
  const exact = values.map((v) => (v / total) * 100);
  const out = exact.map(Math.floor);
  let left = 100 - out.reduce((a, b) => a + b, 0);
  const order = exact.map((v, i) => ({ i, rest: v - Math.floor(v) })).sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i]! += 1;
    left -= 1;
  }
  return out;
}

/**
 * Splits the budget into its parts. The parts, Free included, always add up to `total`, which is the budget
 * unless more than the budget is in use; Free is never negative.
 */
export function contextBar(report: ContextReport | null): ContextBar {
  const tokens = USED_PARTS.map((id) => count(report?.[id]));
  const used = tokens.reduce((a, b) => a + b, 0);
  const budget = count(report?.budget);
  const free = Math.max(0, budget - used);
  const total = used + free;
  const all = [...tokens, free];
  const percents = wholePercents(all);
  const ids: PartId[] = [...USED_PARTS, 'free'];
  const parts = ids.map((id, i) => ({
    id,
    label: LABELS[id],
    tokens: all[i]!,
    share: total > 0 ? all[i]! / total : 0,
    percent: percents[i]!,
  }));
  return { parts, used, budget, total, over: Math.max(0, used - budget) };
}

export type MeterLevel = 'ok' | 'warn' | 'full';

/** Warn from 80% of the budget, full from 95%. */
export function meterLevel(used: number, budget: number): MeterLevel {
  const ratio = budget > 0 ? used / budget : 0;
  return ratio >= 0.95 ? 'full' : ratio >= 0.8 ? 'warn' : 'ok';
}

/** The choices for "Context size". Auto is cap 0. */
export const CONTEXT_SIZES: { cap: number; label: string }[] = [
  { cap: 0, label: 'Auto' },
  { cap: 8000, label: '8K' },
  { cap: 16000, label: '16K' },
  { cap: 32000, label: '32K' },
  { cap: 64000, label: '64K' },
  { cap: 128000, label: '128K' },
  { cap: 256000, label: '256K' },
  { cap: 400000, label: 'Max' },
];

export const COMPACT_MIN = 0.5;
export const COMPACT_MAX = 0.95;
export const COMPACT_STEP = 0.05;

/** Keeps "compact at" between 50% and 95%, on 5% steps. */
export function clampCompactAt(value: number): number {
  const v = Number.isFinite(value) ? value : 0.8;
  const stepped = Math.round(v / COMPACT_STEP) * COMPACT_STEP;
  return Math.round(Math.min(COMPACT_MAX, Math.max(COMPACT_MIN, stepped)) * 100) / 100;
}

/** Applies a change to the context options without letting a bad value through. */
export function patchContext(current: ContextOptions, patch: Partial<ContextOptions>): ContextOptions {
  const next = { ...current, ...patch };
  return {
    cap: count(next.cap),
    autoCompact: Boolean(next.autoCompact),
    compactAt: clampCompactAt(next.compactAt),
  };
}

export const STEPS_MIN = 10;
export const STEPS_MAX = 100;

export function clampSteps(value: number): number {
  const v = Number.isFinite(value) ? Math.round(value / 5) * 5 : 40;
  return Math.min(STEPS_MAX, Math.max(STEPS_MIN, v));
}
