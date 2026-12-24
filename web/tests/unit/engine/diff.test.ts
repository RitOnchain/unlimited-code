import { describe, expect, test } from 'vitest';
import { applyHunks, diffLines, diffLinesOf, diffStat, unifiedDiff } from '../../../src/engine/diff';
import type { Hunk } from '../../../src/engine/diff';
import { lcg, loadVectors, pick } from './helpers';

interface SeriesIn {
  count: number;
  from: number;
  step: number;
  changes: number;
}

/** a: "line 0" .. "line count-1"; b: the same, but "LINE i" at i = from + k*step for k below `changes`. */
function seriesTexts(i: SeriesIn): [string, string] {
  const changed = new Set<number>();
  for (let k = 0; k < i.changes; k++) changed.add(i.from + k * i.step);
  const a: string[] = [];
  const b: string[] = [];
  for (let n = 0; n < i.count; n++) {
    a.push(`line ${n}`);
    b.push(changed.has(n) ? `LINE ${n}` : `line ${n}`);
  }
  return [`${a.join('\n')}\n`, `${b.join('\n')}\n`];
}

const shape = (hunks: Hunk[]): unknown => hunks.map((h) => ({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines }));

function run(fn: string, input: Record<string, unknown>): unknown {
  const i = input as { a: string; b: string; path: string; context?: number };
  if (fn === 'diffLines') return diffLines(i.a, i.b, i.context);
  if (fn === 'diffStat') return diffStat(i.a, i.b);
  if (fn === 'unifiedDiff') return unifiedDiff(i.path, i.a, i.b, i.context);
  const [a, b] = seriesTexts(input as unknown as SeriesIn);
  if (fn === 'diffStatSeries') return diffStat(a, b);
  if (fn === 'hunkShapeSeries') return shape(diffLines(a, b));
  throw new Error(`unknown fn ${fn}`);
}

describe('diff vectors', () => {
  for (const c of loadVectors('diff').cases) {
    test(`${c.fn}: ${c.name}`, () => {
      expect(run(c.fn, c.in)).toEqual(c.out);
    });
  }
});

/** The lines of a text as the spec counts them: a final newline is not a line. */
function linesOf(text: string): string[] {
  const lines = text.split('\r\n').join('\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Applies hunks by their headers and marks, checking every context and removed line against the old text. */
function patch(old: string[], hunks: Hunk[]): string[] {
  const out: string[] = [];
  let at = 0;
  for (const h of hunks) {
    const start = h.oldLines === 0 ? h.oldStart : h.oldStart - 1;
    expect(start).toBeGreaterThanOrEqual(at);
    while (at < start) out.push(old[at++]!);
    expect(out.length).toBe(h.newLines === 0 ? h.newStart : h.newStart - 1);
    let oldSeen = 0;
    let newSeen = 0;
    for (const line of h.lines) {
      const mark = line[0];
      const body = line.slice(1);
      if (mark === ' ') {
        expect(old[at]).toBe(body);
        out.push(body);
        at++;
        oldSeen++;
        newSeen++;
      } else if (mark === '-') {
        expect(old[at]).toBe(body);
        at++;
        oldSeen++;
      } else {
        expect(mark).toBe('+');
        out.push(body);
        newSeen++;
      }
    }
    expect(oldSeen).toBe(h.oldLines);
    expect(newSeen).toBe(h.newLines);
  }
  while (at < old.length) out.push(old[at++]!);
  return out;
}

/** Length of the longest common subsequence, the slow and obvious way. */
function lcs(a: string[], b: string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j]!;
      row[j] = a[i - 1] === b[j - 1] ? diag + 1 : Math.max(up, row[j - 1]!);
      diag = up;
    }
  }
  return row[b.length]!;
}

const ALPHABET = ['a', 'b', 'c', 'd', '', '  x', '値', '🚀', 'return 1;', '}'];

function randomLines(rnd: () => number, max: number): string[] {
  const n = pick(rnd, max + 1);
  const lines: string[] = [];
  for (let i = 0; i < n; i++) lines.push(ALPHABET[pick(rnd, ALPHABET.length)]!);
  return lines;
}

/** A copy of `lines` with a few lines dropped, changed or added. */
function mutate(rnd: () => number, lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const roll = rnd();
    if (roll < 0.08) continue;
    if (roll < 0.16) out.push(`${line}!`);
    else out.push(line);
    if (rnd() < 0.08) out.push(ALPHABET[pick(rnd, ALPHABET.length)]!);
  }
  return out;
}

const text = (lines: string[]): string => (lines.length === 0 ? '' : `${lines.join('\n')}\n`);

describe('diff properties', () => {
  test('applying the hunks of diffLines(a, b) to a gives b, for any context', () => {
    const rnd = lcg(20261224);
    for (let round = 0; round < 500; round++) {
      const a = randomLines(rnd, 40);
      const b = rnd() < 0.5 ? mutate(rnd, a) : randomLines(rnd, 40);
      const context = pick(rnd, 5);
      const hunks = diffLines(text(a), text(b), context);
      expect(patch(a, hunks)).toEqual(b);
      expect(applyHunks(text(a), hunks)).toEqual(b);
      for (const h of hunks) {
        for (const line of h.lines) expect([' ', '+', '-']).toContain(line[0]);
      }
    }
  });

  test('the diff is as small as it can be, and deletions come first inside a change', () => {
    const rnd = lcg(11);
    for (let round = 0; round < 400; round++) {
      const a = randomLines(rnd, 25);
      const b = rnd() < 0.6 ? mutate(rnd, a) : randomLines(rnd, 25);
      const stat = diffStat(text(a), text(b));
      expect(stat.added + stat.removed).toBe(a.length + b.length - 2 * lcs(a, b));
      for (const h of diffLines(text(a), text(b), 0)) {
        const marks = h.lines.map((l) => l[0]).join('');
        expect(marks).toMatch(/^-*\+*$/);
      }
    }
  });

  test('diffStat counts the + and - lines of the hunks, and headers count their lines', () => {
    const rnd = lcg(3);
    for (let round = 0; round < 300; round++) {
      const a = randomLines(rnd, 30);
      const b = mutate(rnd, a);
      const hunks = diffLines(text(a), text(b));
      let added = 0;
      let removed = 0;
      for (const h of hunks) {
        added += h.lines.filter((l) => l[0] === '+').length;
        removed += h.lines.filter((l) => l[0] === '-').length;
        expect(h.oldLines).toBe(h.lines.filter((l) => l[0] !== '+').length);
        expect(h.newLines).toBe(h.lines.filter((l) => l[0] !== '-').length);
      }
      expect(diffStat(text(a), text(b))).toEqual({ added, removed });
    }
  });

  test('unifiedDiff is "" exactly when the two texts are equal', () => {
    const rnd = lcg(77);
    let equal = 0;
    for (let round = 0; round < 600; round++) {
      const a = text(randomLines(rnd, 6));
      const b = rnd() < 0.3 ? a : text(randomLines(rnd, 6));
      const out = unifiedDiff('some/file.txt', a, b);
      expect(out === '').toBe(a === b);
      if (a === b) equal++;
      else {
        expect(out.startsWith('--- a/some/file.txt\n+++ b/some/file.txt\n@@ -')).toBe(true);
        expect(out.endsWith('\n')).toBe(true);
      }
    }
    expect(equal).toBeGreaterThan(100);
  });

  test('line endings and a final newline are not differences', () => {
    const rnd = lcg(5);
    for (let round = 0; round < 200; round++) {
      const lines = randomLines(rnd, 12);
      const lf = lines.join('\n');
      for (const other of [`${lf}\n`, lines.join('\r\n'), `${lines.join('\r\n')}\r\n`]) {
        if (linesOf(lf).length !== linesOf(other).length) continue; // a last empty line is a line of its own
        expect(diffLines(lf, other)).toEqual([]);
        expect(unifiedDiff('f', lf, other)).toBe('');
      }
      expect(diffLinesOf(lf)).toEqual(linesOf(lf));
    }
  });

  test('hunks are in order, apart, and carry at most `context` lines of context at each end', () => {
    const rnd = lcg(123);
    for (let round = 0; round < 300; round++) {
      const a = randomLines(rnd, 60);
      const b = mutate(rnd, a);
      const context = pick(rnd, 4);
      const hunks = diffLines(text(a), text(b), context);
      let prevEnd = -1;
      for (const h of hunks) {
        const start = h.oldLines === 0 ? h.oldStart : h.oldStart - 1;
        expect(start).toBeGreaterThan(prevEnd - 1);
        if (prevEnd !== -1) expect(start).toBeGreaterThan(prevEnd); // otherwise they would have been merged
        prevEnd = start + h.oldLines;
        const marks = h.lines.map((l) => l[0]).join('');
        expect(/^ */.exec(marks)![0].length).toBeLessThanOrEqual(context);
        expect(/ *$/.exec(marks)![0].length).toBeLessThanOrEqual(context);
        expect(marks).toMatch(/[+-]/);
        // inside a hunk, a run of unchanged lines is short enough that the two changes belong together
        for (const run of marks.replace(/^ +| +$/g, '').split(/[+-]+/)) expect(run.length).toBeLessThanOrEqual(2 * context);
      }
    }
  });
});
