/**
 * The quick-open ranker: finds files whose path holds the typed letters in order, best first.
 *
 * A match inside the file name beats a match spread over the folders, letters in a row beat scattered letters,
 * and letters at the start of a word ("fb" for "foo-bar") beat letters in the middle. The scoring follows the
 * well-known fzy algorithm: one pass per candidate over a small table, so 20,000 paths rank in a few milliseconds.
 */

export interface FuzzyHit {
  path: string;
  score: number;
  /** indexes into `path` of the matched letters, ascending; for drawing the match */
  positions: number[];
}

export interface FuzzyEntry {
  path: string;
  lower: string;
  /** index in `path` where the file name starts */
  nameStart: number;
}

const GAP_LEADING = -0.005;
const GAP_TRAILING = -0.005;
const GAP_INNER = -0.01;
const CONSECUTIVE = 1;
const AFTER_SLASH = 0.9;
const AFTER_WORD = 0.8;
const AFTER_DOT = 0.6;
const CAPITAL = 0.7;
/** added when every typed letter is found in the file name itself */
const IN_NAME = 2;
/** added when the file name starts with what was typed */
const NAME_PREFIX = 1;
const NONE = -Infinity;
/** longer candidates are matched in order but not scored letter by letter */
const MAX_SCORED = 512;

/** Lower-cases every path once, so ranking on each keystroke does not. */
export function fuzzyIndex(paths: readonly string[]): FuzzyEntry[] {
  return paths.map((path) => ({ path, lower: path.toLowerCase(), nameStart: path.lastIndexOf('/') + 1 }));
}

function isSubsequence(needle: string, hay: string, from: number): boolean {
  let at = from;
  for (let i = 0; i < needle.length; i++) {
    at = hay.indexOf(needle[i]!, at);
    if (at < 0) return false;
    at++;
  }
  return true;
}

function bonusAt(text: string, index: number): number {
  if (index === 0) return AFTER_SLASH;
  const before = text.charCodeAt(index - 1);
  if (before === 47) return AFTER_SLASH; // /
  if (before === 45 || before === 95 || before === 32) return AFTER_WORD; // - _ space
  if (before === 46) return AFTER_DOT; // .
  const here = text.charCodeAt(index);
  const upper = here >= 65 && here <= 90;
  const lowerBefore = before >= 97 && before <= 122;
  return upper && lowerBefore ? CAPITAL : 0;
}

let best = new Float64Array(0);
let ending = new Float64Array(0);

/**
 * Scores `needle` (already lower-cased, not empty) against text[from..]. `positions` come back as indexes into `text`.
 * Returns null when the letters are not there in order.
 */
function score(needle: string, text: string, lower: string, from: number): { score: number; positions: number[] } | null {
  if (!isSubsequence(needle, lower, from)) return null;
  const n = needle.length;
  const m = text.length - from;
  if (m > MAX_SCORED) {
    const positions: number[] = [];
    let at = from;
    for (let i = 0; i < n; i++) {
      at = lower.indexOf(needle[i]!, at);
      positions.push(at++);
    }
    return { score: 0, positions };
  }
  if (best.length < n * m) {
    best = new Float64Array(n * m);
    ending = new Float64Array(n * m);
  }

  for (let i = 0; i < n; i++) {
    let prev = NONE;
    const gap = i === n - 1 ? GAP_TRAILING : GAP_INNER;
    const letter = needle.charCodeAt(i);
    const row = i * m;
    for (let j = 0; j < m; j++) {
      let here = NONE;
      if (lower.charCodeAt(from + j) === letter) {
        if (i === 0) here = j * GAP_LEADING + bonusAt(text, from + j);
        else if (j > 0) here = Math.max(best[row - m + j - 1]! + bonusAt(text, from + j), ending[row - m + j - 1]! + CONSECUTIVE);
      }
      ending[row + j] = here;
      prev = Math.max(here, prev + gap);
      best[row + j] = prev;
    }
  }

  // Walk back from the last letter to find which characters carried the best score.
  const positions = new Array<number>(n);
  let mustMatch = false;
  let j = m - 1;
  for (let i = n - 1; i >= 0; i--) {
    for (; j >= 0; j--) {
      const cell = i * m + j;
      if (ending[cell] !== NONE && (mustMatch || ending[cell] === best[cell])) {
        mustMatch = i > 0 && j > 0 && best[cell] === ending[cell - m - 1]! + CONSECUTIVE;
        positions[i] = from + j--;
        break;
      }
    }
  }
  return { score: best[n * m - 1]!, positions };
}

/** Scores one path. Null when it does not match. An empty query matches everything with a score of 0. */
export function fuzzyMatch(query: string, entry: FuzzyEntry): FuzzyHit | null {
  const needle = query.replace(/\s+/g, '').toLowerCase();
  if (!needle) return { path: entry.path, score: 0, positions: [] };
  if (needle.length > entry.lower.length) return null;

  // A query with a slash names folders, so it is matched against the whole path only.
  if (!needle.includes('/')) {
    const inName = score(needle, entry.path, entry.lower, entry.nameStart);
    if (inName) {
      const prefix = entry.lower.startsWith(needle, entry.nameStart) ? NAME_PREFIX : 0;
      return { path: entry.path, score: inName.score + IN_NAME + prefix, positions: inName.positions };
    }
  }
  const inPath = score(needle, entry.path, entry.lower, 0);
  return inPath ? { path: entry.path, score: inPath.score, positions: inPath.positions } : null;
}

/** The best `limit` matches, best first. Ties go to the shorter path, then to the path that sorts first. */
export function fuzzyRank(query: string, index: readonly FuzzyEntry[], limit = 50): FuzzyHit[] {
  const hits: FuzzyHit[] = [];
  if (!query.trim()) {
    for (let i = 0; i < index.length && hits.length < limit; i++) hits.push({ path: index[i]!.path, score: 0, positions: [] });
    return hits;
  }
  for (const entry of index) {
    const hit = fuzzyMatch(query, entry);
    if (hit) hits.push(hit);
  }
  hits.sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return hits.length > limit ? hits.slice(0, limit) : hits;
}

/** Splits text into runs of matched and unmatched letters, for drawing. `offset` is where `text` starts in the path. */
export function highlightRuns(text: string, positions: readonly number[], offset = 0): { text: string; hit: boolean }[] {
  const runs: { text: string; hit: boolean }[] = [];
  const marked = new Set<number>();
  for (const position of positions) if (position >= offset && position < offset + text.length) marked.add(position - offset);
  let start = 0;
  for (let i = 1; i <= text.length; i++) {
    if (i === text.length || marked.has(i) !== marked.has(start)) {
      runs.push({ text: text.slice(start, i), hit: marked.has(start) });
      start = i;
    }
  }
  return runs;
}
