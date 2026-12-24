/**
 * A small bridge for tests: the endpoints of docs/BRIDGE_API.md over files kept in memory.
 * It checks the token and cleans paths as the real programs do, and records what it was asked.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_IGNORES, IgnoreMatcher, normalizePath } from '../../engine';

interface StubFile {
  data: Buffer;
  mtime: number;
}

export interface StubBridgeOptions {
  token?: string;
  root?: string;
  shell?: boolean;
  write?: boolean;
  server?: 'node' | 'rattle';
}

export interface StubBridge {
  origin: string;
  token: string;
  files: Map<string, StubFile>;
  dirs: Set<string>;
  /** method and URL of every API request received */
  requests: { method: string; url: string; token: string | undefined }[];
  /** commands whose connection was closed before they finished */
  killed: string[];
  /** bodies sent to /api/proxy */
  proxied: unknown[];
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function startStubBridge(options: StubBridgeOptions = {}): Promise<StubBridge> {
  const token = options.token ?? 'stub-token-0123456789abcdef';
  const files = new Map<string, StubFile>();
  const dirs = new Set<string>();
  const requests: StubBridge['requests'] = [];
  const killed: string[] = [];
  const proxied: unknown[] = [];
  let clock = 1_700_000_000_000;

  const isDir = (p: string): boolean => {
    if (p === '' || dirs.has(p)) return true;
    for (const key of files.keys()) if (key.startsWith(`${p}/`)) return true;
    for (const key of dirs) if (key.startsWith(`${p}/`)) return true;
    return false;
  };
  const parents = (p: string): string[] => {
    const out: string[] = [];
    for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) out.push(p.slice(0, i));
    return out;
  };
  const keepParent = (p: string): void => {
    const i = p.lastIndexOf('/');
    if (i !== -1) dirs.add(p.slice(0, i));
  };

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://stub');
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not_found' });
    const sent = req.headers['x-uc-token'];
    requests.push({ method: req.method ?? '', url: req.url ?? '', token: typeof sent === 'string' ? sent : undefined });
    if (req.method === 'OPTIONS') return send(res, 405, { error: 'method' });
    if (sent !== token) return send(res, 401, { error: 'token', message: 'The token is missing or wrong.' });

    const pathOf = (name: string): string | null => {
      const clean = normalizePath(url.searchParams.get(name) ?? '');
      if (!clean.ok) {
        send(res, 400, { error: 'bad_path', message: clean.error });
        return null;
      }
      return clean.path;
    };
    const route = `${req.method} ${url.pathname.slice('/api/'.length)}`;

    // As the real bridge: the folder that holds the page cannot be changed, and the system can refuse a file.
    if (req.method !== 'GET' && url.pathname.startsWith('/api/fs/')) {
      for (const name of ['path', 'from', 'to']) {
        const clean = normalizePath(url.searchParams.get(name) ?? '');
        if (!clean.ok) continue;
        const p = clean.path.toLowerCase();
        if (p === 'web/dist' || p.startsWith('web/dist/') || p === 'web') return send(res, 403, { error: 'ui_folder', message: 'The page folder cannot be changed.' });
        if (p.startsWith('locked/')) return send(res, 403, { error: 'denied', message: 'Permission denied.' });
      }
    }

    switch (route) {
      case 'GET info':
        return send(res, 200, {
          name: 'unlimited-code',
          api: 1,
          server: options.server ?? 'node',
          version: '0.1.0',
          root: options.root ?? 'stub-project',
          caps: { write: options.write !== false, shell: options.shell === true, proxy: true, engine: options.server === 'rattle' },
          ...(options.server === 'rattle' ? {} : { proxyHosts: ['api.example.com', 'models.example.org'] }),
        });
      case 'GET fs/list': {
        const dir = pathOf('path');
        if (dir === null) return;
        if (files.has(dir)) return send(res, 400, { error: 'not_dir' });
        if (!isDir(dir)) return send(res, 404, { error: 'not_found' });
        const prefix = dir === '' ? '' : `${dir}/`;
        const names = new Map<string, { name: string; kind: string; size?: number; mtime?: number }>();
        for (const key of [...dirs, ...files.keys()]) {
          if (!key.startsWith(prefix) || key === dir) continue;
          const rest = key.slice(prefix.length);
          const name = rest.split('/')[0] as string;
          const file = rest === name ? files.get(key) : undefined;
          if (file) names.set(name, { name, kind: 'file', size: file.data.length, mtime: file.mtime });
          else if (!names.has(name)) names.set(name, { name, kind: 'dir' });
        }
        // Deliberately unsorted: the page must not rely on the order.
        return send(res, 200, { entries: [...names.values()].reverse() });
      }
      case 'GET fs/tree': {
        const gitignore = files.get('.gitignore')?.data.toString('utf8');
        const ignore = new IgnoreMatcher(gitignore === undefined ? DEFAULT_IGNORES : [...DEFAULT_IGNORES, gitignore]);
        const out = [...files.entries()]
          .filter(([path]) => !ignore.ignores(path, false))
          .map(([path, file]) => ({ path, size: file.data.length, mtime: file.mtime }));
        return send(res, 200, { files: out.reverse(), truncated: false });
      }
      case 'GET fs/stat': {
        const p = pathOf('path');
        if (p === null) return;
        const file = files.get(p);
        if (file) return send(res, 200, { kind: 'file', size: file.data.length, mtime: file.mtime });
        if (isDir(p)) return send(res, 200, { kind: 'dir' });
        return send(res, 404, { error: 'not_found' });
      }
      case 'GET fs/read': {
        const p = pathOf('path');
        if (p === null) return;
        const file = files.get(p);
        if (!file) return send(res, isDir(p) ? 400 : 404, { error: isDir(p) ? 'is_dir' : 'not_found' });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(file.data);
        return;
      }
      case 'PUT fs/write': {
        const p = pathOf('path');
        if (p === null) return;
        const data = await readBody(req);
        if (p === '' || isDir(p)) return send(res, 400, { error: 'is_dir' });
        for (const dir of parents(p)) if (files.has(dir)) return send(res, 400, { error: 'not_dir' });
        files.set(p, { data, mtime: (clock += 1000) });
        return send(res, 200, { ok: true });
      }
      case 'POST fs/mkdir': {
        const p = pathOf('path');
        if (p === null) return;
        if (files.has(p)) return send(res, 409, { error: 'exists' });
        for (const dir of parents(p)) if (files.has(dir)) return send(res, 400, { error: 'not_dir' });
        if (p !== '') dirs.add(p);
        return send(res, 200, { ok: true });
      }
      case 'POST fs/rename': {
        const from = pathOf('from');
        if (from === null) return;
        const to = pathOf('to');
        if (to === null) return;
        if (files.has(to) || isDir(to)) return send(res, 409, { error: 'exists' });
        const file = files.get(from);
        if (file) {
          files.delete(from);
          files.set(to, file);
        } else if (from !== '' && isDir(from)) {
          for (const [key, value] of [...files]) {
            if (!key.startsWith(`${from}/`)) continue;
            files.delete(key);
            files.set(to + key.slice(from.length), value);
          }
          for (const key of [...dirs]) {
            if (key !== from && !key.startsWith(`${from}/`)) continue;
            dirs.delete(key);
            dirs.add(to + key.slice(from.length));
          }
          dirs.add(to);
        } else {
          return send(res, 404, { error: 'not_found' });
        }
        keepParent(from);
        return send(res, 200, { ok: true });
      }
      case 'DELETE fs/remove': {
        const p = pathOf('path');
        if (p === null) return;
        if (p === '') return send(res, 403, { error: 'outside' });
        if (!files.has(p) && !isDir(p)) return send(res, 404, { error: 'not_found' });
        files.delete(p);
        for (const key of [...files.keys()]) if (key.startsWith(`${p}/`)) files.delete(key);
        for (const key of [...dirs]) if (key === p || key.startsWith(`${p}/`)) dirs.delete(key);
        keepParent(p);
        return send(res, 200, { ok: true });
      }
      case 'POST exec': {
        if (options.shell !== true) return send(res, 404, { error: 'not_found' });
        const body = JSON.parse((await readBody(req)).toString('utf8')) as { command: string; cwd: string };
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        const line = (chunk: unknown): void => {
          res.write(`${JSON.stringify(chunk)}\n`);
        };
        if (body.command === 'sleep') {
          // Runs until the page hangs up, as a long command would.
          line({ kind: 'out', data: 'started\n' });
          res.on('close', () => killed.push(body.command));
          return;
        }
        // Split across writes on purpose: a line can arrive in pieces.
        res.write('{"kind":"out","da');
        await new Promise((resolve) => setTimeout(resolve, 5));
        res.write(`ta":${JSON.stringify(`ran ${body.command} in "${body.cwd}"\n`)}}\n`);
        line({ kind: 'err', data: 'a warning é\n' });
        if (body.command === 'cut') {
          res.end();
          return;
        }
        res.end(`${JSON.stringify({ kind: 'exit', code: body.command === 'fail' ? 3 : 0 })}`);
        return;
      }
      case 'POST proxy': {
        const body: unknown = JSON.parse((await readBody(req)).toString('utf8'));
        proxied.push(body);
        res.writeHead(207, { 'content-type': 'text/event-stream' });
        res.end('data: upstream says hi\n\n');
        return;
      }
      default:
        return send(res, 404, { error: 'not_found' });
    }
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => send(res, 500, { error: 'io' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    token,
    files,
    dirs,
    requests,
    killed,
    proxied,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
