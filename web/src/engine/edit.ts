/**
 * The edit engine: replace one piece of text in a file, the way a careful person would.
 * It tries an exact match first, then forgives trailing spaces, then forgives indentation. ENGINE.md section 2.
 */
import { countOccurrences, detectEol, leadingWs, lineAt, ltrim, replaceEvery, rtrim, splitLines, takeChars, toLf, trimWs, withEol } from './text';

export type EditMode = 'exact' | 'trailing_ws' | 'indent';

export interface EditOk {
  ok: true;
  /** the whole file after the edit */
  text: string;
  /** how many places were replaced */
  count: number;
  /** how the match was found */
  mode: EditMode;
  /** 1-based line where the first replacement starts */
  firstLine: number;
}

export type EditErrorCode = 'not_found' | 'ambiguous' | 'no_change' | 'empty_old';

export interface EditErr {
  ok: false;
  code: EditErrorCode;
  /** a plain sentence that tells a model what to do next */
  message: string;
  /** for "ambiguous": how many places matched */
  matches?: number;
  /** for "not_found": the line of the file most like the start of old_string */
  hint?: { line: number; text: string };
}

export type EditResult = EditOk | EditErr;

export const EDIT_MESSAGES = {
  not_found: 'old_string was not found in the file. Read the file again and copy the exact text, including spaces.',
  ambiguous: (n: number): string => `old_string appears ${n} times. Add more surrounding lines so it is unique, or set replace_all to true.`,
  no_change: 'old_string and new_string are the same, so there is nothing to change.',
  empty_old: 'old_string is empty. Give the exact text to replace, or use write_file to replace the whole file.',
} as const;

/** Start indices of the non-overlapping windows of `lines` that equal `want` once both are passed through `norm`. */
function findWindows(lines: string[], want: string[], norm: (s: string) => string): number[] {
  const starts: number[] = [];
  const wanted = want.map(norm);
  const last = lines.length - wanted.length;
  let j = 0;
  while (j <= last) {
    let same = true;
    for (let i = 0; i < wanted.length; i++) {
      if (norm(lines[j + i]!) !== wanted[i]) {
        same = false;
        break;
      }
    }
    if (same) {
      starts.push(j);
      j += wanted.length;
    } else {
      j++;
    }
  }
  return starts;
}

const firstFilled = (lines: string[], from: number, count: number): string | null => {
  for (let i = from; i < from + count; i++) {
    if (trimWs(lines[i]!) !== '') return lines[i]!;
  }
  return null;
};

/** How one more level of indentation looks in the model's text and in the file, when that can be told. */
interface IndentStep {
  from: string;
  to: string;
}

const onlyChar = (s: string, ch: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== ch) return false;
  }
  return s.length > 0;
};

function findStep(pairs: [string, string][]): IndentStep | null {
  // two lines at different depths show the step directly
  const byDepth = pairs.slice().sort((x, y) => x[0].length - y[0].length);
  for (let i = 0; i + 1 < byDepth.length; i++) {
    const [a, fa] = byDepth[i]!;
    const [b, fb] = byDepth[i + 1]!;
    if (b.length > a.length && b.startsWith(a) && fb.length > fa.length && fb.startsWith(fa)) {
      return { from: b.slice(a.length), to: fb.slice(fa.length) };
    }
  }
  // one depth only: spaces against tabs can still be told apart
  for (const [a, fa] of pairs) {
    if (onlyChar(a, ' ') && onlyChar(fa, '\t') && a.length % fa.length === 0) return { from: ' '.repeat(a.length / fa.length), to: '\t' };
    if (onlyChar(a, '\t') && onlyChar(fa, ' ') && fa.length % a.length === 0) return { from: '\t', to: ' '.repeat(fa.length / a.length) };
  }
  return null;
}

/** Rewrites a run of the model's indentation in the file's style: k steps of one become k steps of the other. */
function convertWs(ws: string, step: IndentStep | null): string {
  if (step === null || step.from === step.to || ws === '' || ws.length % step.from.length !== 0) return ws;
  const k = ws.length / step.from.length;
  return ws === step.from.repeat(k) ? step.to.repeat(k) : ws;
}

/**
 * Gives the replacement the indentation of the place it goes into. For each line, the first rule that fits:
 *  1. a line that is unchanged (equal, but for trailing spaces, to the old line at the same place counted from
 *     the top or from the bottom) keeps exactly the indentation the file has there;
 *  2. a line indented like one of the old lines gets the indentation the file has for that old line;
 *  3. a deeper line gets the file's indentation of the deepest old line it sits under, plus the extra;
 *  4. a shallower line loses the same amount from the file's shallowest indentation.
 * Extra and missing indentation is converted between tabs and spaces when the step can be told.
 */
function reindent(replacement: string[], oldLines: string[], fileLines: string[], start: number): string[] {
  const pairs: [string, string][] = [];
  for (let i = 0; i < oldLines.length; i++) {
    if (trimWs(oldLines[i]!) === '') continue;
    const from = leadingWs(oldLines[i]!);
    if (!pairs.some((p) => p[0] === from)) pairs.push([from, leadingWs(fileLines[start + i]!)]);
  }
  const step = findStep(pairs);
  const shift = replacement.length - oldLines.length;

  return replacement.map((line, k) => {
    if (trimWs(line) === '') return '';
    const body = ltrim(line);
    const indent = leadingWs(line);

    const same = rtrim(line);
    if (k < oldLines.length && rtrim(oldLines[k]!) === same) return leadingWs(fileLines[start + k]!) + body;
    const m = k - shift;
    if (m >= 0 && m < oldLines.length && rtrim(oldLines[m]!) === same) return leadingWs(fileLines[start + m]!) + body;

    let under: [string, string] | null = null;
    let shallowest: [string, string] | null = null;
    for (const pair of pairs) {
      if (pair[0] === indent) return pair[1] + body;
      if (indent.startsWith(pair[0]) && (under === null || pair[0].length > under[0].length)) under = pair;
      if (shallowest === null || pair[0].length < shallowest[0].length) shallowest = pair;
    }
    if (under !== null) return under[1] + convertWs(indent.slice(under[0].length), step) + body;
    if (shallowest === null) return line;
    if (shallowest[0].startsWith(indent)) {
      const missing = convertWs(shallowest[0].slice(indent.length), step);
      if (shallowest[1].endsWith(missing)) return shallowest[1].slice(0, shallowest[1].length - missing.length) + body;
    }
    return shallowest[1] + body;
  });
}

const commonPrefix = (a: string, b: string): number => {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
};

function findHint(fileLines: string[], oldLines: string[]): { line: number; text: string } | undefined {
  const first = firstFilled(oldLines, 0, oldLines.length);
  if (first === null) return undefined;
  const key = trimWs(first);
  let best = 0;
  let bestLine = -1;
  for (let i = 0; i < fileLines.length; i++) {
    const n = commonPrefix(trimWs(fileLines[i]!), key);
    if (n > best) {
      best = n;
      bestLine = i;
    }
  }
  if (best < 4 || bestLine === -1) return undefined;
  return { line: bestLine + 1, text: takeChars(trimWs(fileLines[bestLine]!), 200) };
}

export function applyEdit(text: string, oldStr: string, newStr: string, replaceAll = false): EditResult {
  const eol = detectEol(text);
  const T = toLf(text);
  const O = toLf(oldStr);
  const N = toLf(newStr);

  if (O === '') {
    if (T === '') return { ok: true, text: withEol(N, eol), count: 1, mode: 'exact', firstLine: 1 };
    return { ok: false, code: 'empty_old', message: EDIT_MESSAGES.empty_old };
  }
  if (O === N) return { ok: false, code: 'no_change', message: EDIT_MESSAGES.no_change };

  // 1. the exact text
  const exact = countOccurrences(T, O);
  if (exact === 1 || (replaceAll && exact >= 1)) {
    const at = T.indexOf(O);
    const out = replaceAll ? replaceEvery(T, O, N) : T.slice(0, at) + N + T.slice(at + O.length);
    return { ok: true, text: withEol(out, eol), count: exact, mode: 'exact', firstLine: lineAt(T, at) };
  }
  if (exact > 1) return { ok: false, code: 'ambiguous', message: EDIT_MESSAGES.ambiguous(exact), matches: exact };

  // 2. and 3. whole lines, forgiving first trailing spaces, then indentation
  const fileLines = splitLines(T);
  let oldLines = splitLines(O);
  let newLines = splitLines(N);
  if (oldLines.length > 1 && oldLines[0] === '') {
    oldLines = oldLines.slice(1);
    if (newLines.length > 0 && newLines[0] === '') newLines = newLines.slice(1);
  }
  if (oldLines.length > 1 && oldLines[oldLines.length - 1] === '') {
    oldLines = oldLines.slice(0, -1);
    if (newLines.length > 0 && newLines[newLines.length - 1] === '') newLines = newLines.slice(0, -1);
  }

  if (firstFilled(oldLines, 0, oldLines.length) !== null) {
    for (const mode of ['trailing_ws', 'indent'] as const) {
      const starts = findWindows(fileLines, oldLines, mode === 'indent' ? trimWs : rtrim);
      if (starts.length > 1 && !replaceAll) {
        return { ok: false, code: 'ambiguous', message: EDIT_MESSAGES.ambiguous(starts.length), matches: starts.length };
      }
      if (starts.length === 0) continue;

      const out: string[] = [];
      let from = 0;
      for (const start of starts) {
        for (let i = from; i < start; i++) out.push(fileLines[i]!);
        if (mode === 'indent') {
          for (const line of reindent(newLines, oldLines, fileLines, start)) out.push(line);
        } else {
          for (const line of newLines) out.push(line);
        }
        from = start + oldLines.length;
      }
      for (let i = from; i < fileLines.length; i++) out.push(fileLines[i]!);
      return { ok: true, text: withEol(out.join('\n'), eol), count: starts.length, mode, firstLine: starts[0]! + 1 };
    }
  }

  const hint = findHint(fileLines, oldLines);
  return hint === undefined
    ? { ok: false, code: 'not_found', message: EDIT_MESSAGES.not_found }
    : { ok: false, code: 'not_found', message: EDIT_MESSAGES.not_found, hint };
}
