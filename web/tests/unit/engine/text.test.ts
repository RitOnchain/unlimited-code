import { describe, expect, test } from 'vitest';
import * as text from '../../../src/engine/text';
import type { Eol } from '../../../src/engine/text';
import { lcg, loadVectors, pick } from './helpers';

function run(fn: string, input: Record<string, unknown>): unknown {
  const i = input as { text: string; eol: Eol; needle: string; replacement: string; index: number; max: number };
  if (fn === 'detectEol') return text.detectEol(i.text);
  if (fn === 'toLf') return text.toLf(i.text);
  if (fn === 'withEol') return text.withEol(i.text, i.eol);
  if (fn === 'splitLines') return text.splitLines(i.text);
  if (fn === 'rtrim') return text.rtrim(i.text);
  if (fn === 'ltrim') return text.ltrim(i.text);
  if (fn === 'trimWs') return text.trimWs(i.text);
  if (fn === 'leadingWs') return text.leadingWs(i.text);
  if (fn === 'countOccurrences') return text.countOccurrences(i.text, i.needle);
  if (fn === 'replaceEvery') return text.replaceEvery(i.text, i.needle, i.replacement);
  if (fn === 'lineAt') return text.lineAt(i.text, i.index);
  if (fn === 'takeChars') return text.takeChars(i.text, i.max);
  throw new Error(`unknown fn ${fn}`);
}

describe('text vectors', () => {
  for (const c of loadVectors('text').cases) {
    test(c.name, () => {
      expect(run(c.fn, c.in)).toEqual(c.out);
    });
  }
});

describe('text properties', () => {
  const PIECES = ['a', 'bc', ' ', '\t', '値', '🚀', 'e\u0301', '', 'x  ', '  y'];
  const randomLines = (rnd: () => number): string[] => {
    const lines: string[] = [];
    const n = 1 + pick(rnd, 8);
    for (let l = 0; l < n; l++) {
      let line = '';
      const k = pick(rnd, 5);
      for (let i = 0; i < k; i++) line += PIECES[pick(rnd, PIECES.length)]!;
      lines.push(line);
    }
    return lines;
  };

  test('lines split and joined again give the same text', () => {
    const rnd = lcg(1);
    for (let round = 0; round < 500; round++) {
      const lines = randomLines(rnd);
      const lf = lines.join('\n');
      expect(text.splitLines(lf)).toEqual(lines);
      expect(text.splitLines(lf).join('\n')).toBe(lf);
    }
  });

  test('a text with one kind of line end survives toLf and withEol unchanged', () => {
    const rnd = lcg(2);
    for (let round = 0; round < 500; round++) {
      const lines = randomLines(rnd);
      for (const eol of ['\n', '\r\n'] as const) {
        const original = lines.join(eol);
        const found = text.detectEol(original);
        if (lines.length > 1) expect(found).toBe(eol);
        expect(text.toLf(original)).toBe(lines.join('\n'));
        expect(text.withEol(text.toLf(original), found)).toBe(original);
      }
    }
  });

  test('trimming: the leading blanks plus the rest is the line, and trimWs is both trims', () => {
    const rnd = lcg(3);
    for (let round = 0; round < 500; round++) {
      const line = randomLines(rnd)[0]!;
      expect(text.leadingWs(line) + text.ltrim(line)).toBe(line);
      expect(text.trimWs(line)).toBe(text.rtrim(text.ltrim(line)));
      expect(text.trimWs(line)).toBe(line.replace(/^[ \t]+|[ \t]+$/g, ''));
      expect(text.trimWs(text.trimWs(line))).toBe(text.trimWs(line));
    }
  });

  test('counting, replacing and line numbers agree with the plain way of doing it', () => {
    const rnd = lcg(4);
    for (let round = 0; round < 500; round++) {
      const hay = randomLines(rnd).join('\n');
      const needle = PIECES[pick(rnd, 7)]!;
      expect(text.countOccurrences(hay, needle)).toBe(hay.split(needle).length - 1);
      expect(text.replaceEvery(hay, needle, '<$&>')).toBe(hay.split(needle).join('<$&>'));
      const index = pick(rnd, hay.length + 1);
      expect(text.lineAt(hay, index)).toBe(hay.slice(0, index).split('\n').length);
    }
  });

  test('takeChars gives whole characters, at most `max` of them, from the start of the text', () => {
    const rnd = lcg(5);
    for (let round = 0; round < 500; round++) {
      const whole = randomLines(rnd).join('');
      const max = pick(rnd, 12);
      const got = text.takeChars(whole, max);
      const chars = Array.from(whole);
      expect(got).toBe(chars.slice(0, max).join(''));
      expect(whole.startsWith(got)).toBe(true);
    }
  });
});
