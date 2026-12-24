/**
 * A project kept in the browser (IndexedDB). It works on every browser, phones included, and is where GitHub
 * imports, zip imports and new projects live.
 *
 * File bodies stay in the database. What files exist, and their sizes, is also held in memory, so listing and
 * searching never wait for the database. Other tabs that have the same project open are told about every change.
 */
import {
  WorkspaceError,
  type FileEntry,
  type Workspace,
  type WorkspaceCaps,
  type WsPath,
} from '../contracts';
import { basename, dirname, joinPath, type IgnoreMatcher } from '../engine';
import {
  buildIgnore,
  ChangeEmitter,
  cleanName,
  cleanPath,
  decodeText,
  DEFAULT_TREE_MAX,
  encodeText,
  MAX_TEXT_BYTES,
  newId,
  notFound,
  parentsOf,
  readGitignore,
  sortByPath,
  sortListing,
  throwIfAborted,
  tight,
  tooLarge,
  type ImportReport,
} from './common';
import { fileRange, get, getAll, prefixRange, put, tx, type DbTx, type FileRecord } from './db';

/** What is saved about an in-browser project, apart from its files. */
export interface BrowserWorkspaceRecord {
  id: string;
  name: string;
  /** "github" for a copy of a repository; it is stored and edited the same way */
  kind: 'browser' | 'github';
  created: number;
  /** where it came from, for example "owner/repo" */
  detail?: string;
}

export type FileContent = string | Uint8Array;
export type InitialFiles = Record<WsPath, FileContent> | Iterable<readonly [WsPath, FileContent]>;

const metaKey = (id: string): string => `ws/${id}`;
const channelName = (id: string): string => `unlimited-code/ws/${id}`;

/** One transaction holds at most this much, so a large import does not ask the browser for one huge commit. */
const BATCH_FILES = 400;
const BATCH_BYTES = 24 * 1024 * 1024;

interface FileNode {
  kind: 'file';
  size: number;
  mtime: number;
}

interface DirNode {
  kind: 'dir';
  /** true when the folder has its own row: someone made it by hand, or it had to outlive its last file */
  explicit: boolean;
  names: Set<string>;
}

type Node = FileNode | DirNode;

/** The in-memory picture of what exists. Folders come from the paths of the files in them. */
class FileIndex {
  private nodes = new Map<WsPath, Node>([['', { kind: 'dir', explicit: true, names: new Set() }]]);

  get(path: WsPath): Node | undefined {
    return this.nodes.get(path);
  }

  entries(): IterableIterator<[WsPath, Node]> {
    return this.nodes.entries();
  }

  /** Adds a file or a hand-made folder and the folders above it. False when something above it is a file. */
  set(path: WsPath, node: FileNode | 'dir'): boolean {
    if (path === '') return false;
    let parent = this.nodes.get('') as DirNode;
    for (const dir of parentsOf(path)) {
      let next = this.nodes.get(dir);
      if (!next) {
        next = { kind: 'dir', explicit: false, names: new Set() };
        this.nodes.set(dir, next);
        parent.names.add(basename(dir));
      }
      if (next.kind !== 'dir') return false;
      parent = next;
    }
    const existing = this.nodes.get(path);
    if (node === 'dir') {
      if (existing?.kind === 'file') return false;
      if (existing) existing.explicit = true;
      else this.nodes.set(path, { kind: 'dir', explicit: true, names: new Set() });
    } else {
      if (existing?.kind === 'dir') return false;
      this.nodes.set(path, node);
    }
    parent.names.add(basename(path));
    return true;
  }

  /** Removes one file. Folders are removed by reloading from the database. */
  removeFile(path: WsPath): void {
    this.nodes.delete(path);
    const parent = this.nodes.get(dirname(path));
    if (parent?.kind === 'dir') parent.names.delete(basename(path));
  }

  static from(rows: { path: WsPath; kind: 'file' | 'dir'; size: number; mtime: number }[]): FileIndex {
    const index = new FileIndex();
    for (const row of rows) index.set(row.path, row.kind === 'dir' ? 'dir' : { kind: 'file', size: row.size, mtime: row.mtime });
    return index;
  }
}

function isQuota(e: unknown): boolean {
  return e instanceof Error && e.name === 'QuotaExceededError';
}

function storageError(e: unknown, path: WsPath): WorkspaceError {
  if (e instanceof WorkspaceError) return e;
  if (isQuota(e)) {
    return new WorkspaceError('io', path, 'The browser has no room left for this site. Delete a project you no longer need, or export this one as a zip.');
  }
  return new WorkspaceError('io', path, `The browser could not save ${path === '' ? 'the project' : path}. Try again.`);
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function entriesOf(files: InitialFiles): Iterable<readonly [WsPath, FileContent]> {
  return Symbol.iterator in files ? (files as Iterable<readonly [WsPath, FileContent]>) : Object.entries(files);
}

export class BrowserWorkspace implements Workspace {
  readonly id: string;
  readonly name: string;
  readonly kind: 'browser' | 'github';
  readonly caps: WorkspaceCaps;
  /** where the project came from, for example "owner/repo" */
  readonly detail: string | undefined;
  /** What the import that made this project brought in and left out. Null for projects that were not just imported. */
  importReport: ImportReport | null = null;

  private index = new FileIndex();
  private readonly changes = new ChangeEmitter();
  private readonly channel: BroadcastChannel | null;
  /** changes run one after another, so the picture in memory always follows the database */
  private queue: Promise<unknown> = Promise.resolve();
  /** bumps on every change; a cache filled from an older state is thrown away */
  private version = 0;
  private ignore: IgnoreMatcher | null = null;
  private listing: FileEntry[] | null = null;
  private deleted = false;

  /** Use createBrowserWorkspace or openBrowserWorkspace: they also load what is stored. */
  constructor(record: BrowserWorkspaceRecord) {
    this.id = record.id;
    this.name = record.name;
    this.kind = record.kind;
    this.detail = record.detail;
    this.channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(channelName(record.id)) : null;
    // Nothing outside the app can change these files; other tabs are heard through the channel.
    this.caps = { write: true, shell: false, watch: this.channel !== null };
    if (this.channel) {
      this.channel.onmessage = (event: MessageEvent) => this.onOtherTab(event.data);
      // In Node (tests) an open channel would keep the process alive.
      const channel: BroadcastChannel & { unref?: () => void } = this.channel;
      channel.unref?.();
    }
  }

  /* ───────── reading ───────── */

  async list(dir: WsPath): Promise<FileEntry[]> {
    const d = cleanPath(dir);
    const node = this.index.get(d);
    if (!node) throw notFound(d);
    if (node.kind !== 'dir') throw new WorkspaceError('not_dir', d, `${d} is a file, not a folder.`);
    const out: FileEntry[] = [];
    for (const name of node.names) {
      const path = joinPath(d, name);
      const child = this.index.get(path);
      if (child) out.push(this.entry(path, child));
    }
    return sortListing(out);
  }

  async tree(opts: { signal?: AbortSignal; max?: number } = {}): Promise<FileEntry[]> {
    throwIfAborted(opts.signal);
    const max = opts.max ?? DEFAULT_TREE_MAX;
    if (!this.listing) {
      const version = this.version;
      const ignore = await this.ignoreRules();
      throwIfAborted(opts.signal);
      const all: FileEntry[] = [];
      for (const [path, node] of this.index.entries()) {
        if (node.kind === 'file' && !ignore.ignores(path, false)) all.push(this.entry(path, node));
      }
      sortByPath(all);
      if (version !== this.version) return all.slice(0, max);
      this.listing = all;
    }
    return this.listing.slice(0, max).map((e) => ({ ...e }));
  }

  async stat(path: WsPath): Promise<FileEntry | null> {
    const p = cleanPath(path);
    const node = this.index.get(p);
    return node ? this.entry(p, node) : null;
  }

  async readText(path: WsPath): Promise<string> {
    const p = cleanPath(path);
    const node = this.fileNode(p);
    if (node.size > MAX_TEXT_BYTES) throw tooLarge(p);
    return decodeText(p, await this.load(p));
  }

  async readBytes(path: WsPath): Promise<Uint8Array> {
    const p = cleanPath(path);
    this.fileNode(p);
    return this.load(p);
  }

  /* ───────── writing ───────── */

  writeText(path: WsPath, content: string): Promise<void> {
    return this.store(cleanPath(path), encodeText(content));
  }

  writeBytes(path: WsPath, data: Uint8Array): Promise<void> {
    // Copied now: the caller may reuse its buffer before this write reaches the front of the queue.
    return this.store(cleanPath(path), data.slice());
  }

  async mkdir(path: WsPath): Promise<void> {
    const p = cleanPath(path);
    if (p === '') return;
    await this.mutate(p, async () => {
      const node = this.index.get(p);
      if (node?.kind === 'dir') return;
      if (node) throw new WorkspaceError('exists', p, `${p} is a file, so a folder cannot take that name.`);
      this.checkParents(p);
      await this.write((t) => t.put('files', this.dirRow(p)));
      this.index.set(p, 'dir');
      this.changed([p]);
    });
  }

  async remove(path: WsPath): Promise<void> {
    const p = cleanPath(path);
    if (p === '') throw new WorkspaceError('denied', '', 'The project folder itself cannot be removed.');
    await this.mutate(p, async () => {
      const node = this.index.get(p);
      if (!node) throw notFound(p);
      const keep = this.parentToKeep(p, null);
      await this.write(async (t) => {
        await t.del('files', [this.id, p]);
        if (node.kind === 'dir') await t.del('files', fileRange(this.id, p));
        if (keep !== null) await t.put('files', this.dirRow(keep));
      });
      if (node.kind === 'dir') {
        await this.reload();
      } else {
        this.index.removeFile(p);
        if (keep !== null) this.index.set(keep, 'dir');
      }
      this.changed([p]);
    });
  }

  async rename(from: WsPath, to: WsPath): Promise<void> {
    const a = cleanPath(from);
    const b = cleanPath(to);
    if (a === '') throw new WorkspaceError('denied', '', 'The project folder itself cannot be renamed here.');
    if (b === '') throw new WorkspaceError('bad_path', String(to), 'Give the new name.');
    if (a === b) return;
    await this.mutate(a, async () => {
      const node = this.index.get(a);
      if (!node) throw notFound(a);
      if (this.index.get(b)) throw new WorkspaceError('exists', b, `${b} already exists.`);
      if (b.startsWith(`${a}/`)) throw new WorkspaceError('bad_path', b, 'A folder cannot be moved into itself.');
      this.checkParents(b);
      const keep = this.parentToKeep(a, b);
      await this.write(async (t) => {
        // Taken from the database inside the transaction, so a row another tab added is moved too.
        const keys = [[this.id, a], ...(node.kind === 'dir' ? await t.getAllKeys('files', fileRange(this.id, a)) : [])];
        for (const key of keys) {
          const row = await t.get<FileRecord>('files', key);
          if (!row) continue;
          await t.put('files', { ...row, path: b + row.path.slice(a.length) });
          await t.del('files', key);
        }
        if (keep !== null) await t.put('files', this.dirRow(keep));
      });
      if (node.kind === 'dir') {
        await this.reload();
      } else {
        this.index.removeFile(a);
        this.index.set(b, node);
        if (keep !== null) this.index.set(keep, 'dir');
      }
      this.changed([a, b]);
    });
  }

  /**
   * Writes many files in as few transactions as possible: what imports and new projects use.
   * Every path is checked first; nothing is written when one of them is unusable.
   */
  async writeMany(files: Iterable<readonly [WsPath, FileContent]>): Promise<void> {
    await this.mutate('', async () => {
      const rows: FileRecord[] = [];
      /** what this batch itself adds, so two of its own entries cannot contradict each other */
      const added = new Map<WsPath, 'file' | 'dir'>();
      const kindOf = (p: WsPath): 'file' | 'dir' | undefined => added.get(p) ?? this.index.get(p)?.kind;
      const now = Date.now();
      for (const [rawPath, content] of files) {
        const p = cleanPath(rawPath);
        if (p === '' || kindOf(p) === 'dir') throw new WorkspaceError('is_dir', p, `${p === '' ? 'The project folder' : p} is a folder.`);
        for (const dir of parentsOf(p)) {
          if (kindOf(dir) === 'file') throw new WorkspaceError('not_dir', dir, `${dir} is a file, so nothing can be put inside it.`);
          added.set(dir, 'dir');
        }
        added.set(p, 'file');
        const bytes = typeof content === 'string' ? encodeText(content) : tight(content);
        rows.push({ ws: this.id, path: p, kind: 'file', size: bytes.byteLength, mtime: now, content: bytes });
      }
      let start = 0;
      while (start < rows.length) {
        let end = start;
        let size = 0;
        while (end < rows.length && end - start < BATCH_FILES && (end === start || size + (rows[end] as FileRecord).size <= BATCH_BYTES)) {
          size += (rows[end] as FileRecord).size;
          end++;
        }
        const batch = rows.slice(start, end);
        await this.write(async (t) => {
          for (const row of batch) await t.put('files', row);
        });
        for (const row of batch) this.index.set(row.path, { kind: 'file', size: row.size, mtime: row.mtime });
        start = end;
      }
      if (rows.length > 0) this.changed(rows.length > 2000 ? [''] : rows.map((r) => r.path));
    });
  }

  /* ───────── the rest of the contract ───────── */

  onChange(listener: (paths: WsPath[]) => void): () => void {
    return this.changes.on(listener);
  }

  /** Reads again what is stored. Not needed in normal use: this object hears about every change. */
  async rescan(): Promise<void> {
    await this.enqueue(() => this.reload());
  }

  async close(): Promise<void> {
    this.changes.clear();
    this.channel?.close();
  }

  /* ───────── inside ───────── */

  private entry(path: WsPath, node: Node): FileEntry {
    return node.kind === 'dir' ? { path, kind: 'dir' } : { path, kind: 'file', size: node.size, mtime: node.mtime };
  }

  private fileNode(p: WsPath): FileNode {
    const node = this.index.get(p);
    if (!node) throw notFound(p);
    if (node.kind === 'dir') throw new WorkspaceError('is_dir', p, `${p === '' ? 'The project folder' : p} is a folder, not a file.`);
    return node;
  }

  private async load(p: WsPath): Promise<Uint8Array> {
    const row = await get<FileRecord>('files', [this.id, p]);
    if (!row || row.kind !== 'file') throw notFound(p);
    return row.content ?? new Uint8Array(0);
  }

  private dirRow(path: WsPath): FileRecord {
    return { ws: this.id, path, kind: 'dir', size: 0, mtime: Date.now() };
  }

  private checkParents(p: WsPath): void {
    for (const dir of parentsOf(p)) {
      if (this.index.get(dir)?.kind === 'file') {
        throw new WorkspaceError('not_dir', dir, `${dir} is a file, so nothing can be put inside it.`);
      }
    }
  }

  /**
   * A folder that exists only because of its files would vanish with the last of them. Real folders do not,
   * so the folder gets a row of its own. Returns that folder, or null when it stays alive by itself.
   */
  private parentToKeep(leaving: WsPath, arriving: WsPath | null): WsPath | null {
    const parent = dirname(leaving);
    if (parent === '') return null;
    const node = this.index.get(parent);
    if (!node || node.kind !== 'dir' || node.explicit || node.names.size > 1) return null;
    if (arriving !== null && arriving.startsWith(`${parent}/`)) return null;
    return parent;
  }

  private store(p: WsPath, bytes: Uint8Array): Promise<void> {
    return this.mutate(p, async () => {
      if (p === '' || this.index.get(p)?.kind === 'dir') {
        throw new WorkspaceError('is_dir', p, `${p === '' ? 'The project folder' : p} is a folder, so it cannot be written as a file.`);
      }
      this.checkParents(p);
      const row: FileRecord = { ws: this.id, path: p, kind: 'file', size: bytes.byteLength, mtime: Date.now(), content: bytes };
      await this.write((t) => t.put('files', row));
      this.index.set(p, { kind: 'file', size: row.size, mtime: row.mtime });
      this.changed([p]);
    });
  }

  /** A write transaction that first makes sure the project still exists, so a stale tab cannot leave stray files. */
  private write(fn: (t: DbTx) => Promise<void>): Promise<void> {
    return tx(['files', 'meta'], 'readwrite', async (t) => {
      if ((await t.get('meta', metaKey(this.id))) === undefined) {
        this.deleted = true;
        throw new WorkspaceError('not_found', '', 'This project was deleted from this browser.');
      }
      await fn(t);
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private mutate(path: WsPath, fn: () => Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      if (this.deleted) throw new WorkspaceError('not_found', '', 'This project was deleted from this browser.');
      try {
        await fn();
      } catch (e) {
        throw storageError(e, path);
      }
    });
  }

  private async reload(): Promise<void> {
    const rows = await tx('files', 'readonly', (t) => t.indexKeys('files', 'entries', fileRange(this.id)));
    this.index = FileIndex.from(
      rows.map(({ key }) => {
        const [, path, kind, size, mtime] = key as [string, string, 'file' | 'dir', number, number];
        return { path, kind, size, mtime };
      }),
    );
    this.invalidate();
  }

  private invalidate(): void {
    this.version++;
    this.ignore = null;
    this.listing = null;
  }

  private changed(paths: WsPath[]): void {
    this.invalidate();
    this.channel?.postMessage({ paths });
    this.changes.emit(paths);
  }

  private async ignoreRules(): Promise<IgnoreMatcher> {
    if (this.ignore) return this.ignore;
    const version = this.version;
    const rules = buildIgnore(this.index.get('.gitignore')?.kind === 'file' ? await readGitignore(this) : null);
    if (version === this.version) this.ignore = rules;
    return rules;
  }

  private onOtherTab(data: unknown): void {
    if (!isRecord(data)) return;
    if (data.deleted === true) {
      this.deleted = true;
      this.index = new FileIndex();
      this.invalidate();
      this.changes.emit(['']);
      return;
    }
    const paths = Array.isArray(data.paths) ? data.paths.filter((p): p is string => typeof p === 'string') : [''];
    this.enqueue(() => this.reload()).then(
      () => this.changes.emit(paths),
      () => undefined,
    );
  }
}

export interface CreateOptions {
  kind?: 'browser' | 'github';
  detail?: string;
}

/** Makes a new in-browser project, optionally with files in it, and opens it. */
export async function createBrowserWorkspace(
  name: string,
  files?: InitialFiles,
  opts: CreateOptions = {},
): Promise<BrowserWorkspace> {
  const record: BrowserWorkspaceRecord = {
    id: newId('ws'),
    name: cleanName(name, 'Untitled project'),
    kind: opts.kind ?? 'browser',
    created: Date.now(),
    ...(opts.detail === undefined ? {} : { detail: opts.detail }),
  };
  try {
    await put('meta', record, metaKey(record.id));
  } catch (e) {
    throw storageError(e, '');
  }
  const ws = new BrowserWorkspace(record);
  if (files) {
    try {
      await ws.writeMany(entriesOf(files));
    } catch (e) {
      await ws.close();
      await deleteBrowserWorkspace(record.id).catch(() => undefined);
      throw e;
    }
  }
  return ws;
}

/** Opens a project that is stored in this browser. Throws not_found when it is gone. */
export async function openBrowserWorkspace(id: string): Promise<BrowserWorkspace> {
  const record = await get<BrowserWorkspaceRecord>('meta', metaKey(id));
  if (!record) throw new WorkspaceError('not_found', '', 'That project is no longer stored in this browser.');
  const ws = new BrowserWorkspace(record);
  await ws.rescan();
  return ws;
}

/** Deletes a project's files and its record. Its sessions and its place in the recent list are separate: see forgetWorkspace. */
export async function deleteBrowserWorkspace(id: string): Promise<void> {
  await tx(['files', 'meta'], 'readwrite', async (t) => {
    await t.del('files', fileRange(id));
    await t.del('meta', metaKey(id));
  });
  if (typeof BroadcastChannel === 'function') {
    const channel = new BroadcastChannel(channelName(id));
    channel.postMessage({ deleted: true });
    channel.close();
  }
}

/** Every project stored in this browser, newest first. */
export async function listBrowserWorkspaces(): Promise<BrowserWorkspaceRecord[]> {
  const records = await getAll<BrowserWorkspaceRecord>('meta', prefixRange('ws/'));
  return records.sort((a, b) => b.created - a.created);
}
