import { describe, expect, test } from 'vitest';
import { applyEdit } from '../../../src/engine/edit';
import { lcg, loadVectors, pick } from './helpers';

interface EditIn {
  text: string;
  old: string;
  new: string;
  replaceAll?: boolean;
}

describe('edit vectors', () => {
  for (const c of loadVectors('edit').cases) {
    test(c.name, () => {
      const i = c.in as unknown as EditIn;
      expect(applyEdit(i.text, i.old, i.new, i.replaceAll)).toEqual(c.out);
    });
  }
});

describe('edit properties', () => {
  const WORDS = ['let', 'x', '=', '1;', 'return', 'if', '(a)', '{', '}', 'foo()', '值', '🚀', 'é', '\t', '  '];

  const randomText = (rnd: () => number): string => {
    const lines: string[] = [];
    const count = 1 + pick(rnd, 12);
    for (let l = 0; l < count; l++) {
      const words: string[] = [];
      const n = pick(rnd, 6);
      for (let w = 0; w < n; w++) words.push(WORDS[pick(rnd, WORDS.length)]!);
      lines.push(words.join(' '));
    }
    return lines.join('\n') + (rnd() < 0.5 ? '\n' : '');
  };

  const countOf = (hay: string, needle: string): number => {
    let n = 0;
    let at = hay.indexOf(needle);
    while (at !== -1) {
      n++;
      at = hay.indexOf(needle, at + needle.length);
    }
    return n;
  };

  test('an exact, unique old string gives the same text as a manual replace', () => {
    const rnd = lcg(20261224);
    let checked = 0;
    for (let round = 0; round < 600; round++) {
      const text = randomText(rnd);
      const from = pick(rnd, text.length);
      const old = text.slice(from, from + 1 + pick(rnd, 12));
      const next = `<${round}>`;
      if (old === '' || countOf(text, old) !== 1) continue;
      const at = text.indexOf(old);
      const result = applyEdit(text, old, next);
      expect(result).toEqual({
        ok: true,
        text: text.slice(0, at) + next + text.slice(at + old.length),
        count: 1,
        mode: 'exact',
        firstLine: text.slice(0, at).split('\n').length,
      });
      checked++;
    }
    expect(checked).toBeGreaterThan(100);
  });

  test('replace_all replaces every place a manual split and join would', () => {
    const rnd = lcg(7);
    for (let round = 0; round < 300; round++) {
      const text = randomText(rnd);
      const old = WORDS[pick(rnd, 10)]!;
      const count = countOf(text, old);
      const result = applyEdit(text, old, '<new>', true);
      if (count === 0) {
        expect(result.ok).toBe(false);
      } else {
        expect(result).toMatchObject({ ok: true, text: text.split(old).join('<new>'), count, mode: 'exact' });
      }
    }
  });

  test('a CRLF file keeps CRLF on every line after any edit that works', () => {
    const rnd = lcg(99);
    for (let round = 0; round < 200; round++) {
      const lf = randomText(rnd);
      const old = WORDS[pick(rnd, 10)]!;
      const crlf = lf.split('\n').join('\r\n');
      const a = applyEdit(lf, old, 'new\nline', true);
      const b = applyEdit(crlf, old, 'new\nline', true);
      expect(b.ok).toBe(a.ok);
      if (a.ok && b.ok && lf.includes('\n')) expect(b.text).toBe(a.text.split('\n').join('\r\n'));
    }
  });

  test('an error never changes anything and always says what to do', () => {
    for (const [text, old, next] of [['abc', '', 'x'], ['abc', 'b', 'b'], ['a a', 'a', 'b'], ['abc', 'zzz', 'y']] as const) {
      const result = applyEdit(text, old, next);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message.length).toBeGreaterThan(20);
    }
  });
});
