/** Line diffs with Myers' algorithm. ENGINE.md section 3. */
import { splitLines, toLf } from './text';

export interface Hunk {
  /** 1-based; when the side has no lines, the line before it (0 at the top) */
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** each starts with " ", "+" or "-" */
  lines: string[];
}

export interface DiffStat {
  added: number;
  removed: number;
}

type Op = ' ' | '-' | '+';

/** Past these sizes the diff is one big replace instead of a search for the smallest change. */
const MAX_MIDDLE = 20000;
const MAX_D = 2000;

/** The lines of a text. A final newline does not make an extra empty line; "" has no lines. */
export function diffLinesOf(text: string): string[] {
  const lines = splitLines(toLf(text));
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** The edit script for the middle part: ops in order, deletions before insertions inside each change. */
function myers(a: string[], b: string[]): Op[] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0) return new Array<Op>(m).fill('+');
  if (m === 0) return new Array<Op>(n).fill('-');
  const max = Math.min(n + m, MAX_D);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;

  for (let d = 0; d <= max && found === -1; d++) {
    const row = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) x = v[offset + k + 1]!;
      else x = v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      row[k + d] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    trace.push(row);
  }
  if (found === -1) return null;

  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1]!;
    const k = x - y;
    const at = (kk: number): number => prev[kk + (d - 1)]!;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push(' ');
      x--;
      y--;
    }
    if (down) {
      ops.push('+');
      y--;
    } else {
      ops.push('-');
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push(' ');
    x--;
    y--;
  }
  ops.reverse();

  // inside each change, deletions first
  let i = 0;
  while (i < ops.length) {
    if (ops[i] === ' ') {
      i++;
      continue;
    }
    let j = i;
    let minus = 0;
    while (j < ops.length && ops[j] !== ' ') {
      if (ops[j] === '-') minus++;
      j++;
    }
    for (let t = i; t < j; t++) ops[t] = t - i < minus ? '-' : '+';
    i = j;
  }
  return ops;
}

interface Script {
  a: string[];
  b: string[];
  /** one op per step; ' ' consumes a line of both, '-' of a, '+' of b */
  ops: Op[];
}

function script(aText: string, bText: string): Script {
  const a = diffLinesOf(aText);
  const b = diffLinesOf(bText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);

  let mid: Op[] | null = null;
  if (midA.length <= MAX_MIDDLE && midB.length <= MAX_MIDDLE) mid = myers(midA, midB);
  if (mid === null) mid = [...new Array<Op>(midA.length).fill('-'), ...new Array<Op>(midB.length).fill('+')];

  const ops: Op[] = [];
  for (let i = 0; i < head; i++) ops.push(' ');
  for (const op of mid) ops.push(op);
  for (let i = 0; i < tail; i++) ops.push(' ');
  return { a, b, ops };
}

export function diffStat(a: string, b: string): DiffStat {
  let added = 0;
  let removed = 0;
  for (const op of script(a, b).ops) {
    if (op === '+') added++;
    else if (op === '-') removed++;
  }
  return { added, removed };
}

export function diffLines(aText: string, bText: string, context = 3): Hunk[] {
  const { a, b, ops } = script(aText, bText);
  const n = ops.length;
  // lines of a and of b used up before each op
  const aPos = new Int32Array(n + 1);
  const bPos = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    aPos[i + 1] = aPos[i]! + (ops[i] !== '+' ? 1 : 0);
    bPos[i + 1] = bPos[i]! + (ops[i] !== '-' ? 1 : 0);
  }

  const hunks: Hunk[] = [];
  let i = 0;
  let prevEnd = 0;
  while (i < n) {
    if (ops[i] === ' ') {
      i++;
      continue;
    }
    const start = Math.max(prevEnd, i - context);
    // changes whose context lines touch or overlap share one hunk
    let lastChange = i;
    let j = i + 1;
    while (j < n) {
      if (ops[j] !== ' ') lastChange = j;
      else if (j - lastChange > 2 * context) break;
      j++;
    }
    const end = Math.min(n, lastChange + 1 + context);

    const lines: string[] = [];
    let pa = aPos[start]!;
    let pb = bPos[start]!;
    for (let t = start; t < end; t++) {
      const op = ops[t]!;
      if (op === ' ') {
        lines.push(` ${a[pa]!}`);
        pa++;
        pb++;
      } else if (op === '-') {
        lines.push(`-${a[pa]!}`);
        pa++;
      } else {
        lines.push(`+${b[pb]!}`);
        pb++;
      }
    }
    const oldLines = aPos[end]! - aPos[start]!;
    const newLines = bPos[end]! - bPos[start]!;
    hunks.push({
      oldStart: oldLines === 0 ? aPos[start]! : aPos[start]! + 1,
      oldLines,
      newStart: newLines === 0 ? bPos[start]! : bPos[start]! + 1,
      newLines,
      lines,
    });
    prevEnd = end;
    i = end;
  }
  return hunks;
}

/** A unified diff as text, or "" when the two texts have the same lines. */
export function unifiedDiff(path: string, a: string, b: string, context = 3): string {
  const hunks = diffLines(a, b, context);
  if (hunks.length === 0) return '';
  let out = `--- a/${path}\n+++ b/${path}\n`;
  for (const h of hunks) {
    out += `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n`;
    for (const line of h.lines) out += `${line}\n`;
  }
  return out;
}

/** Applies hunks to the old text's lines and returns the new lines. Used to check a diff, and by the tests. */
export function applyHunks(aText: string, hunks: Hunk[]): string[] {
  const a = diffLinesOf(aText);
  const out: string[] = [];
  let at = 0;
  for (const h of hunks) {
    const start = h.oldLines === 0 ? h.oldStart : h.oldStart - 1;
    while (at < start) out.push(a[at++]!);
    for (const line of h.lines) {
      const op = line[0];
      if (op === ' ') {
        out.push(a[at++]!);
      } else if (op === '-') {
        at++;
      } else {
        out.push(line.slice(1));
      }
    }
  }
  while (at < a.length) out.push(a[at++]!);
  return out;
}
