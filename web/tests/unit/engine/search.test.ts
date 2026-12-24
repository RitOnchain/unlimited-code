import { describe, expect, test } from 'vitest';
import type { SearchMatch } from '../../../src/contracts';
import { grepText, isValidRegex } from '../../../src/engine/search';
import type { GrepOptions } from '../../../src/engine/search';
import { lcg, loadVectors, pick } from './helpers';

interface GrepIn {
  text: string;
  query: string;
  options?: GrepOptions;
  max?: number;
}

function run(fn: string, input: Record<string, unknown>): unknown {
  if (fn === 'grepText' || fn === 'grepTextRegex') {
    const i = input as unknown as GrepIn;
    return grepText(i.text, i.query, i.options, i.max);
  }
  if (fn === 'grepTextRepeat') {
    const i = input as { unit: string; times: number; query: string; max?: number };
    const hits = grepText(i.unit.repeat(i.times), i.query, {}, i.max);
    return { count: hits.length, lastLine: hits.length === 0 ? 0 : hits[hits.length - 1]!.line };
  }
  if (fn === 'isValidRegex') return isValidRegex(input.query as string);
  throw new Error(`unknown fn ${fn}`);
}

describe('search vectors', () => {
  for (const c of loadVectors('search').cases) {
    test(`${c.fn}: ${c.name}`, () => {
      expect(run(c.fn, c.in)).toEqual(c.out);
    });
  }
});

describe('search properties', () => {
  const WORDS = ['alpha', 'Beta', 'GAMMA', 'delta', '値', '🚀', 'x.y', '(z)', ''];
  const randomText = (rnd: () => number): string => {
    const lines: string[] = [];
    const n = 1 + pick(rnd, 30);
    for (let l = 0; l < n; l++) {
      const words: string[] = [];
      const k = pick(rnd, 5);
      for (let i = 0; i < k; i++) words.push(WORDS[pick(rnd, WORDS.length)]!);
      lines.push((rnd() < 0.3 ? '  ' : '') + words.join(' '));
    }
    return lines.join(rnd() < 0.5 ? '\n' : '\r\n');
  };

  test('the hits are exactly the lines that hold the query, in order, with 1-based line numbers', () => {
    const rnd = lcg(12);
    for (let round = 0; round < 500; round++) {
      const text = randomText(rnd);
      const query = WORDS[pick(rnd, WORDS.length - 1)]!;
      const caseSensitive = rnd() < 0.5;
      const want: { line: number; text: string }[] = [];
      text.split('\n').forEach((raw, index) => {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        const found = caseSensitive ? line.includes(query) : line.toLowerCase().includes(query.toLowerCase());
        if (found) want.push({ line: index + 1, text: line.trim() });
      });
      expect(grepText(text, query, { caseSensitive }, 1000)).toEqual(want);
      expect(grepText(text, query, { caseSensitive }, 3)).toEqual(want.slice(0, 3));
    }
  });

  test('a hit has the shape of a SearchMatch without its path', () => {
    const hit = grepText('one\ntwo', 'two')[0]!;
    const match: SearchMatch = { path: 'a.txt', ...hit };
    expect(match).toEqual({ path: 'a.txt', line: 2, text: 'two' });
  });

  test('a plain query behaves like the same query escaped and used as a pattern', () => {
    const rnd = lcg(13);
    for (let round = 0; round < 200; round++) {
      const text = randomText(rnd);
      const query = WORDS[pick(rnd, WORDS.length - 1)]!;
      const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(isValidRegex(escaped)).toBe(true);
      expect(grepText(text, escaped, { regex: true, caseSensitive: true }, 1000)).toEqual(grepText(text, query, { caseSensitive: true }, 1000));
    }
  });

  test('a pattern that is not valid never throws', () => {
    for (const query of ['(', '[', '*', '\\', '(?<', 'a{2,1}']) {
      expect(isValidRegex(query)).toBe(false);
      expect(grepText('some (text) [here] *', query, { regex: true })).toEqual([]);
    }
  });
});
