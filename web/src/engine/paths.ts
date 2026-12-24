/** Project paths: normalizing, globs, ignore rules, binary checks. ENGINE.md section 10. */

export type PathResult = { ok: true; path: string } | { ok: false; error: string };

/**
 * Turns whatever a model or a person typed into a clean path inside the project, or refuses it.
 * The result never starts with "/", never holds "..", a backslash or an empty segment. "" is the project root.
 */
export function normalizePath(input: string): PathResult {
  if (typeof input !== 'string') return { ok: false, error: 'the path must be text' };
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c < 32 || c === 127) return { ok: false, error: 'the path has a control character in it' };
  }
  const out: string[] = [];
  for (const seg of input.split('\\').join('/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return { ok: false, error: 'the path leaves the project' };
      out.pop();
      continue;
    }
    // Windows drops trailing dots and blanks from a name, so "..." and ".. " would become "." or ".." there
    if (onlyDotsAndBlanks(seg)) return { ok: false, error: 'a file or folder name cannot be only dots and spaces' };
    out.push(seg);
  }
  // Checked on the result, not on the raw text, so that normalizing twice gives the same answer:
  // "/C:/x" and "./~x" are refused just like "C:/x" and "~x".
  const first = out[0];
  if (first !== undefined) {
    if (first.length >= 2 && first.charCodeAt(1) === 58 && isLetter(first.charCodeAt(0))) {
      return { ok: false, error: 'use a path inside the project, not a drive path' };
    }
    if (first.startsWith('~')) return { ok: false, error: 'use a path inside the project, not a home folder path' };
  }
  return { ok: true, path: out.join('/') };
}

function onlyDotsAndBlanks(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c !== 46 && c !== 32) return false;
  }
  return true;
}

const isLetter = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

/** Joins two clean paths. Either may be "". */
export function joinPath(a: string, b: string): string {
  if (a === '') return b;
  if (b === '') return a;
  return `${a}/${b}`;
}

/** The folder a path is in: "src/a.ts" gives "src", "a.ts" gives "". */
export function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

/** The last segment: "src/a.ts" gives "a.ts". */
export function basename(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

/** The extension, lower-cased, with its dot: ".ts". "" when there is none (also for ".gitignore"). */
export function extname(path: string): string {
  const base = basename(path);
  const i = base.lastIndexOf('.');
  return i <= 0 ? '' : base.slice(i).toLowerCase();
}

/* ───────── globs ───────── */

/** Expands the first {a,b} group (no nesting) and recurses on the rest. */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{');
  if (open === -1) return [pattern];
  const close = pattern.indexOf('}', open);
  if (close === -1) return [pattern];
  const head = pattern.slice(0, open);
  const tails = expandBraces(pattern.slice(close + 1));
  const out: string[] = [];
  for (const choice of pattern.slice(open + 1, close).split(',')) {
    for (const tail of tails) out.push(head + choice + tail);
  }
  return out;
}

/** Matches one character class starting at pattern[pi] === "[". Returns the index after "]" and whether c is in it, or null when it is not a class. */
function matchClass(pattern: string, pi: number, c: string): { next: number; hit: boolean } | null {
  let i = pi + 1;
  let negate = false;
  if (pattern[i] === '!' || pattern[i] === '^') {
    negate = true;
    i++;
  }
  let hit = false;
  let first = true;
  while (i < pattern.length && (pattern[i] !== ']' || first)) {
    first = false;
    const lo = pattern[i]!;
    if (pattern[i + 1] === '-' && i + 2 < pattern.length && pattern[i + 2] !== ']') {
      const hi = pattern[i + 2]!;
      if (c >= lo && c <= hi) hit = true;
      i += 3;
    } else {
      if (c === lo) hit = true;
      i++;
    }
  }
  if (i >= pattern.length) return null;
  return { next: i + 1, hit: hit !== negate };
}

/** Matches a whole string against a pattern with *, **, ?, and [..] (braces already expanded). */
function matchGlob(pattern: string, text: string): boolean {
  const dead = new Set<number>();
  const width = text.length + 1;

  const go = (pi: number, si: number): boolean => {
    const key = pi * width + si;
    if (dead.has(key)) return false;
    let p = pi;
    let s = si;
    while (p < pattern.length) {
      const ch = pattern[p]!;
      if (ch === '*') {
        if (pattern[p + 1] === '*') {
          const afterSlash = pattern[p + 2] === '/';
          const rest = afterSlash ? p + 3 : p + 2;
          if (afterSlash) {
            // "**/" stands for no folders at all, or any number of whole folders
            if (go(rest, s)) return true;
            for (let k = s; k < text.length; k++) {
              if (text[k] === '/' && go(rest, k + 1)) return true;
            }
          } else {
            for (let k = s; k <= text.length; k++) {
              if (go(rest, k)) return true;
            }
          }
          dead.add(key);
          return false;
        }
        for (let k = s; k <= text.length; k++) {
          if (go(p + 1, k)) return true;
          if (text[k] === '/') break;
        }
        dead.add(key);
        return false;
      }
      if (s >= text.length) {
        dead.add(key);
        return false;
      }
      const c = text[s]!;
      if (ch === '?') {
        if (c === '/') break;
        p++;
        s++;
        continue;
      }
      if (ch === '[') {
        const cls = matchClass(pattern, p, c);
        if (cls !== null) {
          if (!cls.hit || c === '/') break;
          p = cls.next;
          s++;
          continue;
        }
      }
      if (ch !== c) break;
      p++;
      s++;
    }
    if (p >= pattern.length && s >= text.length) return true;
    dead.add(key);
    return false;
  };

  return go(0, 0);
}

/**
 * Does `path` match the glob? Supports *, **, ?, [abc], [a-z], [!a] and {a,b}.
 * A pattern with no "/" is matched against the file name alone, at any depth.
 */
export function globMatch(pattern: string, path: string): boolean {
  let pat = pattern.split('\\').join('/');
  while (pat.startsWith('./')) pat = pat.slice(2);
  while (pat.startsWith('/')) pat = pat.slice(1);
  for (const one of expandBraces(pat)) {
    const target = one.indexOf('/') === -1 ? basename(path) : path;
    if (matchGlob(one, target)) return true;
  }
  return false;
}

/* ───────── ignore rules ───────── */

interface IgnoreRule {
  pattern: string;
  negate: boolean;
  dirOnly: boolean;
  anchored: boolean;
}

function parseRule(line: string): IgnoreRule | null {
  let text = line.replace(/[ \t\r]+$/, '');
  if (text === '' || text.startsWith('#')) return null;
  let negate = false;
  if (text.startsWith('!')) {
    negate = true;
    text = text.slice(1);
  }
  let dirOnly = false;
  if (text.endsWith('/')) {
    dirOnly = true;
    text = text.slice(0, -1);
  }
  const anchored = text.indexOf('/') !== -1;
  while (text.startsWith('/')) text = text.slice(1);
  if (text === '') return null;
  return { pattern: text, negate, dirOnly, anchored };
}

/** The usual .gitignore subset: comments, negation, folder-only rules, anchoring, last match wins. */
export class IgnoreMatcher {
  private readonly rules: IgnoreRule[] = [];

  constructor(rulesText: string[]) {
    for (const block of rulesText) {
      for (const line of block.split('\n')) {
        const rule = parseRule(line);
        if (rule !== null) this.rules.push(rule);
      }
    }
  }

  /** Is this path left out? A path inside an ignored folder is ignored too. */
  ignores(path: string, isDir: boolean): boolean {
    if (path === '') return false;
    const segs = path.split('/');
    let prefix = '';
    for (let i = 0; i < segs.length - 1; i++) {
      prefix = joinPath(prefix, segs[i]!);
      if (this.verdict(prefix, true)) return true;
    }
    return this.verdict(path, isDir);
  }

  private verdict(path: string, isDir: boolean): boolean {
    let ignored = false;
    const base = basename(path);
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir) continue;
      const hit = rule.anchored ? matchAnchored(rule.pattern, path) : expandBraces(rule.pattern).some((p) => matchGlob(p, base));
      if (hit) ignored = !rule.negate;
    }
    return ignored;
  }
}

const matchAnchored = (pattern: string, path: string): boolean => expandBraces(pattern).some((p) => matchGlob(p, path));

/** Folders and files that are never part of the project as far as the agent is concerned. */
export const DEFAULT_IGNORES: string[] = [
  '.git/',
  'node_modules/',
  'dist/',
  'build/',
  'out/',
  'target/',
  '.next/',
  '.nuxt/',
  '.svelte-kit/',
  '.cache/',
  '.venv/',
  'venv/',
  '__pycache__/',
  'coverage/',
  '.idea/',
  '.gradle/',
  '.DS_Store',
  'bazel-*/',
];

/* ───────── binary files ───────── */

const BINARY_EXTENSIONS = new Set<string>([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.ico', '.icns', '.tif', '.tiff', '.psd', '.heic',
  '.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.opus',
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.tar', '.zst', '.jar', '.war',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.epub',
  '.exe', '.dll', '.so', '.dylib', '.a', '.o', '.obj', '.lib', '.bin', '.class', '.pyc', '.pyo', '.wasm', '.node',
  '.sqlite', '.sqlite3', '.db', '.dat', '.iso', '.dmg', '.apk', '.ipa', '.deb', '.rpm',
]);

/** True when the file name says the file is not text. */
export function isBinaryPath(path: string): boolean {
  return BINARY_EXTENSIONS.has(extname(path));
}

/** True when the first 8,000 bytes hold a NUL byte, which text files never do. */
export function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}
