import { describe, expect, test } from 'vitest';
import type { ChatMessage, Limits } from '../../../src/contracts';
import { estimateTokens, inputBudget, messageTokens, planContext, truncateMiddle } from '../../../src/engine/context';
import { lcg, loadVectors, pick } from './helpers';

function run(fn: string, input: Record<string, unknown>): unknown {
  if (fn === 'estimateTokens') return estimateTokens(input.text as string);
  if (fn === 'estimateTokensRepeat') return estimateTokens((input.unit as string).repeat(input.times as number));
  if (fn === 'messageTokens') return messageTokens(input.message as ChatMessage);
  if (fn === 'inputBudget') return inputBudget(input as unknown as { context: number; maxOutput: number; limits: Limits });
  if (fn === 'truncateMiddle') return truncateMiddle(input.text as string, input.maxTokens as number);
  if (fn === 'planContext') {
    return planContext(input.sizes as number[], input.budget as number, input.keepRecent as number | undefined, input.toolResult as boolean[] | undefined, input.stubSize as number | undefined);
  }
  throw new Error(`unknown fn ${fn}`);
}

describe('context vectors', () => {
  for (const c of loadVectors('context').cases) {
    test(`${c.fn}: ${c.name}`, () => {
      expect(run(c.fn, c.in)).toEqual(c.out);
    });
  }
});

const PIECES = ['a', 'bc', ' ', '\n', 'the quick brown fox', '値', '日本語のテキスト', '🚀', 'é', '\t', 'x'.repeat(90), '{"k": [1, 2]}'];

function randomText(rnd: () => number, pieces: number): string {
  let out = '';
  for (let i = 0; i < pieces; i++) out += PIECES[pick(rnd, PIECES.length)]!;
  return out;
}

describe('context properties', () => {
  test('estimateTokens: joining two texts never costs more than the two apart, and never less than a quarter of the characters', () => {
    const rnd = lcg(1);
    for (let round = 0; round < 500; round++) {
      const a = randomText(rnd, pick(rnd, 20));
      const b = randomText(rnd, pick(rnd, 20));
      const whole = estimateTokens(a + b);
      expect(whole).toBeLessThanOrEqual(estimateTokens(a) + estimateTokens(b));
      expect(whole).toBeGreaterThanOrEqual(Math.max(estimateTokens(a), estimateTokens(b)));
      expect(whole).toBeGreaterThanOrEqual(Math.ceil(Array.from(a + b).length / 4));
      expect(whole).toBeLessThanOrEqual(Array.from(a + b).length);
    }
  });

  test('truncateMiddle: the result fits the budget, starts and ends like the text, and is unchanged only when the text fits', () => {
    const rnd = lcg(2);
    let cut = 0;
    for (let round = 0; round < 500; round++) {
      const text = randomText(rnd, 5 + pick(rnd, 400));
      const maxTokens = 200 + pick(rnd, 1500);
      const out = truncateMiddle(text, maxTokens);
      if (estimateTokens(text) <= maxTokens) {
        expect(out).toBe(text);
        continue;
      }
      cut++;
      expect(estimateTokens(out)).toBeLessThanOrEqual(maxTokens);
      const mark = /\n?\[\.\.\. (\d+) (lines|characters) omitted \.\.\.\]\n?/.exec(out);
      expect(mark, out.slice(0, 80)).not.toBeNull();
      const head = out.slice(0, mark!.index);
      const tail = out.slice(mark!.index + mark![0].length);
      expect(text.startsWith(head)).toBe(true);
      expect(text.endsWith(tail)).toBe(true);
      expect(Number(mark![1])).toBeGreaterThan(0);
      // no half of a surrogate pair is left at a cut
      expect(/[\ud800-\udbff]$/.test(head)).toBe(false);
      expect(/^[\udc00-\udfff]/.test(tail)).toBe(false);
    }
    expect(cut).toBeGreaterThan(100);
  });

  test('truncateMiddle: a single long line keeps as much as each share of the budget pays for', () => {
    for (const unit of ['a', '値', '🚀', 'ab値', 'é ', 'x🚀y']) {
      const text = unit.repeat(4000);
      for (const maxTokens of [50, 99, 100, 777]) {
        const out = truncateMiddle(text, maxTokens);
        const at = out.indexOf('\n[... ');
        const head = out.slice(0, at);
        const tail = out.slice(out.indexOf(' ...]\n') + 6);
        const headBudget = Math.floor(maxTokens * 0.6);
        const tailBudget = Math.floor(maxTokens * 0.35);
        expect(estimateTokens(head)).toBeLessThanOrEqual(headBudget);
        expect(estimateTokens(tail)).toBeLessThanOrEqual(tailBudget);
        // one more character would not fit
        const nextHead = Array.from(text.slice(head.length))[0]!;
        expect(estimateTokens(head + nextHead)).toBeGreaterThan(headBudget);
        const before = Array.from(text.slice(0, text.length - tail.length));
        expect(estimateTokens(before[before.length - 1]! + tail)).toBeGreaterThan(tailBudget);
        const gone = Number(/\[\.\.\. (\d+) characters omitted/.exec(out)![1]);
        expect(gone).toBe(Array.from(text).length - Array.from(head).length - Array.from(tail).length);
      }
    }
  });

  test('inputBudget stays between 2,000 and 400,000 and never grows when a limit is added', () => {
    const rnd = lcg(3);
    for (let round = 0; round < 500; round++) {
      const context = rnd() < 0.2 ? 0 : 1000 + pick(rnd, 2_000_000);
      const maxOutput = rnd() < 0.3 ? 0 : 256 + pick(rnd, 64000);
      const tpm = 500 + pick(rnd, 500000);
      const free = inputBudget({ context, maxOutput, limits: {} });
      const limited = inputBudget({ context, maxOutput, limits: { tpm } });
      expect(free).toBeGreaterThanOrEqual(2000);
      expect(free).toBeLessThanOrEqual(400000);
      expect(Number.isInteger(free)).toBe(true);
      expect(limited).toBeLessThanOrEqual(free);
      expect(limited).toBeGreaterThanOrEqual(2000);
      if (context > 0 && free > 2000) expect(free).toBeLessThan(context);
    }
  });

  test('planContext: a plan that asks for a summary leaves a conversation that fits 60% of the budget, when one exists', () => {
    const rnd = lcg(4);
    for (let round = 0; round < 500; round++) {
      const n = pick(rnd, 30);
      const sizes: number[] = [];
      const toolResult: boolean[] = [];
      for (let i = 0; i < n; i++) {
        sizes.push(1 + pick(rnd, rnd() < 0.2 ? 5000 : 300));
        toolResult.push(i > 0 && rnd() < 0.4);
      }
      const budget = 500 + pick(rnd, 8000);
      const keepRecent = 1 + pick(rnd, 8);
      const plan = planContext(sizes, budget, keepRecent, toolResult);
      const total = sizes.reduce((a, b) => a + b, 0);
      if (total <= budget || n <= 1) {
        expect(plan).toEqual({ stubBefore: 0, summarizeBefore: 0 });
        continue;
      }
      expect(plan.stubBefore).toBe(Math.max(1, n - keepRecent));
      const eff = sizes.map((s, i) => (i < plan.stubBefore && toolResult[i] === true ? Math.min(s, 12) : s));
      const after = (k: number): number => sizes[0]! + 300 + eff.slice(k).reduce((a, b) => a + b, 0);
      if (plan.summarizeBefore === 0) {
        expect(eff.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(budget);
        continue;
      }
      expect(plan.summarizeBefore).toBeGreaterThanOrEqual(1);
      expect(plan.summarizeBefore).toBeLessThanOrEqual(n - 1);
      const target = Math.floor(budget * 0.6);
      if (after(plan.summarizeBefore) <= target) {
        // the smallest such index: summarizing one message less would not fit
        if (plan.summarizeBefore > 1) expect(after(plan.summarizeBefore - 1)).toBeGreaterThan(target);
      } else {
        expect(plan.summarizeBefore).toBe(n - 1);
      }
    }
  });
});
