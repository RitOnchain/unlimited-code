/**
 * The project folder of a self-hosted bridge, over the HTTP API in docs/BRIDGE_API.md.
 * The page is served by the bridge itself, so these are same-origin calls. The token goes in a header on every
 * call and never in a URL.
 */
import {
  APP_NAME,
  WorkspaceError,
  type ExecChunk,
  type FileEntry,
  type Workspace,
  type WorkspaceCaps,
  type WorkspaceErrorCode,
  type WsPath,
} from '../contracts';
import { joinPath, normalizePath } from '../engine';
import {
  buildIgnore,
  ChangeEmitter,
  cleanPath,
  decodeText,
  DEFAULT_TREE_MAX,
  encodeText,
  isAbort,
  plainBytes,
  readGitignore,
  sortByPath,
  sortListing,
  throwIfAborted,
} from './common';

export interface BridgeInfo {
  server: 'rattle' | 'node';
  version: string;
  /** the name of the project folder, never its full path */
  root: string;
  caps: { write: boolean; shell: boolean; proxy: boolean; engine: boolean };
  /** the hosts the proxy may call, when the bridge tells */
  proxyHosts?: string[];
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const TOKEN_HEADER = 'x-uc-token';
const TOKEN_KEY = 'uc-bridge-token';
const CODES: readonly string[] = ['not_found', 'exists', 'is_dir', 'not_dir', 'binary', 'too_large', 'denied', 'bad_path', 'read_only', 'io'];

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function cleanOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new WorkspaceError('bad_path', '', 'That is not a web address. A bridge address looks like http://127.0.0.1:8787.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WorkspaceError('bad_path', '', 'A bridge address starts with http:// or https://.');
  }
  return url.origin;
}

function query(params: Record<string, string>): string {
  const parts = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

function offline(path: WsPath): WorkspaceError {
  return new WorkspaceError('io', path, 'The bridge is not answering. Check that it is still running.');
}

/** Turns an error reply of the bridge into the contract's error, by the codes of docs/BRIDGE_API.md. */
export async function bridgeError(res: Response, path: WsPath): Promise<WorkspaceError> {
  let code = '';
  let message = '';
  try {
    const body: unknown = await res.json();
    if (isRecord(body)) {
      if (typeof body.error === 'string') code = body.error;
      if (typeof body.message === 'string') message = body.message.slice(0, 300);
    }
  } catch {
    // not JSON: the status alone decides
  }
  const named = path === '' ? 'The project folder' : path;
  switch (code) {
    case 'token':
      return new WorkspaceError('denied', path, 'The bridge did not accept the token. Open the link it printed when it started.');
    case 'host':
    case 'origin':
      return new WorkspaceError('denied', path, 'The bridge refused this page. Open it through the address the bridge printed.');
    case 'ui_folder':
      return new WorkspaceError('denied', path, "That file is part of the app's own page, so the bridge does not let it be changed.");
    case 'denied':
      return path === ''
        ? new WorkspaceError('denied', path, "The project's top folder itself cannot be removed or renamed.")
        : new WorkspaceError('denied', path, `The computer did not allow that for ${path}. Check who may change it.`);
    case 'outside':
      return new WorkspaceError('bad_path', path, `${named} is outside the project folder, or is reached through a link the bridge does not follow.`);
    case 'bad_path':
      return new WorkspaceError('bad_path', path, message === '' ? `The bridge cannot use the path ${named}.` : message);
    case 'not_found':
      return new WorkspaceError('not_found', path, `${named} was not found.`);
    case 'exists':
      return new WorkspaceError('exists', path, `${named} already exists.`);
    case 'is_dir':
      return new WorkspaceError('is_dir', path, `${named} is a folder, not a file.`);
    case 'not_dir':
      return new WorkspaceError('not_dir', path, `${named} is a file, not a folder.`);
    case 'not_file':
      return new WorkspaceError('io', path, `${named} is not an ordinary file, so it cannot be read.`);
    case 'too_large':
      return new WorkspaceError('too_large', path, `${named} is too large for the bridge to send.`);
    default:
  }
  // No code we know: an older or different server. The status still says most of it.
  if (res.status === 401) return new WorkspaceError('denied', path, 'The bridge did not accept the token. Open the link it printed when it started.');
  if (res.status === 403) return new WorkspaceError('denied', path, 'The bridge refused this page. Open it through the address the bridge printed.');
  if (res.status === 404) return new WorkspaceError('not_found', path, `${named} was not found.`);
  if (res.status === 409) return new WorkspaceError('exists', path, `${named} already exists.`);
  if (res.status === 413) return new WorkspaceError('too_large', path, `${named} is too large for the bridge to send.`);
  if (CODES.includes(code)) return new WorkspaceError(code as WorkspaceErrorCode, path, message === '' ? undefined : message);
  if (res.status === 400) return new WorkspaceError('bad_path', path, message === '' ? `The bridge cannot use the path ${named}.` : message);
  return new WorkspaceError('io', path, message === '' ? `The bridge could not do that (HTTP ${res.status}).` : message);
}

export class BridgeWorkspace implements Workspace {
  readonly id: string;
  readonly name: string;
  readonly kind = 'bridge' as const;
  readonly caps: WorkspaceCaps;
  readonly info: BridgeInfo;
  /** Only present when the bridge has a shell. */
  exec?: (command: string, opts?: { cwd?: WsPath; timeoutMs?: number; signal?: AbortSignal }) => AsyncIterable<ExecChunk>;

  private readonly changes = new ChangeEmitter();

  constructor(
    private readonly origin: string,
    private readonly token: string,
    info: BridgeInfo,
    private readonly fetchFn: FetchLike,
  ) {
    this.info = info;
    this.id = `bridge:${new URL(origin).host}:${info.root}`;
    this.name = info.root === '' ? 'Bridge' : info.root;
    this.caps = { write: info.caps.write, shell: info.caps.shell, watch: false };
    if (info.caps.shell) this.exec = (command, opts) => this.run(command, opts ?? {});
  }

  /* ───────── reading ───────── */

  async list(dir: WsPath): Promise<FileEntry[]> {
    const d = cleanPath(dir);
    const body = await this.json('GET', 'fs/list', { path: d }, d);
    const out: FileEntry[] = [];
    for (const raw of isRecord(body) && Array.isArray(body.entries) ? body.entries : []) {
      if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name.includes('/')) continue;
      const clean = normalizePath(joinPath(d, raw.name));
      if (!clean.ok || clean.path === d) continue;
      out.push(raw.kind === 'dir' ? { path: clean.path, kind: 'dir' } : this.fileEntry(clean.path, raw));
    }
    return sortListing(out);
  }

  async tree(opts: { signal?: AbortSignal; max?: number } = {}): Promise<FileEntry[]> {
    throwIfAborted(opts.signal);
    const body = await this.json('GET', 'fs/tree', {}, '', opts.signal);
    // The native server applies the engine's ignore rules itself. The Node bridge has its own copy of them,
    // so the engine's rules are applied here once more to give the same answer as every other workspace.
    const ignore = this.info.caps.engine ? null : buildIgnore(await readGitignore(this));
    const out: FileEntry[] = [];
    for (const raw of isRecord(body) && Array.isArray(body.files) ? body.files : []) {
      if (!isRecord(raw) || typeof raw.path !== 'string') continue;
      const clean = normalizePath(raw.path);
      if (!clean.ok || clean.path === '' || ignore?.ignores(clean.path, false) === true) continue;
      out.push(this.fileEntry(clean.path, raw));
    }
    return sortByPath(out).slice(0, opts.max ?? DEFAULT_TREE_MAX);
  }

  async stat(path: WsPath): Promise<FileEntry | null> {
    const p = cleanPath(path);
    if (p === '') return { path: '', kind: 'dir' };
    const res = await this.call('GET', 'fs/stat', { path: p }, p);
    if (res.status === 404) return null;
    if (!res.ok) throw await bridgeError(res, p);
    const body: unknown = await res.json().catch(() => null);
    if (!isRecord(body)) throw new WorkspaceError('io', p, 'The bridge sent an answer that could not be read.');
    return body.kind === 'dir' ? { path: p, kind: 'dir' } : this.fileEntry(p, body);
  }

  async readText(path: WsPath): Promise<string> {
    const p = cleanPath(path);
    return decodeText(p, await this.readBytes(p));
  }

  async readBytes(path: WsPath): Promise<Uint8Array> {
    const p = cleanPath(path);
    if (p === '') throw new WorkspaceError('is_dir', '', 'The project folder is a folder, not a file.');
    const res = await this.call('GET', 'fs/read', { path: p }, p);
    if (!res.ok) throw await bridgeError(res, p);
    try {
      return new Uint8Array(await res.arrayBuffer());
    } catch {
      throw offline(p);
    }
  }

  /* ───────── writing ───────── */

  writeText(path: WsPath, content: string): Promise<void> {
    return this.writeBytes(path, encodeText(content));
  }

  async writeBytes(path: WsPath, data: Uint8Array): Promise<void> {
    const p = cleanPath(path);
    this.mustWrite(p);
    if (p === '') throw new WorkspaceError('is_dir', '', 'The project folder cannot be written as a file.');
    await this.ok('PUT', 'fs/write', { path: p }, p, plainBytes(data));
    this.changes.emit([p]);
  }

  async mkdir(path: WsPath): Promise<void> {
    const p = cleanPath(path);
    this.mustWrite(p);
    if (p === '') return;
    const existing = await this.stat(p);
    if (existing?.kind === 'dir') return;
    if (existing) throw new WorkspaceError('exists', p, `${p} is a file, so a folder cannot take that name.`);
    await this.ok('POST', 'fs/mkdir', { path: p }, p);
    this.changes.emit([p]);
  }

  async remove(path: WsPath): Promise<void> {
    const p = cleanPath(path);
    this.mustWrite(p);
    if (p === '') throw new WorkspaceError('denied', '', 'The project folder itself cannot be removed.');
    await this.ok('DELETE', 'fs/remove', { path: p }, p);
    this.changes.emit([p]);
  }

  async rename(from: WsPath, to: WsPath): Promise<void> {
    const a = cleanPath(from);
    const b = cleanPath(to);
    this.mustWrite(a);
    if (a === '') throw new WorkspaceError('denied', '', 'The project folder itself cannot be renamed here.');
    if (b === '') throw new WorkspaceError('bad_path', String(to), 'Give the new name.');
    if (a === b) return;
    if (b.startsWith(`${a}/`)) throw new WorkspaceError('bad_path', b, 'A folder cannot be moved into itself.');
    const res = await this.call('POST', 'fs/rename', { from: a, to: b }, a);
    if (!res.ok) throw await bridgeError(res, res.status === 409 ? b : a);
    this.changes.emit([a, b]);
  }

  /* ───────── the rest of the contract ───────── */

  onChange(listener: (paths: WsPath[]) => void): () => void {
    return this.changes.on(listener);
  }

  /** Nothing is remembered between calls, so there is nothing to refresh. Here so every kind can be asked. */
  async rescan(): Promise<void> {}

  async close(): Promise<void> {
    this.changes.clear();
  }

  /* ───────── inside ───────── */

  private mustWrite(path: WsPath): void {
    if (!this.caps.write) throw new WorkspaceError('read_only', path, 'This bridge was started read-only.');
  }

  private fileEntry(path: WsPath, raw: Record<string, unknown>): FileEntry {
    const entry: FileEntry = { path, kind: 'file' };
    if (typeof raw.size === 'number') entry.size = raw.size;
    if (typeof raw.mtime === 'number') entry.mtime = raw.mtime;
    return entry;
  }

  private async call(
    method: string,
    endpoint: string,
    params: Record<string, string>,
    path: WsPath,
    body?: BodyInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = { [TOKEN_HEADER]: this.token };
    if (body !== undefined) headers['content-type'] = typeof body === 'string' ? 'application/json' : 'application/octet-stream';
    try {
      return await this.fetchFn(`${this.origin}/api/${endpoint}${query(params)}`, {
        method,
        headers,
        cache: 'no-store',
        ...(body === undefined ? {} : { body }),
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      if (isAbort(e)) throw e;
      throw offline(path);
    }
  }

  private async ok(method: string, endpoint: string, params: Record<string, string>, path: WsPath, body?: BodyInit): Promise<void> {
    const res = await this.call(method, endpoint, params, path, body);
    if (!res.ok) throw await bridgeError(res, path);
    await res.arrayBuffer().catch(() => undefined);
  }

  private async json(method: string, endpoint: string, params: Record<string, string>, path: WsPath, signal?: AbortSignal): Promise<unknown> {
    const res = await this.call(method, endpoint, params, path, undefined, signal);
    if (!res.ok) throw await bridgeError(res, path);
    try {
      return (await res.json()) as unknown;
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new WorkspaceError('io', path, 'The bridge sent an answer that could not be read.');
    }
  }

  /** Streams a command's output. Stopping the stream (abort, or leaving the loop) closes the connection, which kills the command. */
  private async *run(command: string, opts: { cwd?: WsPath; timeoutMs?: number; signal?: AbortSignal }): AsyncGenerator<ExecChunk> {
    const cwd = cleanPath(opts.cwd ?? '');
    const stop = new AbortController();
    const outer = opts.signal;
    const onAbort = (): void => stop.abort();
    if (outer?.aborted === true) stop.abort();
    outer?.addEventListener('abort', onAbort, { once: true });
    let sawExit = false;
    try {
      const payload = JSON.stringify({ command, cwd, ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
      const res = await this.call('POST', 'exec', {}, cwd, payload, stop.signal);
      if (!res.ok) throw await bridgeError(res, cwd);
      if (!res.body) throw offline(cwd);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      for (;;) {
        const { done, value } = await reader.read();
        pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
        let newline = pending.indexOf('\n');
        while (newline !== -1) {
          const chunk = parseChunk(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
          newline = pending.indexOf('\n');
          if (!chunk) continue;
          if (chunk.kind === 'exit') sawExit = true;
          yield chunk;
        }
        if (done) break;
      }
      const last = parseChunk(pending);
      if (last) {
        if (last.kind === 'exit') sawExit = true;
        yield last;
      }
    } catch (e) {
      // A stopped command still ends the stream the normal way, with an exit chunk.
      if (!isAbort(e) && !stop.signal.aborted) throw e instanceof WorkspaceError ? e : offline(cwd);
    } finally {
      outer?.removeEventListener('abort', onAbort);
      stop.abort();
    }
    if (!sawExit) yield { kind: 'exit', code: null };
  }
}

function parseChunk(line: string): ExecChunk | null {
  if (line.trim() === '') return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  if (raw.kind === 'out' || raw.kind === 'err') return { kind: raw.kind, data: typeof raw.data === 'string' ? raw.data : '' };
  if (raw.kind === 'exit') return { kind: 'exit', code: typeof raw.code === 'number' ? raw.code : null };
  return null;
}

/** Asks the bridge at `origin` what it is and opens its project folder. */
export async function connectBridge(origin: string, token: string, opts: { fetch?: FetchLike } = {}): Promise<BridgeWorkspace> {
  const base = cleanOrigin(origin);
  const fetchFn: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  let res: Response;
  try {
    res = await fetchFn(`${base}/api/info`, { headers: { [TOKEN_HEADER]: token }, cache: 'no-store' });
  } catch {
    throw offline('');
  }
  if (!res.ok) throw await bridgeError(res, '');
  const body: unknown = await res.json().catch(() => null);
  if (!isRecord(body) || body.name !== 'unlimited-code' || body.api !== 1 || !isRecord(body.caps)) {
    throw new WorkspaceError('io', '', `That address did not answer like the ${APP_NAME} bridge.`);
  }
  const info: BridgeInfo = {
    server: body.server === 'rattle' ? 'rattle' : 'node',
    version: typeof body.version === 'string' ? body.version : '',
    root: typeof body.root === 'string' ? body.root : '',
    caps: {
      write: body.caps.write === true,
      shell: body.caps.shell === true,
      proxy: body.caps.proxy === true,
      engine: body.caps.engine === true,
    },
  };
  if (Array.isArray(body.proxyHosts)) info.proxyHosts = body.proxyHosts.filter((h): h is string => typeof h === 'string');
  return new BridgeWorkspace(base, token, info, fetchFn);
}

export interface ProxyRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** A fetch-like function that sends a provider request through the bridge, for providers that refuse browsers. */
export function bridgeProxy(origin: string, token: string, fetchFn?: FetchLike): (init: ProxyRequest) => Promise<Response> {
  const base = cleanOrigin(origin);
  const send: FetchLike = fetchFn ?? ((input, init) => fetch(input, init));
  return (init) =>
    send(`${base}/api/proxy`, {
      method: 'POST',
      headers: { [TOKEN_HEADER]: token, 'content-type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        url: init.url,
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
        ...(init.body === undefined ? {} : { body: init.body }),
      }),
      ...(init.signal ? { signal: init.signal } : {}),
    });
}

interface TokenHost {
  location: { hash: string; pathname: string; search: string };
  history: { state: unknown; replaceState(data: unknown, unused: string, url?: string): void };
  sessionStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
}

/**
 * The bridge prints a link that ends in "#token=…". This takes the token from the address bar, keeps it for this
 * tab only, and removes it from the address so it is not copied or bookmarked by accident. Null when there is none.
 */
export function readBridgeToken(host: TokenHost = window): string | null {
  const stored = (): string | null => {
    try {
      return host.sessionStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  };
  const params = host.location.hash.replace(/^#/, '').split('&');
  const index = params.findIndex((p) => p.startsWith('token='));
  if (index === -1) return stored();
  let token: string;
  try {
    token = decodeURIComponent((params[index] as string).slice('token='.length));
  } catch {
    return stored();
  }
  params.splice(index, 1);
  const rest = params.filter((p) => p !== '').join('&');
  host.history.replaceState(host.history.state, '', host.location.pathname + host.location.search + (rest === '' ? '' : `#${rest}`));
  if (token === '') return stored();
  try {
    host.sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Storage can be switched off. The token still works for this page load.
  }
  return token;
}
