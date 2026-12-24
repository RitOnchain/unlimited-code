import { describe, expect, it } from 'vitest';
import { buildDiffRows, numberWidth, rowNumber } from './diffRows';
import type { DiffRow } from './diffRows';

const lines = (n: number, prefix = 'line'): string => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n') + '\n';

/** One short string per row, easy to read in an assertion: " 3 text", "+4 text", "-4 text", "~12" for a fold of 12. */
const brief = (rows: DiffRow[]): string[] =>
  rows.map((r) => (r.kind === 'fold' ? `~${r.count}` : `${r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' '}${rowNumber(r)} ${r.text}`));

/** Rebuilds the new text from the rows, opening nothing: only possible when no run is folded. */
const rebuilt = (rows: DiffRow[]): string =>
  rows
    .filter((r) => r.kind === 'ctx' || r.kind === 'add')
    .map((r) => (r as { text: string }).text)
    .join('\n');

describe('buildDiffRows', () => {
  it('numbers a changed line with its old and its new number', () => {
    const before = 'a\nb\nc\n';
    const after = 'a\nB\nc\n';
    const view = buildDiffRows(before, after);
    expect(brief(view.rows)).toEqual([' 1 a', '-2 b', '+2 B', ' 3 c']);
    expect(view).toMatchObject({ added: 1, removed: 1 });
  });

  it('shows every line of a new file as added', () => {
    const view = buildDiffRows('', 'one\ntwo\n');
    expect(brief(view.rows)).toEqual(['+1 one', '+2 two']);
    expect(view).toMatchObject({ added: 2, removed: 0 });
  });

  it('shows every line of a deleted file as removed', () => {
    const view = buildDiffRows('one\ntwo\n', '');
    expect(brief(view.rows)).toEqual(['-1 one', '-2 two']);
    expect(view).toMatchObject({ added: 0, removed: 2 });
  });

  it('gives no rows when nothing changed', () => {
    expect(buildDiffRows('same\n', 'same\n')).toEqual({ rows: [], added: 0, removed: 0 });
    expect(buildDiffRows('', '')).toEqual({ rows: [], added: 0, removed: 0 });
  });

  it('does not count a final newline as a line', () => {
    expect(brief(buildDiffRows('a\n', 'a\nb\n').rows)).toEqual([' 1 a', '+2 b']);
  });

  it('folds the long unchanged runs above, between and below the changes', () => {
    const before = lines(40);
    const after = before.replace('line 10\n', 'line ten\n').replace('line 30\n', 'line thirty\n');
    const view = buildDiffRows(before, after);
    expect(brief(view.rows)).toEqual([
      '~6',
      ' 7 line 7',
      ' 8 line 8',
      ' 9 line 9',
      '-10 line 10',
      '+10 line ten',
      ' 11 line 11',
      ' 12 line 12',
      ' 13 line 13',
      '~13',
      ' 27 line 27',
      ' 28 line 28',
      ' 29 line 29',
      '-30 line 30',
      '+30 line thirty',
      ' 31 line 31',
      ' 32 line 32',
      ' 33 line 33',
      '~7',
    ]);
    expect(view.rows.filter((r) => r.kind === 'fold').map((r) => (r as { gap: number }).gap)).toEqual([0, 1, 2]);
  });

  it('opens one fold and keeps the others', () => {
    const before = lines(40);
    const after = before.replace('line 10\n', 'line ten\n').replace('line 30\n', 'line thirty\n');
    const view = buildDiffRows(before, after, new Set([1]));
    const folds = view.rows.filter((r) => r.kind === 'fold');
    expect(folds.map((r) => (r as { count: number }).count)).toEqual([6, 7]);
    const middle = view.rows.filter((r) => r.kind === 'ctx' && r.newNo >= 14 && r.newNo <= 26);
    expect(middle).toHaveLength(13);
    expect(middle[0]).toEqual({ kind: 'ctx', oldNo: 14, newNo: 14, text: 'line 14' });
  });

  it('gives back the whole new file once every fold is open', () => {
    const before = lines(60);
    const after = before.replace('line 5\n', '').replace('line 40\n', 'line 40\nextra\n');
    const view = buildDiffRows(before, after, new Set([0, 1, 2, 3]));
    expect(view.rows.some((r) => r.kind === 'fold')).toBe(false);
    expect(`${rebuilt(view.rows)}\n`).toBe(after);
  });

  it('keeps line numbers right after lines were added or removed', () => {
    const before = lines(30);
    const after = before.replace('line 3\n', 'line 3\nnew a\nnew b\n').replace('line 20\n', '');
    const view = buildDiffRows(before, after, new Set([0, 1, 2]));
    const last = view.rows.at(-1)!;
    expect(last).toEqual({ kind: 'ctx', oldNo: 30, newNo: 31, text: 'line 30' });
    const removed = view.rows.find((r) => r.kind === 'del');
    expect(removed).toEqual({ kind: 'del', oldNo: 20, text: 'line 20' });
  });

  it('shows a very short unchanged run instead of folding it', () => {
    const before = 'keep 1\nkeep 2\nold\n';
    const after = 'keep 1\nkeep 2\nnew\n';
    expect(brief(buildDiffRows(before, after, new Set(), 0).rows)).toEqual([' 1 keep 1', ' 2 keep 2', '-3 old', '+3 new']);
    const longer = 'k1\nk2\nk3\nold\n';
    expect(brief(buildDiffRows(longer, longer.replace('old', 'new'), new Set(), 0).rows)).toEqual(['~3', '-4 old', '+4 new']);
  });

  it('handles Windows line endings', () => {
    expect(brief(buildDiffRows('a\r\nb\r\n', 'a\r\nc\r\n').rows)).toEqual([' 1 a', '-2 b', '+2 c']);
  });
});

describe('numberWidth', () => {
  it('fits the widest line number', () => {
    expect(numberWidth([])).toBe(1);
    expect(numberWidth(buildDiffRows('a\n', 'b\n').rows)).toBe(1);
    const big = lines(1200);
    expect(numberWidth(buildDiffRows(big, big.replace('line 1100\n', 'x\n')).rows)).toBe(4);
  });
});
