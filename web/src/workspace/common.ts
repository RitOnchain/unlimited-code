/** Pieces every kind of workspace shares: path checks, text decoding, ordering, change listeners, import reports. */
import { WorkspaceError, type FileEntry, type Workspace, type WsPath } from '../contracts';
import { DEFAULT_IGNORES, IgnoreMatcher, looksBinary, normalizePath } from '../engine';

/** readText refuses anything larger (the contract's limit). */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
/** tree() stops here unless told otherwise. */
export const DEFAULT_TREE_MAX = 20000;

/** Rule 4 of the architecture: nothing reaches a workspace before the engine has cleaned it. */
export function cleanPath(path: WsPath): WsPath {
  const result = normalizePath(path);
  if (!result.ok) throw new WorkspaceError('bad_path', String(path), `That path cannot be used: ${result.error}.`);
  return result.path;
}

/** The proper parent folders of a clean path, outermost first: "a/b/c.txt" gives ["a", "a/b"]. */
export function parentsOf(path: WsPath): WsPath[] {
  const out: WsPath[] = [];
  for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) out.push(path.slice(0, i));
  return out;
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Folders first, then files, each by name. Entries of one folder share their prefix, so comparing paths is enough. */
export function sortListing(entries: FileEntry[]): FileEntry[] {
  return entries.sort((a, b) => (a.kind === b.kind ? compareText(a.path, b.path) : a.kind === 'dir' ? -1 : 1));
}

export function sortByPath(entries: FileEntry[]): FileEntry[] {
  return entries.sort((a, b) => compareText(a.path, b.path));
}

export function encodeText(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** UTF-8 text, or the contract's errors for files that are too large or not text. */
export function decodeText(path: WsPath, bytes: Uint8Array): string {
  if (bytes.byteLength > MAX_TEXT_BYTES) throw tooLarge(path);
  if (looksBinary(bytes)) throw new WorkspaceError('binary', path, `${path} is not a text file.`);
  return new TextDecoder('utf-8').decode(bytes);
}

export function tooLarge(path: WsPath): WorkspaceError {
  return new WorkspaceError('too_large', path, `${path} is larger than 2 MB, which is too large to open as text.`);
}

export function notFound(path: WsPath): WorkspaceError {
  return new WorkspaceError('not_found', path, path === '' ? 'The project folder was not found.' : `${path} was not found.`);
}

/**
 * A typed array can be a small window on a large buffer (one file inside an unpacked archive, say). Stored as it is,
 * the browser would copy the whole buffer for every such file. This returns bytes that own exactly their own memory.
 */
export function tight(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
}

/** The DOM types want bytes that are not backed by shared memory. Ours never are. */
export function plainBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes as Uint8Array<ArrayBuffer>;
}

/** The default ignore list plus the project's own root .gitignore, when it has one. */
export function buildIgnore(gitignore: string | null): IgnoreMatcher {
  return new IgnoreMatcher(gitignore === null ? DEFAULT_IGNORES : [...DEFAULT_IGNORES, gitignore]);
}

/** The text of the root .gitignore, or null when there is none or it cannot be read as text. */
export async function readGitignore(ws: Pick<Workspace, 'readText'>): Promise<string | null> {
  try {
    return await ws.readText('.gitignore');
  } catch (e) {
    if (e instanceof WorkspaceError) return null;
    throw e;
  }
}

export function abortError(): DOMException {
  return new DOMException('The operation was stopped.', 'AbortError');
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError();
}

export function isAbort(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

/** A short random id: the prefix, an underscore and 16 hex characters. */
export function newId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return `${prefix}_${hex}`;
}

/** A name fit to show in a list: trimmed, one line, not endless. */
export function cleanName(name: string, fallback: string): string {
  const flat = name.replace(/\s+/g, ' ').trim().slice(0, 100);
  return flat === '' ? fallback : flat;
}

/** Runs `fn` over the items with at most `limit` running at once. Results keep the order of the items. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** The listeners of one workspace. A listener that throws does not undo the change that it was told about. */
export class ChangeEmitter {
  private readonly listeners = new Set<(paths: WsPath[]) => void>();

  on(listener: (paths: WsPath[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(paths: WsPath[]): void {
    for (const listener of [...this.listeners]) {
      try {
        listener([...paths]);
      } catch (e) {
        // Still surface the bug, just not inside the write that triggered it.
        setTimeout(() => {
          throw e;
        }, 0);
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

/* ───────── import reports ───────── */

export interface ImportSkipped {
  /** inside a folder the app never shows, such as node_modules or .git */
  ignored: number;
  /** not text, judged by the file name */
  binary: number;
  /** over the size limit for one file */
  tooLarge: number;
  /** a path that would leave the project, or is not a real file (a link, for example) */
  unsafe: number;
  /** left out because the project reached the limit on files or on total size */
  overLimit: number;
  /** could not be downloaded or read */
  failed: number;
}

/** What an import brought in and what it left out. */
export interface ImportReport {
  imported: number;
  bytes: number;
  skipped: ImportSkipped;
  /** a few of the paths that were left out, at most 20 */
  examples: string[];
  /** plain sentences about anything else worth knowing, for example that the source was cut short */
  notes: string[];
}

export type ImportErrorCode =
  | 'bad_input'
  | 'not_found'
  | 'rate_limit'
  | 'auth'
  | 'network'
  | 'server'
  | 'empty'
  | 'bad_zip'
  | 'too_big';

/** An import that could not be done. The message is a plain sentence that can be shown as it is. */
export class ImportError extends Error {
  readonly code: ImportErrorCode;
  constructor(code: ImportErrorCode, message: string) {
    super(message);
    this.name = 'ImportError';
    this.code = code;
  }
}

export function emptyReport(): ImportReport {
  return {
    imported: 0,
    bytes: 0,
    skipped: { ignored: 0, binary: 0, tooLarge: 0, unsafe: 0, overLimit: 0, failed: 0 },
    examples: [],
    notes: [],
  };
}

export function noteSkipped(report: ImportReport, reason: keyof ImportSkipped, path: string): void {
  report.skipped[reason]++;
  if (reason !== 'ignored' && report.examples.length < 20) report.examples.push(path);
}

const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** One or two plain sentences for a toast: "Imported 240 files. Left out 3 binary files and 1 file that is too large." */
export function describeImport(report: ImportReport): string {
  const s = report.skipped;
  const parts: string[] = [];
  if (s.ignored > 0) parts.push(`${plural(s.ignored, 'file', 'files')} in ignored folders`);
  if (s.binary > 0) parts.push(plural(s.binary, 'binary file', 'binary files'));
  if (s.tooLarge > 0) parts.push(`${plural(s.tooLarge, 'file', 'files')} that ${s.tooLarge === 1 ? 'is' : 'are'} too large`);
  if (s.unsafe > 0) parts.push(`${plural(s.unsafe, 'entry', 'entries')} with an unsafe path`);
  if (s.overLimit > 0) parts.push(`${plural(s.overLimit, 'file', 'files')} over the project limit`);
  if (s.failed > 0) parts.push(`${plural(s.failed, 'file', 'files')} that could not be read`);
  const head = `Imported ${plural(report.imported, 'file', 'files')}.`;
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
  return [head, ...(list === undefined ? [] : [`Left out ${list}.`]), ...report.notes].join(' ');
}
