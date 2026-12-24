/** A workspace that lives in a Map, for the runtime's own tests. Only what the runtime uses is filled in properly. */
import { WorkspaceError, type FileEntry, type Workspace, type WsPath } from '../../contracts';
import { DEFAULT_IGNORES, IgnoreMatcher, looksBinary, normalizePath } from '../../engine';

function clean(path: WsPath): WsPath {
  const result = normalizePath(path);
  if (!result.ok) throw new WorkspaceError('bad_path', path);
  return result.path;
}

export class MemoryWorkspace implements Workspace {
  readonly id = 'memory';
  readonly name = 'Memory';
  readonly kind = 'browser' as const;
  readonly caps = { write: true, shell: false, watch: false };
  readonly files = new Map<WsPath, Uint8Array>();
  /** every path that was read, in order */
  readonly reads: WsPath[] = [];

  constructor(files: Record<WsPath, string | Uint8Array> = {}) {
    for (const [path, content] of Object.entries(files)) this.files.set(path, typeof content === 'string' ? new TextEncoder().encode(content) : content);
  }

  private isDir(path: WsPath): boolean {
    if (path === '') return true;
    for (const key of this.files.keys()) if (key.startsWith(`${path}/`)) return true;
    return false;
  }

  async list(dir: WsPath): Promise<FileEntry[]> {
    const d = clean(dir);
    const prefix = d === '' ? '' : `${d}/`;
    const out = new Map<string, FileEntry>();
    for (const [key, bytes] of this.files) {
      if (!key.startsWith(prefix)) continue;
      const name = key.slice(prefix.length).split('/')[0] as string;
      const path = prefix + name;
      out.set(path, path === key ? { path, kind: 'file', size: bytes.length } : { path, kind: 'dir' });
    }
    return [...out.values()].sort((a, b) => (a.kind === b.kind ? (a.path < b.path ? -1 : 1) : a.kind === 'dir' ? -1 : 1));
  }

  async tree(): Promise<FileEntry[]> {
    const gitignore = this.files.get('.gitignore');
    const ignore = new IgnoreMatcher(gitignore ? [...DEFAULT_IGNORES, new TextDecoder().decode(gitignore)] : DEFAULT_IGNORES);
    return [...this.files.entries()]
      .filter(([path]) => !ignore.ignores(path, false))
      .map(([path, bytes]): FileEntry => ({ path, kind: 'file', size: bytes.length }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async stat(path: WsPath): Promise<FileEntry | null> {
    const p = clean(path);
    const bytes = this.files.get(p);
    if (bytes) return { path: p, kind: 'file', size: bytes.length };
    return this.isDir(p) ? { path: p, kind: 'dir' } : null;
  }

  async readBytes(path: WsPath): Promise<Uint8Array> {
    const p = clean(path);
    this.reads.push(p);
    const bytes = this.files.get(p);
    if (!bytes) throw new WorkspaceError(this.isDir(p) ? 'is_dir' : 'not_found', p);
    return bytes;
  }

  async readText(path: WsPath): Promise<string> {
    const bytes = await this.readBytes(path);
    if (bytes.length > 2 * 1024 * 1024) throw new WorkspaceError('too_large', path);
    if (looksBinary(bytes)) throw new WorkspaceError('binary', path);
    return new TextDecoder().decode(bytes);
  }

  async writeText(path: WsPath, content: string): Promise<void> {
    this.files.set(clean(path), new TextEncoder().encode(content));
  }

  async writeBytes(path: WsPath, data: Uint8Array): Promise<void> {
    this.files.set(clean(path), data);
  }

  async mkdir(): Promise<void> {}

  async remove(path: WsPath): Promise<void> {
    const p = clean(path);
    for (const key of [...this.files.keys()]) if (key === p || key.startsWith(`${p}/`)) this.files.delete(key);
  }

  async rename(from: WsPath, to: WsPath): Promise<void> {
    const bytes = this.files.get(clean(from));
    if (!bytes) throw new WorkspaceError('not_found', from);
    this.files.delete(clean(from));
    this.files.set(clean(to), bytes);
  }

  onChange(): () => void {
    return () => undefined;
  }

  async close(): Promise<void> {}
}
