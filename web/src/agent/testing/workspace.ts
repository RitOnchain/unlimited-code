/** An in-memory workspace for the agent's tests. It follows the Workspace contract, errors included. */
import { DEFAULT_IGNORES, IgnoreMatcher, dirname, isBinaryPath } from '../../engine';
import { WorkspaceError } from '../../contracts';
import type { ExecChunk, FileEntry, Workspace, WorkspaceCaps, WorkspaceKind, WsPath } from '../../contracts';

export type FileMap = Record<string, string | Uint8Array>;
export type Shell = (command: string, opts: { timeoutMs?: number; signal?: AbortSignal }) => ExecChunk[] | AsyncIterable<ExecChunk>;

const TOO_LARGE = 2 * 1024 * 1024;

export class MemoryWorkspace implements Workspace {
  readonly id: string;
  readonly name: string;
  readonly kind: WorkspaceKind;
  readonly caps: WorkspaceCaps;
  readonly exec?: Workspace['exec'];
  /** every path written, removed or renamed through this object, in order */
  readonly log: string[] = [];
  /** paths that fail to write, to test what happens when the file system says no */
  readonly broken = new Set<WsPath>();
  private readonly files = new Map<WsPath, string | Uint8Array>();
  private readonly dirs = new Set<WsPath>(['']);
  private readonly listeners = new Set<(paths: WsPath[]) => void>();
  private readonly ignore = new IgnoreMatcher([DEFAULT_IGNORES.join('\n')]);

  constructor(files: FileMap = {}, opts: { id?: string; name?: string; kind?: WorkspaceKind; caps?: Partial<WorkspaceCaps>; shell?: Shell } = {}) {
    this.id = opts.id ?? 'ws-test';
    this.name = opts.name ?? 'demo';
    this.kind = opts.kind ?? 'browser';
    this.caps = { write: true, shell: opts.shell !== undefined, watch: false, ...opts.caps };
    for (const [path, content] of Object.entries(files)) this.set(path, content);
    const shell = opts.shell;
    if (shell) {
      this.exec = async function* (command, o = {}) {
        yield* shell(command, o);
      };
    }
  }

  /** Puts a file in place without telling the listeners, as if it had always been there. */
  set(path: WsPath, content: string | Uint8Array): void {
    for (let d = dirname(path); ; d = dirname(d)) {
      this.dirs.add(d);
      if (d === '') break;
    }
    this.files.set(path, content);
  }

  mkdirSync(path: WsPath): void {
    for (let d = path; ; d = dirname(d)) {
      this.dirs.add(d);
      if (d === '') break;
    }
  }

  /** The text of a file, or undefined when there is none. */
  text(path: WsPath): string | undefined {
    const c = this.files.get(path);
    return typeof c === 'string' ? c : undefined;
  }

  has(path: WsPath): boolean {
    return this.files.has(path);
  }

  paths(): WsPath[] {
    return [...this.files.keys()].sort();
  }

  private changed(paths: WsPath[]): void {
    for (const listener of this.listeners) listener(paths);
  }

  async list(dir: WsPath): Promise<FileEntry[]> {
    if (this.files.has(dir)) throw new WorkspaceError('not_dir', dir);
    if (!this.dirs.has(dir)) throw new WorkspaceError('not_found', dir);
    const folders: FileEntry[] = [];
    const files: FileEntry[] = [];
    for (const d of this.dirs) if (d !== '' && dirname(d) === dir) folders.push({ path: d, kind: 'dir' });
    for (const [path, content] of this.files) if (dirname(path) === dir) files.push({ path, kind: 'file', size: content.length });
    const byName = (a: FileEntry, b: FileEntry): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return [...folders.sort(byName), ...files.sort(byName)];
  }

  async tree(opts: { signal?: AbortSignal; max?: number } = {}): Promise<FileEntry[]> {
    const out: FileEntry[] = [];
    for (const path of this.paths()) {
      if (this.ignore.ignores(path, false)) continue;
      out.push({ path, kind: 'file', size: this.files.get(path)!.length });
      if (out.length >= (opts.max ?? 20000)) break;
    }
    return out;
  }

  async stat(path: WsPath): Promise<FileEntry | null> {
    const content = this.files.get(path);
    if (content !== undefined) return { path, kind: 'file', size: content.length };
    return this.dirs.has(path) ? { path, kind: 'dir' } : null;
  }

  async readText(path: WsPath): Promise<string> {
    if (this.dirs.has(path)) throw new WorkspaceError('is_dir', path);
    const content = this.files.get(path);
    if (content === undefined) throw new WorkspaceError('not_found', path);
    if (typeof content !== 'string' || isBinaryPath(path)) throw new WorkspaceError('binary', path);
    if (content.length > TOO_LARGE) throw new WorkspaceError('too_large', path);
    return content;
  }

  async readBytes(path: WsPath): Promise<Uint8Array> {
    const content = this.files.get(path);
    if (content === undefined) throw new WorkspaceError(this.dirs.has(path) ? 'is_dir' : 'not_found', path);
    return typeof content === 'string' ? new TextEncoder().encode(content) : content;
  }

  async writeText(path: WsPath, content: string): Promise<void> {
    if (!this.caps.write) throw new WorkspaceError('read_only', path);
    if (this.broken.has(path)) throw new WorkspaceError('io', path, 'disk full');
    if (this.dirs.has(path)) throw new WorkspaceError('is_dir', path);
    this.set(path, content);
    this.log.push(`write ${path}`);
    this.changed([path]);
  }

  async writeBytes(path: WsPath, data: Uint8Array): Promise<void> {
    if (!this.caps.write) throw new WorkspaceError('read_only', path);
    this.set(path, data);
    this.log.push(`write ${path}`);
    this.changed([path]);
  }

  async mkdir(path: WsPath): Promise<void> {
    if (!this.caps.write) throw new WorkspaceError('read_only', path);
    this.mkdirSync(path);
  }

  async remove(path: WsPath): Promise<void> {
    if (!this.caps.write) throw new WorkspaceError('read_only', path);
    if (this.files.delete(path)) {
      this.log.push(`remove ${path}`);
      this.changed([path]);
      return;
    }
    if (path === '' || !this.dirs.has(path)) throw new WorkspaceError('not_found', path);
    const gone: WsPath[] = [];
    for (const f of [...this.files.keys()]) {
      if (f.startsWith(`${path}/`)) {
        this.files.delete(f);
        gone.push(f);
      }
    }
    for (const d of [...this.dirs]) if (d === path || d.startsWith(`${path}/`)) this.dirs.delete(d);
    this.log.push(`remove ${path}`);
    this.changed([path, ...gone]);
  }

  async rename(from: WsPath, to: WsPath): Promise<void> {
    if (!this.caps.write) throw new WorkspaceError('read_only', from);
    if (this.files.has(to) || this.dirs.has(to)) throw new WorkspaceError('exists', to);
    const content = this.files.get(from);
    if (content === undefined) throw new WorkspaceError('not_found', from);
    this.files.delete(from);
    this.set(to, content);
    this.log.push(`rename ${from} ${to}`);
    this.changed([from, to]);
  }

  onChange(listener: (paths: WsPath[]) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}
