import { describe, expect, it } from 'vitest';
import type { ContextReport } from '../../contracts';
import { CONTEXT_SIZES, clampCompactAt, clampSteps, contextBar, meterLevel, patchContext, wholePercents } from './contextMath';

const report = (over: Partial<ContextReport> = {}): ContextReport => ({
  budget: 60000,
  window: 256000,
  system: 620,
  tools: 1480,
  notes: 310,
  pinned: 890,
  messages: 5240,
  toolResults: 12800,
  used: 21340,
  compactions: 1,
  pinnedFiles: [{ path: 'src/api.js', tokens: 890 }],
  ...over,
});

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

/** A small repeatable random source, so a failure can be run again. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe('contextBar', () => {
  it('splits the demo report into the seven parts, in a fixed order', () => {
    const bar = contextBar(report());
    expect(bar.parts.map((p) => p.label)).toEqual(['System', 'Tools', 'Project notes', 'Pinned files', 'Conversation', 'Tool output', 'Free']);
    expect(bar.parts.map((p) => p.tokens)).toEqual([620, 1480, 310, 890, 5240, 12800, 38660]);
    expect(bar.used).toBe(21340);
    expect(bar.total).toBe(60000);
    expect(bar.over).toBe(0);
  });

  it('makes the parts add up to the budget when the conversation fits', () => {
    const bar = contextBar(report());
    expect(sum(bar.parts.map((p) => p.tokens))).toBe(bar.budget);
    expect(sum(bar.parts.map((p) => p.share))).toBeCloseTo(1, 10);
    expect(sum(bar.parts.map((p) => p.percent))).toBe(100);
  });

  it('never shows a negative Free part when more than the budget is in use', () => {
    const bar = contextBar(report({ messages: 70000 }));
    const free = bar.parts.at(-1)!;
    expect(free.tokens).toBe(0);
    expect(free.share).toBe(0);
    expect(bar.over).toBe(bar.used - 60000);
    expect(bar.total).toBe(bar.used);
    expect(sum(bar.parts.map((p) => p.share))).toBeCloseTo(1, 10);
    expect(sum(bar.parts.map((p) => p.percent))).toBe(100);
  });

  it('adds the parts up itself and does not trust a wrong "used" field', () => {
    expect(contextBar(report({ used: 5 })).used).toBe(21340);
  });

  it('gives an empty bar before the first message', () => {
    const bar = contextBar(null);
    expect(bar.total).toBe(0);
    expect(bar.parts.every((p) => p.tokens === 0 && p.share === 0 && p.percent === 0)).toBe(true);
  });

  it('is all Free when nothing is used yet', () => {
    const bar = contextBar(report({ system: 0, tools: 0, notes: 0, pinned: 0, messages: 0, toolResults: 0 }));
    expect(bar.parts.at(-1)).toMatchObject({ tokens: 60000, share: 1, percent: 100 });
  });

  it('treats negative and broken numbers as zero', () => {
    const bar = contextBar(report({ system: -50, tools: Number.NaN, notes: Number.POSITIVE_INFINITY, budget: -1 }));
    expect(bar.parts.slice(0, 3).map((p) => p.tokens)).toEqual([0, 0, 0]);
    expect(bar.budget).toBe(0);
    expect(bar.parts.at(-1)!.tokens).toBe(0);
    expect(bar.parts.every((p) => p.tokens >= 0 && p.share >= 0)).toBe(true);
  });

  it('holds for any report: parts sum to the total, Free is never negative, shares sum to 1', () => {
    const rnd = lcg(20261224);
    for (let i = 0; i < 2000; i++) {
      const pick = (max: number): number => Math.floor(rnd() * max) - (rnd() < 0.05 ? max : 0);
      const r = report({
        budget: pick(400000),
        system: pick(3000),
        tools: pick(6000),
        notes: pick(4000),
        pinned: pick(50000),
        messages: pick(200000),
        toolResults: pick(200000),
      });
      const bar = contextBar(r);
      const tokens = bar.parts.map((p) => p.tokens);
      expect(tokens.every((t) => Number.isInteger(t) && t >= 0)).toBe(true);
      expect(sum(tokens)).toBe(bar.total);
      expect(bar.total).toBe(Math.max(bar.budget, bar.used));
      if (bar.used <= bar.budget) expect(sum(tokens)).toBe(bar.budget);
      expect(bar.parts.at(-1)!.tokens).toBe(Math.max(0, bar.budget - bar.used));
      if (bar.total > 0) {
        expect(sum(bar.parts.map((p) => p.share))).toBeCloseTo(1, 9);
        expect(sum(bar.parts.map((p) => p.percent))).toBe(100);
      }
    }
  });
});

describe('wholePercents', () => {
  it('always adds up to 100', () => {
    expect(wholePercents([1, 1, 1])).toEqual([34, 33, 33]);
    expect(sum(wholePercents([1, 1, 1, 1, 1, 1, 1]))).toBe(100);
    expect(wholePercents([50, 50])).toEqual([50, 50]);
    expect(wholePercents([999, 1])).toEqual([100, 0]);
  });

  it('is all zeros when there is nothing to split', () => {
    expect(wholePercents([0, 0])).toEqual([0, 0]);
    expect(wholePercents([])).toEqual([]);
  });
});

describe('meterLevel', () => {
  it('warns at 80% and turns full at 95%', () => {
    expect(meterLevel(21340, 60000)).toBe('ok');
    expect(meterLevel(47999, 60000)).toBe('ok');
    expect(meterLevel(48000, 60000)).toBe('warn');
    expect(meterLevel(56999, 60000)).toBe('warn');
    expect(meterLevel(57000, 60000)).toBe('full');
    expect(meterLevel(90000, 60000)).toBe('full');
  });

  it('is calm when the budget is not known yet', () => {
    expect(meterLevel(500, 0)).toBe('ok');
  });
});

describe('context options', () => {
  it('offers Auto as cap 0 and Max as 400000', () => {
    expect(CONTEXT_SIZES.map((s) => s.label)).toEqual(['Auto', '8K', '16K', '32K', '64K', '128K', '256K', 'Max']);
    expect(CONTEXT_SIZES[0]!.cap).toBe(0);
    expect(CONTEXT_SIZES.at(-1)!.cap).toBe(400000);
  });

  it('keeps "compact at" between 50% and 95% on 5% steps', () => {
    expect(clampCompactAt(0.8)).toBe(0.8);
    expect(clampCompactAt(0.1)).toBe(0.5);
    expect(clampCompactAt(1)).toBe(0.95);
    expect(clampCompactAt(0.77)).toBe(0.75);
    expect(clampCompactAt(0.6000000001)).toBe(0.6);
    expect(clampCompactAt(Number.NaN)).toBe(0.8);
  });

  it('patches one field and leaves the others alone', () => {
    const base = { cap: 0, autoCompact: true, compactAt: 0.8 };
    expect(patchContext(base, { cap: 32000 })).toEqual({ cap: 32000, autoCompact: true, compactAt: 0.8 });
    expect(patchContext(base, { autoCompact: false })).toEqual({ cap: 0, autoCompact: false, compactAt: 0.8 });
    expect(patchContext(base, { compactAt: 2, cap: -4 })).toEqual({ cap: 0, autoCompact: true, compactAt: 0.95 });
  });

  it('keeps steps per turn between 10 and 100', () => {
    expect(clampSteps(40)).toBe(40);
    expect(clampSteps(3)).toBe(10);
    expect(clampSteps(250)).toBe(100);
    expect(clampSteps(42)).toBe(40);
    expect(clampSteps(Number.NaN)).toBe(40);
  });
});
