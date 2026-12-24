/** What the composer works out from its text: is a picker open, what does a pick insert, which files match. Pure. */

export type Trigger =
  /** "@" then part of a path; `start` is the index of the "@", `end` is where the mention stops */
  | { kind: 'file'; query: string; start: number; end: number }
  /** "/" at the very start of the message, while the caret is still in that first word */
  | { kind: 'command'; query: string; start: 0; end: number };

const isSpace = (ch: string | undefined): boolean => ch === undefined || /\s/.test(ch);

/** A mention may start the text, or follow a space or an opening bracket or quote. Not in the middle of a word: "a@b.c" is an address. */
const opensMention = (ch: string | undefined): boolean => ch === undefined || /[\s([{"'`]/.test(ch);

/** How far a word runs to the right of `from`. */
function wordEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && !isSpace(text[i])) i++;
  return i;
}

/**
 * Looks at the text left of the caret and says which picker, if any, should be open.
 * `caret` is the selection start; pass the same value for both ends of an empty selection.
 */
export function detectTrigger(text: string, caret: number): Trigger | null {
  const at = Math.max(0, Math.min(caret, text.length));
  const left = text.slice(0, at);

  if (/^\/[a-z-]*$/i.test(left)) return { kind: 'command', query: left.slice(1).toLowerCase(), start: 0, end: wordEnd(text, at) };

  // the leftmost "@" of this word that can open a mention, so a path that itself holds an "@" still works
  let start = -1;
  for (let i = at - 1; i >= 0 && !isSpace(text[i]); i--) {
    if (text[i] === '@' && opensMention(text[i - 1])) start = i;
  }
  if (start < 0) return null;
  const query = text.slice(start + 1, at);
  if (query.length > 200) return null;
  return { kind: 'file', query, start, end: wordEnd(text, at) };
}

export interface Edit {
  text: string;
  /** where the caret goes afterwards */
  caret: number;
}

/** Replaces the mention being typed with "@path " (one space, never two). */
export function insertFile(text: string, trigger: Trigger, path: string): Edit {
  const head = `${text.slice(0, trigger.start)}@${path}`;
  const tail = text.slice(trigger.end);
  const gap = tail.startsWith(' ') ? '' : ' ';
  return { text: head + gap + tail, caret: head.length + 1 };
}

/** Replaces the command being typed with "/name " so arguments can follow. */
export function insertCommand(text: string, trigger: Trigger, name: string): Edit {
  const head = `/${name}`;
  const tail = text.slice(trigger.end);
  const gap = tail.startsWith(' ') ? '' : ' ';
  return { text: head + gap + tail, caret: head.length + 1 };
}

/** Puts an "@" at the caret, with a space before it when it would otherwise glue to a word. */
export function insertAt(text: string, caret: number): Edit {
  const at = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, at);
  const lead = before === '' || opensMention(before.at(-1)) ? '' : ' ';
  const head = `${before}${lead}@`;
  return { text: head + text.slice(at), caret: head.length };
}

/** "/compact keep the API notes" -> { name: "compact", args: "keep the API notes" }. null when the text is not a command. */
export function parseCommand(text: string): { name: string; args: string } | null {
  const m = /^\/([a-z][a-z-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return m ? { name: m[1]!.toLowerCase(), args: (m[2] ?? '').trim() } : null;
}

/* ───────── fuzzy file filter ───────── */

export interface FileHit {
  path: string;
  score: number;
  /** indexes in `path` of the characters that matched, for bold letters in the list */
  positions: number[];
}

const isBoundary = (path: string, i: number): boolean => {
  if (i === 0) return true;
  const prev = path[i - 1]!;
  if (prev === '/' || prev === '.' || prev === '_' || prev === '-' || prev === ' ') return true;
  const ch = path[i]!;
  return prev === prev.toLowerCase() && prev !== prev.toUpperCase() && ch !== ch.toLowerCase();
};

const run = (from: number, length: number): number[] => Array.from({ length }, (_, k) => from + k);

/**
 * Scores one path against what was typed. Higher is better; null means no match.
 * The whole query in one piece beats scattered letters, and a hit in the file name beats a hit in a folder name.
 */
export function fuzzyScore(query: string, path: string): { score: number; positions: number[] } | null {
  const q = query.toLowerCase();
  if (q === '') return { score: 0, positions: [] };
  const p = path.toLowerCase();
  if (q.length > p.length) return null;
  const base = p.lastIndexOf('/') + 1;
  const shortness = -p.length * 0.25;

  const inName = p.indexOf(q, base);
  if (inName >= 0) {
    const bonus = inName === base ? 300 : isBoundary(path, inName) ? 150 : 0;
    const whole = inName === base && q.length === p.length - base ? 100 : 0;
    return { score: 1000 + bonus + whole + shortness, positions: run(inName, q.length) };
  }
  const anywhere = p.lastIndexOf(q);
  if (anywhere >= 0) {
    const bonus = isBoundary(path, anywhere) ? 150 : 0;
    return { score: 600 + bonus + shortness, positions: run(anywhere, q.length) };
  }

  // scattered letters, in order
  const positions: number[] = [];
  let score = 100 + shortness;
  let from = 0;
  let last = -2;
  for (const ch of q) {
    const i = p.indexOf(ch, from);
    if (i < 0) return null;
    if (i === last + 1) score += 12;
    else score -= Math.min(8, i - last - 1);
    if (isBoundary(path, i)) score += 10;
    if (i >= base) score += 3;
    positions.push(i);
    last = i;
    from = i + 1;
  }
  return { score, positions };
}

/**
 * The best matches for what was typed after "@", best first. An empty query lists the first files as they are.
 * A leading "./" or "/" is ignored, since people type paths both ways.
 */
export function fuzzyFilter(paths: readonly string[], query: string, limit = 50): FileHit[] {
  const q = query.replace(/^\.?\/+/, '');
  if (q === '') return paths.slice(0, limit).map((path) => ({ path, score: 0, positions: [] }));
  const hits: FileHit[] = [];
  for (const path of paths) {
    const hit = fuzzyScore(q, path);
    if (hit) hits.push({ path, score: hit.score, positions: hit.positions });
  }
  hits.sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return hits.slice(0, limit);
}

/** Cuts a path into plain and matched pieces, so the list can show the matched letters in bold. */
export function markMatches(path: string, positions: readonly number[]): { text: string; hit: boolean }[] {
  const marked = new Set(positions);
  const out: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < path.length; i++) {
    const hit = marked.has(i);
    const prev = out.at(-1);
    if (prev && prev.hit === hit) prev.text += path[i]!;
    else out.push({ text: path[i]!, hit });
  }
  return out;
}
