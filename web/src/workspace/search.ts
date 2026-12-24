/** Searching a whole project: text search for the Search panel and the agent, file globs, and the quick-open ranking. */
import { WorkspaceError, type FileEntry, type SearchMatch, type SearchOptions, type Workspace, type WsPath } from '../contracts';
import { basename, globMatch, grepText, isBinaryPath, isValidRegex } from '../engine';
import { isAbort } from './common';

/** Larger files are skipped: they are rarely source code and would make every search slow. */
const MAX_SEARCH_BYTES = 1024 * 1024;
const READS_AT_ONCE = 8;
const DEFAULT_MAX_MATCHES = 200;

/** Reasons a single file cannot be searched. They do not stop the search. */
const SKIP = new Set(['binary', 'too_large', 'not_found', 'is_dir', 'not_dir']);

function utf8Length(text: string): number {
  // Every UTF-16 unit is at most three bytes of UTF-8, so short strings need no counting.
  if (text.length * 3 <= MAX_SEARCH_BYTES) return text.length;
  return new TextEncoder().encode(text).length;
}

/**
 * Finds lines that hold `query` in the project's text files, in path order.
 * `truncated` is true when there were more matches than `maxMatches`, or when the search was stopped half-way.
 * Throws a plain Error when a regular expression cannot be read.
 */
export async function searchWorkspace(
  ws: Workspace,
  query: string,
  opts: SearchOptions = {},
): Promise<{ matches: SearchMatch[]; truncated: boolean }> {
  const matches: SearchMatch[] = [];
  if (query === '') return { matches, truncated: false };
  if (opts.regex === true && !isValidRegex(query)) {
    throw new Error('That search is not a valid regular expression. Check the brackets and backslashes, or search as plain text.');
  }
  const max = Math.max(1, opts.maxMatches ?? DEFAULT_MAX_MATCHES);
  const signal = opts.signal;
  const grepOptions = { regex: opts.regex === true, caseSensitive: opts.caseSensitive === true };

  let files: FileEntry[];
  try {
    files = await ws.tree(signal ? { signal } : {});
  } catch (e) {
    if (isAbort(e)) return { matches, truncated: true };
    throw e;
  }
  const include = opts.include?.trim() ?? '';
  const wanted = files.filter(
    (f) => (include === '' || globMatch(include, f.path)) && !isBinaryPath(f.path) && !(f.size !== undefined && f.size > MAX_SEARCH_BYTES),
  );

  const searchFile = async (file: FileEntry): Promise<SearchMatch[]> => {
    let text: string;
    try {
      text = await ws.readText(file.path);
    } catch (e) {
      if (e instanceof WorkspaceError && SKIP.has(e.code)) return [];
      throw e;
    }
    // Some workspaces do not know sizes until a file is read.
    if (file.size === undefined && utf8Length(text) > MAX_SEARCH_BYTES) return [];
    // One more than needed, so "there is more" can be told apart from "exactly this many".
    return grepText(text, query, grepOptions, max + 1).map((hit) => ({ path: file.path, line: hit.line, text: hit.text }));
  };

  // Files are read a few at a time, and their results are taken in path order.
  for (let start = 0; start < wanted.length; start += READS_AT_ONCE) {
    if (signal?.aborted === true) return { matches, truncated: true };
    const found = await Promise.all(wanted.slice(start, start + READS_AT_ONCE).map(searchFile));
    for (const hit of found.flat()) {
      if (matches.length >= max) return { matches, truncated: true };
      matches.push(hit);
    }
  }
  return { matches, truncated: false };
}

/** The project's files whose path matches a glob such as "src/**\/*.ts" or "*.md", in path order. */
export async function findFiles(ws: Workspace, pattern: string, opts: { signal?: AbortSignal } = {}): Promise<WsPath[]> {
  const glob = pattern.trim();
  if (glob === '') return [];
  const files = await ws.tree(opts.signal ? { signal: opts.signal } : {});
  return files.filter((f) => globMatch(glob, f.path)).map((f) => f.path);
}

/* ───────── quick open ───────── */

export interface FuzzyMatch {
  score: number;
  /** indexes in the path of the characters that matched, for highlighting */
  positions: number[];
}

const SCORE_GAP_LEADING = -0.005;
const SCORE_GAP_INNER = -0.01;
const SCORE_GAP_TRAILING = -0.005;
const SCORE_CONSECUTIVE = 1.0;
const SCORE_AFTER_SLASH = 0.9;
const SCORE_AFTER_WORD_BREAK = 0.8;
const SCORE_CAPITAL = 0.7;
const SCORE_AFTER_DOT = 0.6;
/** added for every matched character that is in the file name, not in the folders before it */
const SCORE_IN_NAME = 0.35;
/** Paths longer than this are matched plainly; nobody types against them and the table would be large. */
const MAX_FUZZY_LENGTH = 512;

const isLower = (c: string): boolean => c >= 'a' && c <= 'z';
const isUpper = (c: string): boolean => c >= 'A' && c <= 'Z';

function bonusAt(path: string, i: number, nameStart: number): number {
  const prev = i === 0 ? '/' : (path[i - 1] as string);
  const here = path[i] as string;
  let bonus = 0;
  if (prev === '/') bonus = SCORE_AFTER_SLASH;
  else if (prev === '-' || prev === '_' || prev === ' ') bonus = SCORE_AFTER_WORD_BREAK;
  else if (prev === '.') bonus = SCORE_AFTER_DOT;
  else if (isLower(prev) && isUpper(here)) bonus = SCORE_CAPITAL;
  return i >= nameStart ? bonus + SCORE_IN_NAME : bonus;
}

/**
 * Does `query` appear in `path` as a subsequence (its letters in order, with gaps allowed)? Case is ignored.
 * The score is higher when the letters sit in the file name, follow each other, or start a word.
 */
export function fuzzyMatch(path: string, query: string): FuzzyMatch | null {
  const needle = query.replace(/\s+/g, '').toLowerCase();
  const m = needle.length;
  const n = path.length;
  if (m === 0) return { score: 0, positions: [] };
  if (m > n) return null;
  const hay = path.toLowerCase();

  // A cheap first pass: most paths do not hold the letters at all.
  const first: number[] = [];
  for (let i = 0, j = 0; i < m; i++) {
    j = hay.indexOf(needle[i] as string, j);
    if (j === -1) return null;
    first.push(j++);
  }
  if (n > MAX_FUZZY_LENGTH) return { score: m * SCORE_GAP_INNER, positions: first };

  const nameStart = n - basename(path).length;
  // best[i][j]: best score with the first i+1 letters placed in path[0..j].
  // ending[i][j]: the same, with letter i placed exactly at j.
  const best = new Float64Array(m * n).fill(-Infinity);
  const ending = new Float64Array(m * n).fill(-Infinity);
  for (let i = 0; i < m; i++) {
    const gap = i === m - 1 ? SCORE_GAP_TRAILING : SCORE_GAP_INNER;
    let running = -Infinity;
    for (let j = 0; j < n; j++) {
      let score = -Infinity;
      if (needle[i] === hay[j]) {
        if (i === 0) {
          score = j * SCORE_GAP_LEADING + bonusAt(path, j, nameStart);
        } else if (j > 0) {
          const before = (i - 1) * n + (j - 1);
          const afterGap = (best[before] as number) + bonusAt(path, j, nameStart);
          // Letters that touch keep the name bonus as well as the run bonus.
          const inRun = (ending[before] as number) + SCORE_CONSECUTIVE + (j >= nameStart ? SCORE_IN_NAME : 0);
          score = Math.max(afterGap, inRun);
        }
      }
      ending[i * n + j] = score;
      running = Math.max(score, running + gap);
      best[i * n + j] = running;
    }
  }
  const score = best[m * n - 1] as number;
  if (score === -Infinity) return null;

  // Walk back to find where each letter ended up.
  const positions = new Array<number>(m);
  let needRun = false;
  for (let i = m - 1, j = n - 1; i >= 0; i--) {
    for (; j >= 0; j--) {
      const here = ending[i * n + j] as number;
      if (here !== -Infinity && (needRun || here === (best[i * n + j] as number))) {
        needRun = i > 0 && j > 0 && (best[i * n + j] as number) === (ending[(i - 1) * n + (j - 1)] as number) + SCORE_CONSECUTIVE + (j >= nameStart ? SCORE_IN_NAME : 0);
        positions[i] = j--;
        break;
      }
    }
  }
  return { score, positions };
}

/**
 * The paths that match what was typed, best first: for the quick-open list.
 * With nothing typed, the paths come back as they were given.
 */
export function rankPaths(paths: readonly WsPath[], query: string, limit = 50): WsPath[] {
  if (query.trim() === '') return paths.slice(0, limit);
  const scored: { path: WsPath; score: number }[] = [];
  for (const path of paths) {
    const match = fuzzyMatch(path, query);
    if (match) scored.push({ path, score: match.score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return scored.slice(0, limit).map((s) => s.path);
}
