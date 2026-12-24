/** Small helpers shared by the tools: error sentences, line numbers, excerpts and size cuts. */
import { basename, estimateTokens, extname, toLf, truncateMiddle, unifiedDiff } from '../../engine';
import type { ToolDisplay, WsPath } from '../../contracts';
import type { ReadWorkspace, ToolOutcome } from './types';

export const fail = (content: string): ToolOutcome => ({ content, isError: true });

/** The lines of a file. A final newline does not start another line, and an empty file has none. */
export function linesOf(text: string): string[] {
  if (text === '') return [];
  const lines = toLf(text).split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** `   12<tab>code`, the form read_file shows and edit_file's excerpt repeats. */
export const numbered = (n: number, line: string): string => `${String(n).padStart(5, ' ')}\t${line}`;

/** Lines longer than this are shown cut: a minified bundle would otherwise fill the whole result. */
export const MAX_LINE = 2000;

export function showLine(line: string): string {
  return line.length <= MAX_LINE ? line : `${line.slice(0, MAX_LINE)} [line cut: it has ${line.length.toLocaleString('en-US')} characters]`;
}

const codeOf = (err: unknown): string =>
  err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : '';

export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One sentence for a workspace error, saying what to do next. */
export function fsProblem(err: unknown, path: WsPath): string {
  const shown = path === '' ? 'the project folder' : path;
  switch (codeOf(err)) {
    case 'not_found':
      return `There is nothing at ${shown}.`;
    case 'is_dir':
      return `${shown} is a folder, not a file. Use list_dir to see what is in it.`;
    case 'not_dir':
      return `${shown} is a file, not a folder. Use read_file to read it.`;
    case 'binary':
      return `${shown} is a binary file, so it cannot be read as text.`;
    case 'too_large':
      return `${shown} is too large to read (over 2 MB). Use grep to find the part you need.`;
    case 'denied':
      return `The browser did not allow access to ${shown}. Tell the user to open the project again and allow access.`;
    case 'bad_path':
      return `${shown} is not a valid path. Paths are relative to the project folder, like src/app.js.`;
    case 'read_only':
      return 'This project is read-only, so nothing in it can be changed. Tell the user what you would change instead.';
    case 'exists':
      return `${shown} already exists.`;
    default:
      return `The file system reported a problem with ${shown}: ${messageOf(err)}`;
  }
}

/** True when two names differ by at most two typed characters: `utils.js` and `util.js`, `index.htm` and `index.html`. */
function near(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 2 || a.length > 64 || b.length > 64) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      row.push(cost);
      if (cost < best) best = cost;
    }
    if (best > 2) return false;
    prev = row;
  }
  return prev[b.length]! <= 2;
}

/** Paths that look like the one the model asked for, to put a wrong guess right in one step. */
export async function similarPaths(ws: ReadWorkspace, path: WsPath, signal?: AbortSignal): Promise<WsPath[]> {
  let files: WsPath[];
  try {
    files = (await ws.tree({ signal, max: 5000 })).map((f) => f.path);
  } catch {
    return [];
  }
  const want = basename(path).toLowerCase();
  if (want === '') return [];
  const stem = want.slice(0, want.length - extname(want).length);
  const scored: { path: WsPath; score: number }[] = [];
  for (const f of files) {
    const name = basename(f).toLowerCase();
    let score = 0;
    if (name === want) score = 4;
    else if (stem.length >= 3 && name.slice(0, name.length - extname(name).length) === stem) score = 3;
    else if (want.length >= 4 && near(name, want)) score = 2;
    else if (stem.length >= 4 && name.includes(stem)) score = 1;
    if (score > 0) scored.push({ path: f, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : 1));
  return scored.slice(0, 3).map((s) => s.path);
}

export async function notFound(ws: ReadWorkspace, path: WsPath, signal?: AbortSignal): Promise<string> {
  const near = await similarPaths(ws, path, signal);
  const hint = near.length > 0 ? `Did you mean ${near.join(' or ')}?` : 'Use glob or list_dir to find the right path.';
  return `There is no file at ${path}. ${hint}`;
}

/**
 * The lines around a change, numbered, so the model can check an edit without reading the file again.
 * `first` is the 1-based line where the change starts and `count` how many lines it covers.
 */
export function excerpt(text: string, first: number, count: number, pad = 3, max = 30): string {
  const lines = linesOf(text);
  if (lines.length === 0) return '(the file is now empty)';
  const from = Math.max(1, first - pad);
  const to = Math.min(lines.length, first + Math.max(count, 1) - 1 + pad);
  const out: string[] = [];
  const total = to - from + 1;
  if (total <= max) {
    for (let n = from; n <= to; n++) out.push(numbered(n, showLine(lines[n - 1]!)));
    return out.join('\n');
  }
  const head = Math.ceil(max * 0.6);
  const tail = max - head;
  for (let n = from; n < from + head; n++) out.push(numbered(n, showLine(lines[n - 1]!)));
  out.push(`      [... ${plural(total - max, 'line')} not shown ...]`);
  for (let n = to - tail + 1; n <= to; n++) out.push(numbered(n, showLine(lines[n - 1]!)));
  return out.join('\n');
}

/** Above this size a diff is shown as a compact patch, not as two full copies of the file kept in the transcript. */
const MAX_DIFF_CHARS = 200_000;

export function diffDisplay(path: WsPath, before: string, after: string, created = false): ToolDisplay {
  if (before.length + after.length <= MAX_DIFF_CHARS) return { kind: 'diff', path, before, after, ...(created ? { created: true } : {}) };
  const patch = unifiedDiff(path, before, after, 3);
  return { kind: 'text', text: truncateMiddle(patch === '' ? `${path}: no change` : patch, 6000) };
}

/** The most whole lines from the start of `lines` that fit `tokens`; always at least one. */
export function takeLines(lines: string[], tokens: number): number {
  let used = 0;
  let n = 0;
  for (const line of lines) {
    const cost = estimateTokens(line) + 1;
    if (n > 0 && used + cost > tokens) break;
    used += cost;
    n += 1;
  }
  return n;
}

export const WEB_PAGE = new Set(['.html', '.htm']);
export const SCRIPT = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts']);
