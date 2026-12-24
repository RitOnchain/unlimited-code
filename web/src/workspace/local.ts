/**
 * A folder on the user's computer, through the File System Access API. Only desktop Chromium browsers have it;
 * everywhere else the app offers a copy in the browser instead (see zip.ts).
 *
 * Everything is reached by walking down from the picked folder one name at a time, and every path is cleaned by
 * the engine first, so nothing outside that folder can be touched.
 */
import { WorkspaceError, type FileEntry, type Workspace, type WorkspaceCaps, type WsPath } from '../contracts';
import { basename, dirname, joinPath } from '../engine';
import {
  buildIgnore,
  ChangeEmitter,
  cleanPath,
  compareText,
  decodeText,
  DEFAULT_TREE_MAX,
  encodeText,
  isAbort,
  mapLimit,
  MAX_TEXT_BYTES,
  newId,
  notFound,
  plainBytes,
  readGitignore,
  sortListing,
  throwIfAborted,
  tooLarge,
} from './common';
import { del, get, getAll, put } from './db';

/* Parts of the API that the TypeScript DOM library does not describe yet. */
interface PermissionAsk {
  mode: 'read' | 'readwrite';
}
type DirHandle = FileSystemDirectoryHandle & {
  queryPermission?(ask: PermissionAsk): Promise<PermissionState>;
  requestPermission?(ask: PermissionAsk): Promise<PermissionState>;
};
type FileHandle = FileSystemFileHandle & {
  move?(...to: [name: string] | [parent: FileSystemDirectoryHandle, name: string]): Promise<void>;
};
interface PickerHost {
  showDirectoryPicker?(options?: { mode?: 'read' | 'readwrite'; id?: string }): Promise<FileSystemDirectoryHandle>;
}

/** What is kept in the "handles" store so a folder can be opened again on the next visit. */
interface SavedFolder {
  id: string;
  handle: FileSystemDirectoryHandle;
  name: string;
  saved: number;
}

const NO_ACCESS = 'The browser no longer has permission for this folder. Open the folder again to allow it.';

function domName(e: unknown): string {
  return e instanceof Error ? e.name : '';
}

function fsError(e: unknown, path: WsPath, wanted: 'file' | 'dir'): WorkspaceError {
  if (e instanceof WorkspaceError) return e;
  switch (domName(e)) {
    case 'NotFoundError':
      return notFound(path);
    case 'TypeMismatchError':
      return wanted === 'file'
        ? new WorkspaceError('is_dir', path, `${path} is a folder, not a file.`)
        : new WorkspaceError('not_dir', path, `${path} is a file, not a folder.`);
    case 'NotAllowedError':
    case 'SecurityError':
      return new WorkspaceError('denied', path, NO_ACCESS);
    case 'NoModificationAllowedError':
      return new WorkspaceError('denied', path, `${path} is locked or read-only.`);
    case 'QuotaExceededError':
      return new WorkspaceError('io', path, 'The disk is full.');
    case 'TypeError':
      return new WorkspaceError('bad_path', path, `"${basename(path)}" is not a name this computer allows.`);
    default:
      return new WorkspaceError('io', path, `${path === '' ? 'The folder' : path} could not be read or changed. Try again.`);
  }
}

export class LocalWorkspace implements Workspace {
  readonly id: string;
  readonly name: string;
  readonly kind = 'local' as const;
  /** Changes made by other programs are not noticed: call rescan() and tree() to refresh. */
  readonly caps: WorkspaceCaps = { write: true, shell: false, watch: false };

  private readonly root: FileSystemDirectoryHandle;
  private readonly dirs = new Map<WsPath, FileSystemDirectoryHandle>();
  private readonly changes = new ChangeEmitter();

  constructor(id: string, root: FileSystemDirectoryHandle) {
    this.id = id;
    this.name = root.name;
    this.root = root;
  }

  /* ───────── reading ───────── */

  async list(dir: WsPath): Promise<FileEntry[]> {
    const d = cleanPath(dir);
    const out: FileEntry[] = [];
    const files: [WsPath, FileSystemFileHandle][] = [];
    await this.inDir(d, false, async (handle) => {
      out.length = 0;
      files.length = 0;
      for await (const [name, child] of handle.entries()) {
        const path = joinPath(d, name);
        if (child.kind === 'directory') {
          this.dirs.set(path, child);
          out.push({ path, kind: 'dir' });
        } else {
          files.push([path, child]);
        }
      }
    });
    await mapLimit(files, 16, async ([path, handle]) => {
      try {
        const file = await handle.getFile();
        out.push({ path, kind: 'file', size: file.size, mtime: file.lastModified });
      } catch {
        // It went away between the listing and now, or cannot be read. Still show that it is there.
        out.push({ path, kind: 'file' });
      }
    });
    return sortListing(out);
  }

  /**
   * Walks the folder in path order and stops at `max`, so a huge folder opened by mistake costs little.
   * Sizes are left out: asking for them would mean opening every file.
   */
  async tree(opts: { signal?: AbortSignal; max?: number } = {}): Promise<FileEntry[]> {
    const max = opts.max ?? DEFAULT_TREE_MAX;
    throwIfAborted(opts.signal);
    const ignore = buildIgnore(await readGitignore(this));
    const out: FileEntry[] = [];
    const walk = async (dir: WsPath, handle: FileSystemDirectoryHandle): Promise<void> => {
      const children: { key: string; path: WsPath; handle: FileSystemDirectoryHandle | null }[] = [];
      for await (const [name, child] of handle.entries()) {
        const path = joinPath(dir, name);
        const isDir = child.kind === 'directory';
        if (ignore.ignores(path, isDir)) continue;
        // A folder sorts where its contents will: by "name/".
        children.push({ key: isDir ? `${name}/` : name, path, handle: isDir ? child : null });
      }
      throwIfAborted(opts.signal);
      children.sort((a, b) => compareText(a.key, b.key));
      for (const child of children) {
        if (out.length >= max) return;
        if (child.handle === null) {
          out.push({ path: child.path, kind: 'file' });
        } else {
          this.dirs.set(child.path, child.handle);
          await walk(child.path, child.handle);
        }
      }
    };
    try {
      await walk('', this.root);
    } catch (e) {
      if (isAbort(e)) throw e;
      throw fsError(e, '', 'dir');
    }
    return out;
  }

  async stat(path: WsPath): Promise<FileEntry | null> {
    const p = cleanPath(path);
    if (p === '') return { path: '', kind: 'dir' };
    try {
      const file = await (await this.fileHandle(p)).getFile();
      return { path: p, kind: 'file', size: file.size, mtime: file.lastModified };
    } catch (e) {
      const err = fsError(e, p, 'file');
      if (err.code === 'is_dir') return { path: p, kind: 'dir' };
      if (err.code === 'not_found' || err.code === 'not_dir') return null;
      throw err;
    }
  }

  async readText(path: WsPath): Promise<string> {
    const p = cleanPath(path);
    const file = await this.file(p);
    if (file.size > MAX_TEXT_BYTES) throw tooLarge(p);
    return decodeText(p, await this.bytesOf(file, p));
  }

  async readBytes(path: WsPath): Promise<Uint8Array> {
    const p = cleanPath(path);
    return this.bytesOf(await this.file(p), p);
  }

  /* ───────── writing ───────── */

  writeText(path: WsPath, content: string): Promise<void> {
    return this.writeBytes(path, encodeText(content));
  }

  async writeBytes(path: WsPath, data: Uint8Array): Promise<void> {
    const p = cleanPath(path);
    if (p === '') throw new WorkspaceError('is_dir', '', 'The project folder cannot be written as a file.');
    try {
      const handle = await this.fileHandle(p, true);
      await this.fill(handle, plainBytes(data));
    } catch (e) {
      throw fsError(e, p, 'file');
    }
    this.changes.emit([p]);
  }

  async mkdir(path: WsPath): Promise<void> {
    const p = cleanPath(path);
    if (p === '') return;
    const existing = await this.stat(p);
    if (existing?.kind === 'dir') return;
    if (existing) throw new WorkspaceError('exists', p, `${p} is a file, so a folder cannot take that name.`);
    await this.dir(p, true);
    this.changes.emit([p]);
  }

  async remove(path: WsPath): Promise<void> {
    const p = cleanPath(path);
    if (p === '') throw new WorkspaceError('denied', '', 'The project folder itself cannot be removed.');
    try {
      await this.inDir(dirname(p), false, (parent) => parent.removeEntry(basename(p), { recursive: true }));
    } catch (e) {
      throw fsError(e, p, 'dir');
    }
    this.forget(p);
    this.changes.emit([p]);
  }

  async rename(from: WsPath, to: WsPath): Promise<void> {
    const a = cleanPath(from);
    const b = cleanPath(to);
    if (a === '') throw new WorkspaceError('denied', '', 'The project folder itself cannot be renamed here.');
    if (b === '') throw new WorkspaceError('bad_path', String(to), 'Give the new name.');
    if (a === b) return;
    if (b.startsWith(`${a}/`)) throw new WorkspaceError('bad_path', b, 'A folder cannot be moved into itself.');
    const source = await this.stat(a);
    if (!source) throw notFound(a);
    try {
      const sameEntry = await this.sameEntry(a, b, source.kind);
      if (sameEntry === false) throw new WorkspaceError('exists', b, `${b} already exists.`);
      if (source.kind === 'file') await this.moveFile(a, b, sameEntry === true);
      else await this.moveDir(a, b, sameEntry === true);
    } catch (e) {
      throw fsError(e, a, source.kind);
    }
    this.forget(a);
    this.changes.emit([a, b]);
  }

  /* ───────── the rest of the contract ───────── */

  onChange(listener: (paths: WsPath[]) => void): () => void {
    return this.changes.on(listener);
  }

  /** Forgets what was learned about the folder, so the next call sees changes made by other programs. */
  async rescan(): Promise<void> {
    this.dirs.clear();
  }

  async close(): Promise<void> {
    this.changes.clear();
    this.dirs.clear();
  }

  /* ───────── inside ───────── */

  private forget(path: WsPath): void {
    for (const key of [...this.dirs.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this.dirs.delete(key);
    }
  }

  private async dir(path: WsPath, create = false): Promise<FileSystemDirectoryHandle> {
    if (path === '') return this.root;
    const cached = this.dirs.get(path);
    if (cached) return cached;
    const parent = await this.dir(dirname(path), create);
    try {
      const handle = await parent.getDirectoryHandle(basename(path), { create });
      this.dirs.set(path, handle);
      return handle;
    } catch (e) {
      throw fsError(e, path, 'dir');
    }
  }

  /** Runs `op` on a folder. A remembered handle can be stale (the folder was replaced by another program): then look it up again, once. */
  private async inDir<T>(path: WsPath, create: boolean, op: (dir: FileSystemDirectoryHandle) => Promise<T>): Promise<T> {
    const remembered = path !== '' && this.dirs.has(path);
    try {
      return await op(await this.dir(path, create));
    } catch (e) {
      if (!remembered || domName(e) !== 'NotFoundError') throw e;
      this.forget(path);
      return op(await this.dir(path, create));
    }
  }

  private fileHandle(p: WsPath, create = false): Promise<FileHandle> {
    return this.inDir(dirname(p), create, (parent) => parent.getFileHandle(basename(p), { create }));
  }

  private async file(p: WsPath): Promise<File> {
    if (p === '') throw new WorkspaceError('is_dir', '', 'The project folder is a folder, not a file.');
    try {
      return await (await this.fileHandle(p)).getFile();
    } catch (e) {
      throw fsError(e, p, 'file');
    }
  }

  private async bytesOf(file: File, p: WsPath): Promise<Uint8Array> {
    try {
      return new Uint8Array(await file.arrayBuffer());
    } catch (e) {
      throw fsError(e, p, 'file');
    }
  }

  private async fill(handle: FileSystemFileHandle, data: Uint8Array<ArrayBuffer> | Blob): Promise<void> {
    const writable = await handle.createWritable();
    try {
      await writable.write(data);
      await writable.close();
    } catch (e) {
      await writable.abort().catch(() => undefined);
      throw e;
    }
  }

  /**
   * null: nothing is at `b`. false: something else is there. true: `b` is the very same entry as `a`, which happens
   * on disks that ignore capital letters when only the case of the name changes.
   */
  private async sameEntry(a: WsPath, b: WsPath, kind: 'file' | 'dir'): Promise<boolean | null> {
    const target = await this.stat(b);
    if (!target) return null;
    if (target.kind !== kind) return false;
    const [x, y] = kind === 'file' ? [await this.fileHandle(a), await this.fileHandle(b)] : [await this.dir(a), await this.dir(b)];
    return x.isSameEntry(y);
  }

  private async moveFile(a: WsPath, b: WsPath, caseOnly: boolean): Promise<void> {
    const handle = await this.fileHandle(a);
    if (typeof handle.move === 'function') {
      try {
        if (dirname(a) === dirname(b)) await handle.move(basename(b));
        else await handle.move(await this.dir(dirname(b), true), basename(b));
        return;
      } catch (e) {
        // Not every browser can move files outside its private storage. Copy instead, unless that would be unsafe.
        if (caseOnly) throw e;
      }
    }
    // Copying onto itself and then deleting the original would delete the only copy.
    if (caseOnly) throw new WorkspaceError('exists', b, 'This browser cannot change only the capital letters of a name. Pick a different name first.');
    await this.copyFile(handle, b);
    await this.inDir(dirname(a), false, (parent) => parent.removeEntry(basename(a)));
  }

  private async copyFile(source: FileSystemFileHandle, to: WsPath): Promise<void> {
    await this.fill(await this.fileHandle(to, true), await source.getFile());
  }

  private async moveDir(a: WsPath, b: WsPath, caseOnly: boolean): Promise<void> {
    if (caseOnly) throw new WorkspaceError('exists', b, 'This browser cannot change only the capital letters of a folder name. Pick a different name first.');
    const copy = async (from: FileSystemDirectoryHandle, to: WsPath): Promise<void> => {
      await this.dir(to, true);
      for await (const [name, child] of from.entries()) {
        if (child.kind === 'directory') await copy(child, joinPath(to, name));
        else await this.copyFile(child, joinPath(to, name));
      }
    };
    try {
      await copy(await this.dir(a), b);
    } catch (e) {
      // Leave no half-made copy behind; the original is untouched.
      this.forget(b);
      await this.inDir(dirname(b), false, (parent) => parent.removeEntry(basename(b), { recursive: true })).catch(() => undefined);
      throw e;
    }
    await this.inDir(dirname(a), false, (parent) => parent.removeEntry(basename(a), { recursive: true }));
  }
}

/** True when this browser can open a folder in place (desktop Chrome, Edge and other Chromium browsers). */
export function isLocalSupported(): boolean {
  return typeof (globalThis as PickerHost).showDirectoryPicker === 'function';
}

/**
 * Wraps a folder handle as a workspace and remembers it for the next visit. A folder that was opened before
 * keeps its id, so its saved conversations are found again.
 */
export async function openLocalFolder(handle: FileSystemDirectoryHandle): Promise<LocalWorkspace> {
  let id: string | null = null;
  try {
    for (const saved of await getAll<SavedFolder>('handles')) {
      if (await saved.handle.isSameEntry(handle).catch(() => false)) {
        id = saved.id;
        break;
      }
    }
  } catch {
    // Remembering is a convenience. The folder still opens when the store cannot be read.
  }
  id ??= newId('local');
  const record: SavedFolder = { id, handle, name: handle.name, saved: Date.now() };
  await put('handles', record, id).catch(() => undefined);
  return new LocalWorkspace(id, handle);
}

/**
 * Shows the browser's folder picker. Must be called from a click or tap. Resolves to null when the user closes
 * the picker without choosing.
 */
export async function pickLocalFolder(): Promise<LocalWorkspace | null> {
  const host = globalThis as PickerHost;
  if (typeof host.showDirectoryPicker !== 'function') {
    throw new WorkspaceError('denied', '', 'This browser cannot open a folder in place. Use Chrome or Edge on a computer, or import the folder as a copy.');
  }
  let handle: FileSystemDirectoryHandle;
  try {
    handle = await host.showDirectoryPicker({ mode: 'readwrite', id: 'project' });
  } catch (e) {
    if (isAbort(e)) return null;
    throw new WorkspaceError('denied', '', 'The browser did not open the folder picker. Click the button again.');
  }
  return openLocalFolder(handle);
}

export type ReopenResult =
  | { status: 'ready'; workspace: LocalWorkspace }
  /** The browser wants a click first: call reopenLocalFolder(id) again from a click or tap handler. */
  | { status: 'needs_click'; name: string }
  /** The user answered no to the permission question. */
  | { status: 'denied'; name: string }
  /** The folder was moved or deleted since it was saved. */
  | { status: 'gone'; name: string }
  /** Nothing is saved under that id: site data was cleared, or it was saved in another browser. */
  | { status: 'missing' };

/** Opens a folder that was picked on an earlier visit, asking for permission again when the browser wants that. */
export async function reopenLocalFolder(id: string): Promise<ReopenResult> {
  const saved = await get<SavedFolder>('handles', id);
  if (!saved) return { status: 'missing' };
  const handle: DirHandle = saved.handle;
  const ask: PermissionAsk = { mode: 'readwrite' };
  let state: PermissionState = 'granted';
  try {
    if (handle.queryPermission) state = await handle.queryPermission(ask);
    if (state !== 'granted' && handle.requestPermission) state = await handle.requestPermission(ask);
  } catch {
    // Asking outside a click is refused by the browser.
    return { status: 'needs_click', name: saved.name };
  }
  if (state === 'denied') return { status: 'denied', name: saved.name };
  if (state !== 'granted') return { status: 'needs_click', name: saved.name };
  try {
    // Reading the first entry proves the folder is still where it was.
    await handle.keys().next();
  } catch (e) {
    if (domName(e) === 'NotFoundError') return { status: 'gone', name: saved.name };
  }
  return { status: 'ready', workspace: new LocalWorkspace(id, handle) };
}

/** Stops remembering a folder. The folder itself is not touched. */
export async function forgetLocalFolder(id: string): Promise<void> {
  await del('handles', id);
}
