/**
 * Getting a whole project in and out as files: a zip archive, a folder picked with a file input or dropped on the
 * page, or a copy of a folder handle. Everything lands in a project kept in the browser.
 *
 * Archives and folder names come from outside, so every entry is checked: no path may leave the project, and an
 * import stops at 10,000 files or 200 MB so that a hostile archive cannot fill the browser.
 */
import { unzipSync, zipSync, type Zippable } from 'fflate';
import type { FileEntry, Workspace, WsPath } from '../contracts';
import { isBinaryPath, joinPath, normalizePath } from '../engine';
import { BrowserWorkspace, createBrowserWorkspace, deleteBrowserWorkspace, type CreateOptions } from './browser';
import {
  buildIgnore,
  cleanName,
  emptyReport,
  ImportError,
  mapLimit,
  noteSkipped,
  parentsOf,
  plainBytes,
  throwIfAborted,
  type ImportReport,
} from './common';

export const IMPORT_MAX_FILES = 10000;
export const IMPORT_MAX_BYTES = 200 * 1024 * 1024;
/** An export is built in memory, so it has a ceiling too. */
const EXPORT_MAX_BYTES = 400 * 1024 * 1024;
/** Files are written to the database in groups of about this size. */
const WRITE_BATCH_BYTES = 8 * 1024 * 1024;
const WRITE_BATCH_FILES = 200;

const ignoreRules = buildIgnore(null);

function isJunk(path: WsPath): boolean {
  return path === '__MACOSX' || path.startsWith('__MACOSX/') || path.endsWith('/Thumbs.db') || path === 'Thumbs.db';
}

/**
 * The clean project path of a name from an archive or a file picker, or null when it must not be used:
 * absolute paths, drive letters, anything with ".." in it.
 */
export function safeEntryPath(name: string): WsPath | null {
  const flat = name.split('\\').join('/');
  if (flat.startsWith('/') || /^[A-Za-z]:/.test(flat)) return null;
  if (flat.split('/').includes('..')) return null;
  const clean = normalizePath(flat);
  return clean.ok && clean.path !== '' ? clean.path : null;
}

/** When every path sits inside one and the same top folder, that folder's name; otherwise null. */
function singleTopFolder(paths: WsPath[]): string | null {
  let top: string | null = null;
  for (const path of paths) {
    const slash = path.indexOf('/');
    if (slash === -1) return null;
    const first = path.slice(0, slash);
    if (top === null) top = first;
    else if (top !== first) return null;
  }
  return top;
}

/** Collects files, leaves out what does not belong, and writes the rest to a new project in batches. */
class Importer {
  readonly report: ImportReport = emptyReport();
  private ws: BrowserWorkspace | null = null;
  private pending: [WsPath, Uint8Array][] = [];
  private pendingBytes = 0;
  private readonly files = new Set<WsPath>();
  private readonly dirs = new Set<WsPath>();
  private full = false;

  constructor(
    private readonly name: string,
    private readonly options: CreateOptions = {},
  ) {}

  /** Decides whether a path may come in, before its content is read. `size` is what the source says it is. */
  admit(path: WsPath, size: number): boolean {
    if (isJunk(path) || ignoreRules.ignores(path, false)) {
      noteSkipped(this.report, 'ignored', path);
      return false;
    }
    // A file cannot sit where a folder is, or inside another file.
    if (this.files.has(path) || this.dirs.has(path) || parentsOf(path).some((dir) => this.files.has(dir))) {
      noteSkipped(this.report, 'unsafe', path);
      return false;
    }
    if (this.full || this.files.size >= IMPORT_MAX_FILES || this.report.bytes + size > IMPORT_MAX_BYTES) {
      if (!this.full) {
        this.full = true;
        this.report.notes.push('The import stopped at the limit of 10,000 files or 200 MB.');
      }
      noteSkipped(this.report, 'overLimit', path);
      return false;
    }
    this.files.add(path);
    for (const dir of parentsOf(path)) this.dirs.add(dir);
    this.report.bytes += size;
    return true;
  }

  /** Gives back the room a file was promised when it turns out not to be readable. */
  drop(path: WsPath, size: number): void {
    this.files.delete(path);
    this.report.bytes -= size;
    noteSkipped(this.report, 'failed', path);
  }

  async add(path: WsPath, bytes: Uint8Array, promised: number): Promise<void> {
    this.report.bytes += bytes.byteLength - promised;
    this.report.imported++;
    this.pending.push([path, bytes]);
    this.pendingBytes += bytes.byteLength;
    if (this.pending.length >= WRITE_BATCH_FILES || this.pendingBytes >= WRITE_BATCH_BYTES) await this.flush();
  }

  private async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    this.ws ??= await createBrowserWorkspace(this.name, undefined, this.options);
    const batch = this.pending;
    this.pending = [];
    this.pendingBytes = 0;
    await this.ws.writeMany(batch);
  }

  async finish(emptyMessage: string): Promise<BrowserWorkspace> {
    if (this.report.imported === 0) throw new ImportError('empty', emptyMessage);
    await this.flush();
    const ws = this.ws as BrowserWorkspace;
    ws.importReport = this.report;
    return ws;
  }

  /** Removes the half-made project after a failure. */
  async abandon(): Promise<void> {
    if (!this.ws) return;
    await this.ws.close();
    await deleteBrowserWorkspace(this.ws.id).catch(() => undefined);
  }
}

async function runImport(importer: Importer, emptyMessage: string, fill: () => Promise<void>): Promise<BrowserWorkspace> {
  try {
    await fill();
    return await importer.finish(emptyMessage);
  } catch (e) {
    await importer.abandon();
    throw e;
  }
}

/* ───────── zip in ───────── */

/** Unpacks a zip archive into a new in-browser project. A single top-level folder is dropped. */
export async function importZip(source: Blob | Uint8Array, name: string): Promise<BrowserWorkspace> {
  const data = source instanceof Uint8Array ? source : new Uint8Array(await source.arrayBuffer());
  const importer = new Importer(cleanName(name.replace(/\.zip$/i, ''), 'Imported project'));
  const report = importer.report;

  // First pass: names only, to see whether everything sits in one top folder. Nothing is unpacked.
  const names: string[] = [];
  try {
    unzipSync(data, {
      filter: (file) => {
        names.push(file.name);
        return false;
      },
    });
  } catch {
    throw new ImportError('bad_zip', 'That file could not be read as a zip archive.');
  }
  const usable: WsPath[] = [];
  for (const entry of names) {
    const path = safeEntryPath(entry);
    if (path !== null && !entry.endsWith('/') && !isJunk(path) && !path.endsWith('.DS_Store')) usable.push(path);
  }
  const top = singleTopFolder(usable);
  // Only junk can sit outside the one top folder; it keeps its path and is dropped as junk further down.
  const strip = (path: WsPath): WsPath => (top !== null && path.startsWith(`${top}/`) ? path.slice(top.length + 1) : path);

  // Second pass: unpack what is allowed in. fflate never writes more than the size an entry declares,
  // so adding up the declared sizes before unpacking is a real ceiling on memory.
  const wanted = new Map<string, { path: WsPath; size: number }>();
  let unpacked: Record<string, Uint8Array>;
  try {
    unpacked = unzipSync(data, {
      filter: (file) => {
        if (file.name.endsWith('/')) return false;
        const whole = safeEntryPath(file.name);
        // 0xA000 in the Unix mode marks a link, which would point somewhere we will not follow.
        const isLink = ((file.attrs >>> 16) & 0xf000) === 0xa000;
        const path = whole === null || isLink ? null : strip(whole);
        if (path === null || path === '') {
          noteSkipped(report, 'unsafe', file.name.slice(0, 200));
          return false;
        }
        // 0 is stored, 8 is deflate. Anything else cannot be unpacked here.
        if (file.compression !== 0 && file.compression !== 8) {
          noteSkipped(report, 'failed', path);
          return false;
        }
        if (wanted.has(file.name) || !importer.admit(path, file.originalSize)) return false;
        wanted.set(file.name, { path, size: file.originalSize });
        return true;
      },
    });
  } catch {
    throw new ImportError('bad_zip', 'That zip archive is damaged or uses a kind of compression that cannot be read here.');
  }

  return runImport(importer, 'That zip archive has no files that can be imported.', async () => {
    for (const [entry, info] of wanted) {
      const bytes = unpacked[entry];
      if (bytes) await importer.add(info.path, bytes, info.size);
      else importer.drop(info.path, info.size);
    }
  });
}

/* ───────── folders in ───────── */

export type PickedFile = File | { file: File; path: string };

/**
 * Imports a folder chosen with `<input type="file" webkitdirectory>` (each File carries webkitRelativePath),
 * or files gathered from a drop (pass `{ file, path }` when the path is known another way).
 */
export async function importFileList(files: PickedFile[], name?: string): Promise<BrowserWorkspace> {
  const items: { file: File; path: WsPath | null; raw: string }[] = files.map((item) => {
    const file = item instanceof File ? item : item.file;
    const raw = item instanceof File ? item.webkitRelativePath || item.name : item.path;
    return { file, raw, path: safeEntryPath(raw) };
  });
  const top = singleTopFolder(items.flatMap((i) => (i.path === null ? [] : [i.path])));
  const importer = new Importer(cleanName(name ?? top ?? '', 'Imported files'));
  return runImport(importer, 'None of those files can be imported.', async () => {
    for (const item of items) {
      const path = item.path !== null && top !== null && item.path.startsWith(`${top}/`) ? item.path.slice(top.length + 1) : item.path;
      if (path === null || path === '') {
        noteSkipped(importer.report, 'unsafe', item.raw.slice(0, 200));
        continue;
      }
      if (!importer.admit(path, item.file.size)) continue;
      try {
        await importer.add(path, new Uint8Array(await item.file.arrayBuffer()), item.file.size);
      } catch {
        importer.drop(path, item.file.size);
      }
    }
  });
}

/** Copies a folder handle into a new in-browser project, for when the user wants a copy and not the folder itself. */
export async function importDirectoryHandle(
  handle: FileSystemDirectoryHandle,
  name?: string,
  opts: { signal?: AbortSignal } = {},
): Promise<BrowserWorkspace> {
  const importer = new Importer(cleanName(name ?? handle.name, 'Imported folder'));
  const walk = async (dir: FileSystemDirectoryHandle, prefix: WsPath): Promise<void> => {
    for await (const [childName, child] of dir.entries()) {
      throwIfAborted(opts.signal);
      const path = safeEntryPath(joinPath(prefix, childName));
      if (path === null) {
        noteSkipped(importer.report, 'unsafe', childName.slice(0, 200));
        continue;
      }
      if (child.kind === 'directory') {
        // Skipped here, not file by file: an ignored folder can hold a hundred thousand files.
        if (isJunk(path) || ignoreRules.ignores(path, true)) noteSkipped(importer.report, 'ignored', path);
        else await walk(child, path);
        continue;
      }
      let file: File;
      try {
        file = await child.getFile();
      } catch {
        noteSkipped(importer.report, 'failed', path);
        continue;
      }
      if (!importer.admit(path, file.size)) continue;
      try {
        await importer.add(path, new Uint8Array(await file.arrayBuffer()), file.size);
      } catch {
        importer.drop(path, file.size);
      }
    }
  };
  return runImport(importer, 'That folder has no files that can be imported.', () => walk(handle, ''));
}

/* ───────── zip out ───────── */

export interface ExportOptions {
  /** also pack what tree() hides: node_modules, build output, files named in .gitignore */
  includeIgnored?: boolean;
  signal?: AbortSignal;
}

async function everyFile(ws: Workspace, signal: AbortSignal | undefined): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  const walk = async (dir: WsPath): Promise<void> => {
    throwIfAborted(signal);
    for (const entry of await ws.list(dir)) {
      if (entry.kind === 'dir') await walk(entry.path);
      else out.push(entry);
    }
  };
  await walk('');
  return out;
}

/** Packs the project into a zip archive, inside one folder named after the project. */
export async function exportZip(ws: Workspace, opts: ExportOptions = {}): Promise<Uint8Array> {
  const files = opts.includeIgnored === true ? await everyFile(ws, opts.signal) : await ws.tree(opts.signal ? { signal: opts.signal } : {});
  const folder = cleanName(ws.name, 'project').replace(/[\\/:*?"<>|]+/g, '-');
  let total = 0;
  const packed = await mapLimit(files, 8, async (entry) => {
    throwIfAborted(opts.signal);
    const bytes = await ws.readBytes(entry.path);
    total += bytes.byteLength;
    if (total > EXPORT_MAX_BYTES) throw new ImportError('too_big', 'This project is too large to pack in the browser. Leave out large files, or copy the folder directly.');
    return bytes;
  });
  const archive: Zippable = {};
  files.forEach((entry, i) => {
    // The zip format cannot hold a date before 1980.
    const mtime = entry.mtime !== undefined && entry.mtime > 315_600_000_000 ? entry.mtime : Date.now();
    // Already-compressed kinds of file are stored as they are: squeezing them again only costs time.
    archive[`${folder}/${entry.path}`] = [packed[i] as Uint8Array, { mtime, level: isBinaryPath(entry.path) ? 0 : 6 }];
  });
  return zipSync(archive);
}

/** The same archive as a Blob, ready for a download link. */
export async function exportZipBlob(ws: Workspace, opts: ExportOptions = {}): Promise<Blob> {
  return new Blob([plainBytes(await exportZip(ws, opts))], { type: 'application/zip' });
}
