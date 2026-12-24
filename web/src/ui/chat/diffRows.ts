/** Turns the engine's hunks into the rows the diff block draws: numbered lines, with long unchanged runs folded. Pure. */
import { diffLines, diffLinesOf } from '../../engine';

export type DiffRow =
  | { kind: 'ctx'; oldNo: number; newNo: number; text: string }
  | { kind: 'add'; newNo: number; text: string }
  | { kind: 'del'; oldNo: number; text: string }
  /** `count` unchanged lines are hidden here; `gap` names the run so it can be opened */
  | { kind: 'fold'; gap: number; count: number };

export interface DiffView {
  rows: DiffRow[];
  added: number;
  removed: number;
}

/** An unchanged run this short is shown as it is: a "2 unchanged lines" row would save nothing. */
const KEEP_SHORT_RUN = 2;

/**
 * `open` holds the runs the reader chose to unfold (by `gap`). Run 0 is above the first change,
 * run i is between change i-1 and change i, and the last run is below the last change.
 */
export function buildDiffRows(before: string, after: string, open: ReadonlySet<number> = new Set(), context = 3): DiffView {
  const hunks = diffLines(before, after, context);
  const old = diffLinesOf(before);
  const rows: DiffRow[] = [];
  let added = 0;
  let removed = 0;
  /** old and new lines already shown or skipped */
  let oldAt = 0;
  let newAt = 0;

  const unchanged = (gap: number, upTo: number): void => {
    const count = upTo - oldAt;
    if (count <= 0) return;
    if (count > KEEP_SHORT_RUN && !open.has(gap)) {
      rows.push({ kind: 'fold', gap, count });
      oldAt += count;
      newAt += count;
      return;
    }
    for (let i = 0; i < count; i++) {
      rows.push({ kind: 'ctx', oldNo: oldAt + 1, newNo: newAt + 1, text: old[oldAt] ?? '' });
      oldAt++;
      newAt++;
    }
  };

  hunks.forEach((hunk, index) => {
    unchanged(index, hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1);
    for (const line of hunk.lines) {
      const text = line.slice(1);
      if (line.startsWith('+')) {
        rows.push({ kind: 'add', newNo: ++newAt, text });
        added++;
      } else if (line.startsWith('-')) {
        rows.push({ kind: 'del', oldNo: ++oldAt, text });
        removed++;
      } else {
        rows.push({ kind: 'ctx', oldNo: ++oldAt, newNo: ++newAt, text });
      }
    }
  });
  if (hunks.length > 0) unchanged(hunks.length, old.length);

  return { rows, added, removed };
}

/** The number printed beside a row: the new line number, or the old one for a removed line. */
export function rowNumber(row: DiffRow): string {
  if (row.kind === 'fold') return '';
  return String(row.kind === 'del' ? row.oldNo : row.newNo);
}

/** Width of the number column, in characters. */
export function numberWidth(rows: readonly DiffRow[]): number {
  let max = 1;
  for (const row of rows) max = Math.max(max, rowNumber(row).length);
  return max;
}
