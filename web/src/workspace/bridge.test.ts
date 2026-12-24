import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ExecChunk } from '../contracts';
import { bridgeError, bridgeProxy, connectBridge, readBridgeToken } from './bridge';
import { workspaceContract } from './testing/contract';
import { startStubBridge, type StubBridge } from './testing/stubBridge';

workspaceContract('bridge', async () => {
  const stub = await startStubBridge();
  return { ws: await connectBridge(stub.origin, stub.token), cleanup: () => stub.close() };
});

workspaceContract('bridge', async () => {
  const stub = await startStubBridge({ server: 'rattle' });
  return { ws: await connectBridge(`${stub.origin}/`, stub.token), cleanup: () => stub.close() };
});

describe('BridgeWorkspace', () => {
  let stub: StubBridge;
  beforeAll(async () => {
    stub = await startStubBridge({ shell: true, root: 'my-app' });
  });
  afterAll(() => stub.close());

  test('learns what the bridge can do from /api/info', async () => {
    const ws = await connectBridge(stub.origin, stub.token);
    expect(ws.name).toBe('my-app');
    expect(ws.kind).toBe('bridge');
    expect(ws.id).toBe(`bridge:${new URL(stub.origin).host}:my-app`);
    expect(ws.caps).toEqual({ write: true, shell: true, watch: false });
    expect(ws.info).toMatchObject({ server: 'node', version: '0.1.0', caps: { proxy: true, engine: false } });
    expect(typeof ws.exec).toBe('function');

    const quiet = await startStubBridge({ write: false });
    const readOnly = await connectBridge(quiet.origin, quiet.token);
    expect(readOnly.exec).toBeUndefined();
    await expect(readOnly.writeText('a.txt', 'x')).rejects.toMatchObject({ code: 'read_only' });
    await expect(readOnly.remove('a.txt')).rejects.toMatchObject({ code: 'read_only' });
    await quiet.close();
  });

  test('passes on the hosts the proxy may call, when the bridge lists them', async () => {
    const ws = await connectBridge(stub.origin, stub.token);
    expect(ws.info.proxyHosts).toEqual(['api.example.com', 'models.example.org']);
    const native = await startStubBridge({ server: 'rattle' });
    expect((await connectBridge(native.origin, native.token)).info.proxyHosts).toBeUndefined();
    await native.close();
  });

  test('says why the page folder and a protected file cannot be changed', async () => {
    const ws = await connectBridge(stub.origin, stub.token);
    const page = "That file is part of the app's own page, so the bridge does not let it be changed.";
    await expect(ws.writeText('web/dist/index.html', '<script>steal()</script>')).rejects.toMatchObject({ code: 'denied', path: 'web/dist/index.html', message: page });
    await expect(ws.remove('web/dist')).rejects.toMatchObject({ code: 'denied', message: page });
    await expect(ws.mkdir('WEB/Dist/assets')).rejects.toMatchObject({ code: 'denied', message: page });
    await ws.writeText('notes.txt', 'x');
    await expect(ws.rename('notes.txt', 'web/dist/notes.txt')).rejects.toMatchObject({ code: 'denied', message: page });
    await expect(ws.rename('web', 'site')).rejects.toMatchObject({ code: 'denied', message: page });
    expect(await ws.readText('notes.txt')).toBe('x');

    await expect(ws.writeText('locked/secret.txt', 'x')).rejects.toMatchObject({
      code: 'denied',
      message: 'The computer did not allow that for locked/secret.txt. Check who may change it.',
    });
    // nothing was changed, and nobody was told that something changed
    expect([...stub.files.keys()].filter((k) => k.startsWith('web') || k.startsWith('locked'))).toEqual([]);
  });

  test('gives every error code of the bridge its own plain sentence', async () => {
    const reply = (status: number, error?: string): Response => new Response(error === undefined ? 'not json' : JSON.stringify({ error, message: 'from the server' }), { status });
    const cases: [number, string | undefined, string, string, string][] = [
      [403, 'denied', '', 'denied', "The project's top folder itself cannot be removed or renamed."],
      [403, 'denied', 'src/a.ts', 'denied', 'The computer did not allow that for src/a.ts. Check who may change it.'],
      [403, 'ui_folder', 'web/dist/x.js', 'denied', "That file is part of the app's own page, so the bridge does not let it be changed."],
      [403, 'host', 'a.txt', 'denied', 'The bridge refused this page. Open it through the address the bridge printed.'],
      [403, 'origin', 'a.txt', 'denied', 'The bridge refused this page. Open it through the address the bridge printed.'],
      [403, 'outside', 'link/a.txt', 'bad_path', 'link/a.txt is outside the project folder, or is reached through a link the bridge does not follow.'],
      [401, 'token', 'a.txt', 'denied', 'The bridge did not accept the token. Open the link it printed when it started.'],
      [400, 'bad_path', 'a.txt', 'bad_path', 'from the server'],
      [400, 'is_dir', 'src', 'is_dir', 'src is a folder, not a file.'],
      [400, 'not_dir', 'a.txt', 'not_dir', 'a.txt is a file, not a folder.'],
      [400, 'not_file', 'pipe', 'io', 'pipe is not an ordinary file, so it cannot be read.'],
      [404, 'not_found', 'a.txt', 'not_found', 'a.txt was not found.'],
      [409, 'exists', 'a.txt', 'exists', 'a.txt already exists.'],
      [413, 'too_large', 'big.bin', 'too_large', 'big.bin is too large for the bridge to send.'],
      [500, 'io', 'a.txt', 'io', 'from the server'],
      [403, undefined, 'a.txt', 'denied', 'The bridge refused this page. Open it through the address the bridge printed.'],
      [404, undefined, '', 'not_found', 'The project folder was not found.'],
      [502, undefined, 'a.txt', 'io', 'The bridge could not do that (HTTP 502).'],
    ];
    for (const [status, error, path, code, message] of cases) {
      expect(await bridgeError(reply(status, error), path), `${status} ${error}`).toMatchObject({ code, path, message });
    }
  });

  test('sends the token in a header on every call and never in a URL', async () => {
    const ws = await connectBridge(stub.origin, stub.token);
    await ws.writeText('dir/a b&c.txt', 'x');
    await ws.readText('dir/a b&c.txt');
    await ws.list('dir');
    await ws.tree();
    await ws.rename('dir/a b&c.txt', 'dir/d.txt');
    await ws.remove('dir');
    expect(stub.requests.length).toBeGreaterThan(6);
    for (const request of stub.requests) {
      expect(request.token).toBe(stub.token);
      expect(request.url).not.toContain(stub.token);
    }
    expect(stub.requests.some((r) => r.url.includes('path=dir%2Fa%20b%26c.txt'))).toBe(true);
  });

  test('says clearly when the token is wrong or nobody answers', async () => {
    await expect(connectBridge(stub.origin, 'wrong')).rejects.toMatchObject({ code: 'denied', message: expect.stringContaining('token') });
    await expect(connectBridge('http://127.0.0.1:9', stub.token)).rejects.toMatchObject({ code: 'io', message: expect.stringContaining('not answering') });
    await expect(connectBridge('not a url', stub.token)).rejects.toMatchObject({ code: 'bad_path' });
    await expect(connectBridge('ftp://127.0.0.1', stub.token)).rejects.toMatchObject({ code: 'bad_path' });

    const other = await startStubBridge();
    const ws = await connectBridge(other.origin, other.token);
    await other.close();
    await expect(ws.readText('a.txt')).rejects.toMatchObject({ code: 'io' });
    await expect(ws.writeText('a.txt', 'x')).rejects.toMatchObject({ code: 'io' });
  });

  test('refuses an address that is not the bridge', async () => {
    const impostor = async (): Promise<Response> => new Response(JSON.stringify({ name: 'something-else' }), { status: 200 });
    await expect(connectBridge('http://127.0.0.1:8787', 't', { fetch: impostor })).rejects.toMatchObject({ code: 'io' });
  });

  test('streams the output of a command and ends with its exit code', async () => {
    const ws = await connectBridge(stub.origin, stub.token);
    const collect = async (command: string, cwd?: string): Promise<ExecChunk[]> => {
      const chunks: ExecChunk[] = [];
      for await (const chunk of ws.exec!(command, cwd === undefined ? {} : { cwd })) chunks.push(chunk);
      return chunks;
    };
    await ws.mkdir('sub');
    expect(await collect('npm test', '/sub/')).toEqual([
      { kind: 'out', data: 'ran npm test in "sub"\n' },
      { kind: 'err', data: 'a warning é\n' },
      { kind: 'exit', code: 0 },
    ]);
    expect((await collect('fail')).at(-1)).toEqual({ kind: 'exit', code: 3 });
    // a stream that is cut off still ends with an exit chunk
    expect((await collect('cut')).at(-1)).toEqual({ kind: 'exit', code: null });
    await expect(collect('ls', '../outside')).rejects.toMatchObject({ code: 'bad_path' });
  });

  test('stopping the stream kills the command', async () => {
    const ws = await connectBridge(stub.origin, stub.token);
    const stop = new AbortController();
    const chunks: ExecChunk[] = [];
    for await (const chunk of ws.exec!('sleep', { signal: stop.signal })) {
      chunks.push(chunk);
      if (chunk.kind === 'out') stop.abort();
    }
    expect(chunks).toEqual([{ kind: 'out', data: 'started\n' }, { kind: 'exit', code: null }]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stub.killed).toEqual(['sleep']);

    // leaving the loop early hangs up as well
    for await (const chunk of ws.exec!('sleep')) {
      if (chunk.kind === 'out') break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stub.killed).toEqual(['sleep', 'sleep']);
  });

  test('the proxy sends provider requests through the bridge', async () => {
    const proxy = bridgeProxy(stub.origin, stub.token);
    const res = await proxy({
      url: 'https://api.example.com/v1/chat/completions',
      method: 'POST',
      headers: { authorization: 'Bearer provider-key', 'content-type': 'application/json' },
      body: '{"model":"m"}',
    });
    expect(res.status).toBe(207);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(await res.text()).toBe('data: upstream says hi\n\n');
    expect(stub.proxied.at(-1)).toEqual({
      url: 'https://api.example.com/v1/chat/completions',
      method: 'POST',
      headers: { authorization: 'Bearer provider-key', 'content-type': 'application/json' },
      body: '{"model":"m"}',
    });
    const last = stub.requests.at(-1);
    expect(last).toMatchObject({ method: 'POST', url: '/api/proxy', token: stub.token });
  });
});

describe('readBridgeToken', () => {
  function fakeHost(hash: string, stored: string | null = null) {
    const store = new Map<string, string>(stored === null ? [] : [['uc-bridge-token', stored]]);
    const calls: string[] = [];
    return {
      calls,
      store,
      host: {
        location: { hash, pathname: '/app/', search: '?x=1' },
        history: { state: { kept: true }, replaceState: (_s: unknown, _t: string, url?: string) => void calls.push(url ?? '') },
        sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
      },
    };
  }

  test('takes the token from the address, keeps it for the tab and cleans the address bar', () => {
    const f = fakeHost('#token=3f9cab12');
    expect(readBridgeToken(f.host)).toBe('3f9cab12');
    expect(f.store.get('uc-bridge-token')).toBe('3f9cab12');
    expect(f.calls).toEqual(['/app/?x=1']);
  });

  test('keeps the other parts of the fragment', () => {
    const f = fakeHost('#view=files&token=a%2Fb&line=3');
    expect(readBridgeToken(f.host)).toBe('a/b');
    expect(f.calls).toEqual(['/app/?x=1#view=files&line=3']);
  });

  test('falls back to the token kept for this tab', () => {
    const f = fakeHost('#view=files', 'earlier');
    expect(readBridgeToken(f.host)).toBe('earlier');
    expect(f.calls).toEqual([]);
    expect(readBridgeToken(fakeHost('').host)).toBeNull();
    expect(readBridgeToken(fakeHost('#token=', 'earlier').host)).toBe('earlier');
  });
});
