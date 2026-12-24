// Tests for tools/bridge.mjs. Run: node --test tools/bridge.test.mjs
// Every test talks to a real bridge on a free port, working in a temporary folder.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_IGNORES, catalogHosts, checkProxyUrl, filterProxyHeaders, isIgnored, isPrivateAddress, normalizePath,
  parseIgnore, publicLookup, readSettings, replyHeaders, startBridge,
} from './bridge.mjs';

process.env.SHELL = '/bin/sh'; // the same shell for everyone who runs these tests
const BRIDGE = fileURLToPath(new URL('./bridge.mjs', import.meta.url));
const MB = 1024 * 1024;
const POSIX = process.platform !== 'win32';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const q = encodeURIComponent;

let tmp; // everything the tests create lives here
let root; // the project folder of the main bridge
let ui; // its page folder
let outside; // a folder next to the root: nothing in it may ever be reached
let bridge;
let upstream; // a local server that plays the AI provider
const upstreamSeen = []; // what the provider received
const requestOptions = []; // what the bridge asked its request function for

/** One request. Checks on every reply that no CORS header was sent. */
function call(method, url, opts = {}) {
  const target = opts.bridge ?? bridge;
  const headers = { ...(opts.token === null ? {} : { 'x-uc-token': opts.token ?? target.token }), ...opts.headers };
  if (opts.body !== undefined) headers['content-length'] = Buffer.byteLength(opts.body); // so that a body on any method is framed
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: target.port, method, path: url, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        for (const name of Object.keys(res.headers)) assert.ok(!name.startsWith('access-control-'), `CORS header sent: ${name}`);
        let json = null;
        try {
          json = JSON.parse(body.toString('utf8'));
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode, headers: res.headers, body, text: body.toString('utf8'), json });
      });
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** Sends raw bytes and returns everything the server sent back before it closed the connection. */
function raw(port, pieces) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let got = '';
    socket.on('data', (chunk) => (got += chunk.toString('latin1')));
    socket.on('error', () => {});
    socket.on('close', () => resolve(got));
    socket.setTimeout(15000, () => socket.destroy());
    for (const piece of pieces) socket.write(piece);
  });
}

async function run(command, extra = {}, target = bridge) {
  const res = await call('POST', '/api/exec', { body: JSON.stringify({ command, ...extra }), bridge: target });
  const lines = res.text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
  const join = (kind) => lines.filter((line) => line.kind === kind).map((line) => line.data).join('');
  return { res, lines, out: join('out'), err: join('err'), exit: lines.at(-1) };
}

/** A process that has stopped but was not collected by its parent still has an entry: that does not count as alive. */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()[0] !== 'Z';
  } catch {
    return true;
  }
}

async function waitFor(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(25);
  }
  return false;
}

const write = (rel, content, base = root) => {
  fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
  fs.writeFileSync(path.join(base, rel), content);
};

/** Stands in for https.request: sends the request to the local provider instead, and notes what was asked for. */
function fakeRequest(options, onReply) {
  requestOptions.push(options);
  return http.request({ host: '127.0.0.1', port: upstream.address().port, method: options.method, path: options.path, headers: options.headers, agent: false }, onReply);
}

let releaseStream = () => {};
let hangClosed = false;
function provider(req, res) {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
    upstreamSeen.push(seen);
    if (req.url.startsWith('/v1/echo')) {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'a=b', 'access-control-allow-origin': '*', 'x-secret': 'no' });
      res.end(JSON.stringify(seen));
    } else if (req.url === '/v1/limited') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7', 'x-ratelimit-remaining-requests': '0', 'ratelimit-reset': '9' });
      res.end('{"error":{"message":"slow down"}}');
    } else if (req.url === '/v1/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      releaseStream = () => res.end('data: two\n\ndata: [DONE]\n\n');
    } else if (req.url === '/v1/redirect') {
      res.writeHead(302, { location: '/v1/echo?followed' });
      res.end();
    } else if (req.url === '/v1/hang') {
      res.on('close', () => (hangClosed = true));
    } else if (req.url === '/v1/reset') {
      req.socket.destroy();
    } else if (req.url === '/v1/cut') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: partial\n\n');
      setTimeout(() => req.socket.destroy(), 60); // the provider drops the connection in the middle of the stream
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('nothing here');
    }
  });
}
const proxyCall = (envelope, target = bridge) => call('POST', '/api/proxy', { body: JSON.stringify(envelope), bridge: target });

before(async () => {
  tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'uc-bridge-')));
  root = path.join(tmp, 'project');
  ui = path.join(tmp, 'ui');
  outside = path.join(tmp, 'outside');
  write('hello.txt', 'hello\n');
  write('src/app.js', 'console.log(1);\n');
  write('src/lib/util.js', 'export {};\n');
  write('etc/passwd', 'inside the project\n');
  write('zeta.txt', 'z');
  write('Alpha.txt', 'A');
  fs.mkdirSync(path.join(root, 'sub'));
  write('secret.txt', 'TOP SECRET\n', outside);
  write('dir/inner.txt', 'outside inner\n', outside);
  write('secret.txt', 'UI NEIGHBOUR SECRET\n', tmp);
  write('index.html', '<!doctype html><title>page</title>', ui);
  write('assets/app.js', 'export const a = 1;\n', ui);
  write('assets/style.css', 'body{}\n', ui);
  write('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>', ui);
  write('data.json', '{}', ui);
  write('pic.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]), ui);
  write('mod.wasm', Buffer.from([0, 0x61, 0x73, 0x6d]), ui);
  write('blob.bin', Buffer.from([1, 2, 3]), ui);
  write('manifest.webmanifest', '{}', ui);
  write('sandbox.html', '<!doctype html>', ui);
  if (POSIX) {
    fs.symlinkSync(outside, path.join(root, 'out-dir')); // a link to a folder outside the root
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'out-file')); // a link to a file outside the root
    fs.symlinkSync(path.join(root, 'hello.txt'), path.join(root, 'in-file')); // a link that stays inside
    fs.symlinkSync(path.join(root, 'src'), path.join(root, 'in-dir'));
    fs.symlinkSync(path.join(outside, 'nothing-here'), path.join(root, 'broken')); // points nowhere
    fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(ui, 'leak.txt'));
  }
  upstream = http.createServer(provider);
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  bridge = await startBridge({ root, ui, port: 0, shell: true, log: () => {}, catalog: path.join(tmp, 'no-catalog.json'), proxyHosts: ['api.example.com', 'localhost', '10.0.0.5'], request: fakeRequest });
});

after(async () => {
  await bridge.close();
  upstream.closeAllConnections();
  upstream.close();
  await fsp.rm(tmp, { recursive: true, force: true });
});

/* ────────────────────────────── settings ────────────────────────────── */

describe('settings', () => {
  test('defaults follow BRIDGE_API.md', () => {
    const s = readSettings([], {});
    assert.equal(s.host, '127.0.0.1');
    assert.equal(s.port, 8787);
    assert.equal(s.root, process.cwd());
    assert.equal(s.ui, path.resolve(path.dirname(BRIDGE), '..', 'web', 'dist'));
    assert.equal(s.token, undefined);
    assert.equal(s.shell, false);
    assert.equal(s.verbose, false);
    assert.equal(s.help, false);
  });

  test('environment variables, and flags that win over them', () => {
    const env = { UC_ROOT: '/env/root', UC_UI: '/env/ui', UC_HOST: '0.0.0.0', UC_PORT: '9000', UC_TOKEN: 'env-token-0123456789', UC_PROXY_HOSTS: 'a.example, b.example' };
    const fromEnv = readSettings([], env);
    assert.deepEqual([fromEnv.root, fromEnv.ui, fromEnv.host, fromEnv.port, fromEnv.token], ['/env/root', '/env/ui', '0.0.0.0', 9000, 'env-token-0123456789']);
    assert.deepEqual(fromEnv.proxyHosts, ['a.example', ' b.example']);
    const s = readSettings(['--root', '/flag/root', '--ui=/flag/ui', '--host', '[::1]', '--port', '0', '--token', 'flag-token-0123456789', '--proxy-hosts', 'c.example', '--verbose'], env);
    assert.deepEqual([s.root, s.ui, s.host, s.port, s.token, s.verbose], ['/flag/root', '/flag/ui', '::1', 0, 'flag-token-0123456789', true]);
    assert.deepEqual(s.proxyHosts, ['c.example']);
  });

  test('the shell is off unless --shell or UC_SHELL says 1, on or true', () => {
    assert.equal(readSettings([], {}).shell, false);
    for (const value of ['1', 'on', 'true', 'ON', 'True']) assert.equal(readSettings([], { UC_SHELL: value }).shell, true, value);
    for (const value of ['', '0', 'off', 'false', 'no', 'yes', 'enabled', ' 1', '11', 'on ']) assert.equal(readSettings([], { UC_SHELL: value }).shell, false, JSON.stringify(value));
    assert.equal(readSettings(['--shell'], {}).shell, true);
    assert.equal(readSettings(['--shell'], { UC_SHELL: 'off' }).shell, true, 'the flag wins');
    assert.throws(() => readSettings(['--no-shell'], {}), /--no-shell/);
    assert.throws(() => readSettings(['--shell=yes'], {}));
  });

  test('mistakes are errors, not guesses', () => {
    assert.throws(() => readSettings(['--bogus'], {}), /--bogus/);
    assert.throws(() => readSettings(['stray'], {}));
    assert.throws(() => readSettings(['--port'], {}));
    assert.throws(() => readSettings(['--port', 'abc'], {}), /port/);
    assert.throws(() => readSettings([], { UC_PORT: '70000' }), /port/);
  });

  test('a token that is short or has odd characters is refused', async () => {
    await assert.rejects(startBridge({ root, ui, port: 0, token: 'short', log: () => {} }), /token/);
    await assert.rejects(startBridge({ root, ui, port: 0, token: 'has spaces in it and is long', log: () => {} }), /token/);
    await assert.rejects(startBridge({ root: path.join(tmp, 'missing-root'), port: 0, log: () => {} }), /does not exist/);
  });

  test('the default token is 16 random bytes in hex, and the url carries it in the fragment', () => {
    assert.match(bridge.token, /^[0-9a-f]{32}$/);
    assert.equal(bridge.origin, `http://127.0.0.1:${bridge.port}`);
    assert.equal(bridge.url, `${bridge.origin}/#token=${bridge.token}`);
  });
});

/* ───────────────────────── info, token, the gate ───────────────────────── */

describe('info and the token', () => {
  test('info has the documented shape and shows only the folder name', async () => {
    const res = await call('GET', '/api/info');
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    const pkg = JSON.parse(fs.readFileSync(path.resolve(path.dirname(BRIDGE), '..', 'web', 'package.json'), 'utf8'));
    assert.deepEqual(res.json, { name: 'unlimited-code', api: 1, server: 'node', version: pkg.version, root: 'project', caps: { write: true, shell: true, proxy: true, engine: false }, proxyHosts: ['api.example.com', 'localhost', '10.0.0.5'] });
    assert.ok(!res.text.includes(tmp), 'the full path stays private');
  });

  test('a missing, wrong, shorter, longer or empty token is refused', async () => {
    const wrongSameLength = bridge.token.replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    for (const token of [null, wrongSameLength, bridge.token.slice(0, -1), `${bridge.token}0`, '', 'x', bridge.token.toUpperCase() === bridge.token ? 'y' : bridge.token.toUpperCase()]) {
      const res = await call('GET', '/api/info', { token });
      assert.equal(res.status, 401, `token ${JSON.stringify(token)}`);
      assert.equal(res.json.error, 'token');
    }
    assert.equal((await call('GET', '/api/info')).status, 200);
  });

  test('the token is only accepted as a header', async () => {
    assert.equal((await call('GET', `/api/info?token=${bridge.token}&x-uc-token=${bridge.token}`, { token: null })).status, 401);
    assert.equal((await call('GET', '/api/info', { token: null, headers: { authorization: `Bearer ${bridge.token}`, cookie: `x-uc-token=${bridge.token}` } })).status, 401);
  });

  test('every endpoint needs the token, also the ones that do not exist', async () => {
    const tries = [['GET', '/api/fs/list'], ['GET', '/api/fs/tree'], ['GET', '/api/fs/stat?path=hello.txt'], ['GET', '/api/fs/read?path=hello.txt'], ['PUT', '/api/fs/write?path=no-token.txt'],
      ['POST', '/api/fs/mkdir?path=no-token-dir'], ['POST', '/api/fs/rename?from=hello.txt&to=moved.txt'], ['DELETE', '/api/fs/remove?path=hello.txt'], ['POST', '/api/exec'], ['POST', '/api/proxy'], ['GET', '/api/nothing'], ['GET', '/api']];
    for (const [method, url] of tries) {
      const res = await call(method, url, { token: null, body: method === 'GET' ? undefined : '{"command":"echo hi > no-token.txt"}' });
      assert.equal(res.status, 401, `${method} ${url}`);
    }
    assert.ok(fs.existsSync(path.join(root, 'hello.txt')));
    assert.ok(!fs.existsSync(path.join(root, 'no-token.txt')) && !fs.existsSync(path.join(root, 'no-token-dir')) && !fs.existsSync(path.join(root, 'moved.txt')));
  });

  test('unknown endpoints and the engine endpoints answer 404', async () => {
    for (const [method, url] of [['POST', '/api/engine/edit'], ['POST', '/api/engine/search'], ['GET', '/api/nothing'], ['GET', '/api/fs/write?path=x'], ['POST', '/api/info'], ['GET', '/api']]) {
      const res = await call(method, url, { body: method === 'POST' ? '{}' : undefined });
      assert.equal(res.status, 404, `${method} ${url}`);
      assert.equal(res.json.error, 'not_found');
    }
  });
});

describe('the gate: Host, Origin, OPTIONS, limits', () => {
  test('a made-up Host header is refused, on the API and on the page', async () => {
    for (const host of ['evil.example', `evil.example:${bridge.port}`, `127.0.0.1.evil.example:${bridge.port}`, '127.0.0.1', `127.0.0.1:${bridge.port + 1}`, `localhost.evil.example:${bridge.port}`]) {
      for (const url of ['/api/info', '/']) {
        const res = await call('GET', url, { headers: { host } });
        assert.equal(res.status, 403, `Host "${host}" on ${url}`);
        assert.equal(res.json.error, 'host');
      }
    }
  });

  test('the loopback names with the right port are accepted', async () => {
    for (const host of [`127.0.0.1:${bridge.port}`, `localhost:${bridge.port}`, `LOCALHOST:${bridge.port}`, `[::1]:${bridge.port}`]) {
      assert.equal((await call('GET', '/api/info', { headers: { host } })).status, 200, host);
    }
  });

  test('a request without a Host header, or with an empty one, is refused', async () => {
    const none = await raw(bridge.port, [`GET /api/info HTTP/1.0\r\nx-uc-token: ${bridge.token}\r\n\r\n`]);
    assert.match(none, /^HTTP\/1\.[01] 403 /);
    assert.match(none, /"error":"host"/);
    const empty = await raw(bridge.port, [`GET /api/info HTTP/1.1\r\nHost:\r\nx-uc-token: ${bridge.token}\r\nConnection: close\r\n\r\n`]);
    assert.match(empty, /^HTTP\/1\.1 403 /);
    assert.match(empty, /"error":"host"/);
  });

  test('an Origin header must be the bridge itself', async () => {
    const own = `http://127.0.0.1:${bridge.port}`;
    for (const origin of ['http://evil.example', 'https://evil.example', 'null', `http://localhost:${bridge.port}`, `https://127.0.0.1:${bridge.port}`, `http://127.0.0.1:${bridge.port + 1}`, `${own}.evil.example`, 'http://127.0.0.1']) {
      for (const [method, url] of [['GET', '/api/info'], ['POST', '/api/fs/mkdir?path=from-other-site'], ['GET', '/']]) {
        const res = await call(method, url, { headers: { origin } });
        assert.equal(res.status, 403, `Origin ${origin} on ${method} ${url}`);
        assert.equal(res.json.error, 'origin');
      }
    }
    assert.ok(!fs.existsSync(path.join(root, 'from-other-site')));
    assert.equal((await call('GET', '/api/info', { headers: { origin: own } })).status, 200);
    assert.equal((await call('GET', '/api/info', { headers: { origin: `http://localhost:${bridge.port}`, host: `localhost:${bridge.port}` } })).status, 200);
  });

  test('OPTIONS is answered with 405 and no CORS headers, whoever asks', async () => {
    const preflight = { origin: 'http://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-uc-token' };
    for (const url of ['/api/info', '/api/exec', '/', '/assets/app.js']) {
      for (const headers of [{}, preflight, { origin: `http://127.0.0.1:${bridge.port}` }]) {
        const res = await call('OPTIONS', url, { headers });
        assert.equal(res.status, 405, url);
        assert.ok(res.headers.allow);
        assert.deepEqual(Object.keys(res.headers).filter((name) => name.includes('access-control')), []);
      }
    }
  });

  test('no reply of any kind carries a CORS header', async () => {
    const origin = 'http://evil.example';
    const replies = [
      await call('GET', '/api/info'), await call('GET', '/api/info', { token: null }), await call('GET', '/api/info', { headers: { origin } }),
      await call('GET', '/api/info', { headers: { host: 'evil.example' } }), await call('GET', '/api/nothing'), await call('GET', '/'),
      await call('GET', '/missing.js'), await call('POST', '/'), await call('GET', '/api/fs/read?path=hello.txt'), await call('GET', '/api/fs/read?path=../x'),
      await run('echo hi').then((r) => r.res), await proxyCall({ url: 'https://api.example.com/v1/echo' }), await proxyCall({ url: 'http://api.example.com/' }),
    ];
    for (const res of replies) {
      assert.deepEqual(Object.keys(res.headers).filter((name) => name.startsWith('access-control')), []);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
    }
  });

  test('headers over 16 kB get 431', async () => {
    const big = await raw(bridge.port, [`GET /api/info HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nx-uc-token: ${bridge.token}\r\nx-big: ${'a'.repeat(20000)}\r\nConnection: close\r\n\r\n`]);
    assert.match(big, /^HTTP\/1\.1 431 /);
    const longLine = await raw(bridge.port, [`GET /api/info?pad=${'a'.repeat(20000)} HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nx-uc-token: ${bridge.token}\r\nConnection: close\r\n\r\n`]);
    assert.match(longLine, /^HTTP\/1\.1 431 /);
    const fine = await raw(bridge.port, [`GET /api/info HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nx-uc-token: ${bridge.token}\r\nx-big: ${'a'.repeat(8000)}\r\nConnection: close\r\n\r\n`]);
    assert.match(fine, /^HTTP\/1\.1 200 /);
  });

  test('a body over 20 MB gets 413 and is not stored', async () => {
    const head = (extra) => `PUT /api/fs/write?path=big.bin HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nx-uc-token: ${bridge.token}\r\n${extra}\r\nConnection: close\r\n\r\n`;
    // Announced size: refused before a single byte of the body is sent.
    const announced = await raw(bridge.port, [head(`Content-Length: ${20 * MB + 1}`)]);
    assert.match(announced, /^HTTP\/1\.1 413 /);
    assert.match(announced, /"error":"too_large"/);
    // No announced size: refused as soon as the limit is passed.
    const megabyte = Buffer.concat([Buffer.from('100000\r\n'), Buffer.alloc(MB, 0x61), Buffer.from('\r\n')]);
    const chunked = await raw(bridge.port, [head('Transfer-Encoding: chunked'), ...Array(20).fill(megabyte), '1\r\nx\r\n']);
    assert.match(chunked, /^HTTP\/1\.1 413 /);
    assert.ok(!fs.existsSync(path.join(root, 'big.bin')));
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')), []);
  });

  test('an upload that is abandoned half way leaves nothing behind', async () => {
    write('half.txt', 'the old content');
    for (const [method, url] of [['PUT', '/api/fs/write?path=half.txt'], ['POST', '/api/exec'], ['POST', '/api/proxy']]) {
      await new Promise((resolve) => {
        const socket = net.connect(bridge.port, '127.0.0.1', () => {
          socket.write(`${method} ${url} HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nx-uc-token: ${bridge.token}\r\nContent-Length: 5000\r\n\r\n{"command":"echo ran > abandoned.txt", "half`);
          setTimeout(() => socket.destroy(), 80);
        });
        socket.on('error', () => {});
        socket.on('close', resolve);
      });
    }
    await sleep(200);
    assert.equal(fs.readFileSync(path.join(root, 'half.txt'), 'utf8'), 'the old content');
    assert.ok(!fs.existsSync(path.join(root, 'abandoned.txt')));
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')), []);
    assert.equal((await call('GET', '/api/info')).status, 200, 'the bridge carries on');
  });

  test('a body of exactly 20 MB is accepted', async () => {
    const res = await call('PUT', '/api/fs/write?path=max.bin', { body: Buffer.alloc(20 * MB, 7) });
    assert.equal(res.status, 200);
    assert.equal(fs.statSync(path.join(root, 'max.bin')).size, 20 * MB);
    fs.rmSync(path.join(root, 'max.bin'));
  });

  test('--verbose logs the method and the path, never the query, the token or the body', async () => {
    const lines = [];
    const loud = await startBridge({ root, ui, port: 0, verbose: true, log: (line) => lines.push(line), catalog: path.join(tmp, 'no-catalog.json') });
    try {
      lines.length = 0;
      await call('GET', '/api/fs/read?path=hello.txt', { bridge: loud });
      await call('PUT', '/api/fs/write?path=logged.txt', { bridge: loud, body: 'BODY-SECRET' });
      assert.deepEqual(lines, ['GET /api/fs/read', 'PUT /api/fs/write']);
      assert.ok(!lines.join('\n').includes(loud.token));
    } finally {
      await loud.close();
    }
    const quiet = [];
    const silent = await startBridge({ root, ui, port: 0, log: (line) => quiet.push(line), catalog: path.join(tmp, 'no-catalog.json') });
    await call('GET', '/api/info', { bridge: silent });
    await silent.close();
    assert.equal(quiet.length, 1, 'only the note about the missing catalog');
    assert.match(quiet[0], /catalog/);
  });
});

/* ─────────────────────────────── files ─────────────────────────────── */

describe('files', () => {
  test('list: folders first, then files, by name, with size and mtime', async () => {
    write('listing/b.txt', 'bb');
    write('listing/a.txt', 'a');
    write('listing/Z.txt', 'zzz');
    write('listing/sub/x.txt', 'x');
    write('listing/another/y.txt', 'y');
    const res = await call('GET', '/api/fs/list?path=listing');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.entries.map((e) => `${e.kind}:${e.name}`), ['dir:another', 'dir:sub', 'file:Z.txt', 'file:a.txt', 'file:b.txt']);
    const b = res.json.entries.find((e) => e.name === 'b.txt');
    assert.equal(b.size, 2);
    assert.ok(Number.isInteger(b.mtime) && Math.abs(b.mtime - Date.now()) < 60_000);
    assert.deepEqual(res.json.entries[0], { name: 'another', kind: 'dir' });
  });

  test('list: the root, a missing folder, a file', async () => {
    for (const url of ['/api/fs/list', '/api/fs/list?path=', '/api/fs/list?path=/', '/api/fs/list?path=.']) {
      const names = (await call('GET', url)).json.entries.map((e) => e.name);
      assert.ok(names.includes('hello.txt') && names.includes('src'), url);
    }
    assert.equal((await call('GET', '/api/fs/list?path=nope')).status, 404);
    const onFile = await call('GET', '/api/fs/list?path=hello.txt');
    assert.equal(onFile.status, 400);
    assert.equal(onFile.json.error, 'not_dir');
  });

  test('stat: file, folder, missing', async () => {
    const file = await call('GET', '/api/fs/stat?path=hello.txt');
    assert.equal(file.status, 200);
    assert.equal(file.json.kind, 'file');
    assert.equal(file.json.size, 6);
    assert.ok(Number.isInteger(file.json.mtime));
    assert.deepEqual((await call('GET', '/api/fs/stat?path=src')).json, { kind: 'dir' });
    assert.deepEqual((await call('GET', '/api/fs/stat?path=')).json, { kind: 'dir' });
    const missing = await call('GET', '/api/fs/stat?path=nope.txt');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'not_found');
  });

  test('read: raw bytes, missing, folder', async () => {
    const bytes = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0]);
    write('bytes.bin', bytes);
    const res = await call('GET', '/api/fs/read?path=bytes.bin');
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'application/octet-stream');
    assert.ok(res.body.equals(bytes));
    assert.equal((await call('GET', '/api/fs/read?path=nope.bin')).status, 404);
    const dir = await call('GET', '/api/fs/read?path=src');
    assert.equal(dir.status, 400);
    assert.equal(dir.json.error, 'is_dir');
  });

  test('read: 5 MB is the limit', async () => {
    write('five.bin', Buffer.alloc(5 * MB, 1));
    write('five-plus.bin', Buffer.alloc(5 * MB + 1, 1));
    const ok = await call('GET', '/api/fs/read?path=five.bin');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.length, 5 * MB);
    const over = await call('GET', '/api/fs/read?path=five-plus.bin');
    assert.equal(over.status, 413);
    assert.equal(over.json.error, 'too_large');
    fs.rmSync(path.join(root, 'five.bin'));
    fs.rmSync(path.join(root, 'five-plus.bin'));
  });

  test('write: creates parent folders, keeps bytes as they are', async () => {
    const bytes = Buffer.from([0, 200, 13, 10, 0, 255]);
    const res = await call('PUT', '/api/fs/write?path=new/deep/er/file.bin', { body: bytes });
    assert.deepEqual([res.status, res.json], [200, { ok: true }]);
    assert.ok(fs.readFileSync(path.join(root, 'new/deep/er/file.bin')).equals(bytes));
    assert.equal((await call('PUT', '/api/fs/write?path=new/empty.txt')).status, 200);
    assert.equal(fs.readFileSync(path.join(root, 'new/empty.txt'), 'utf8'), '');
  });

  test('Unicode names, spaces and a plus sign survive the trip', async () => {
    const name = 'ünï cödé/日本語 файл+plus & more #1.txt';
    assert.equal((await call('PUT', `/api/fs/write?path=${q(name)}`, { body: 'héllo ✓' })).status, 200);
    assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), 'héllo ✓');
    assert.equal((await call('GET', `/api/fs/read?path=${q(name)}`)).text, 'héllo ✓');
    assert.equal((await call('GET', `/api/fs/stat?path=${q(name)}`)).json.kind, 'file');
    assert.deepEqual((await call('GET', `/api/fs/list?path=${q('ünï cödé')}`)).json.entries.map((e) => e.name), ['日本語 файл+plus & more #1.txt']);
    assert.equal((await call('DELETE', `/api/fs/remove?path=${q('ünï cödé')}`)).status, 200);
  });

  test('write: an overwrite is atomic, keeps the mode and leaves no temporary file', async () => {
    const a = Buffer.alloc(MB, 0x61);
    const b = Buffer.alloc(MB, 0x62);
    write('atomic/file.txt', a);
    fs.chmodSync(path.join(root, 'atomic/file.txt'), 0o755);
    let writing = true;
    const writer = (async () => {
      for (let i = 0; i < 12; i++) assert.equal((await call('PUT', '/api/fs/write?path=atomic/file.txt', { body: i % 2 ? a : b })).status, 200);
      writing = false;
    })();
    let reads = 0;
    while (writing) {
      const seen = fs.readFileSync(path.join(root, 'atomic/file.txt'));
      assert.equal(seen.length, MB, 'never a half-written file');
      assert.ok(seen.every((byte) => byte === seen[0]), 'never a mix of old and new');
      reads++;
      await sleep(1);
    }
    await writer;
    assert.ok(reads > 3);
    assert.deepEqual(fs.readdirSync(path.join(root, 'atomic')), ['file.txt']);
    if (POSIX) assert.equal(fs.statSync(path.join(root, 'atomic/file.txt')).mode & 0o777, 0o755);
  });

  test('write: a folder or the root cannot be written as a file', async () => {
    for (const p of ['src', '', '/']) {
      const res = await call('PUT', `/api/fs/write?path=${q(p)}`, { body: 'x' });
      assert.equal(res.status, 400, `"${p}"`);
      assert.equal(res.json.error, 'is_dir');
    }
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')), []);
    assert.ok(fs.statSync(path.join(root, 'src')).isDirectory());
  });

  test('mkdir: nested, again, and over a file', async () => {
    assert.deepEqual((await call('POST', '/api/fs/mkdir?path=made/a/b/c')).json, { ok: true });
    assert.ok(fs.statSync(path.join(root, 'made/a/b/c')).isDirectory());
    assert.equal((await call('POST', '/api/fs/mkdir?path=made/a/b/c')).status, 200);
    assert.equal((await call('POST', '/api/fs/mkdir?path=')).status, 200);
    const overFile = await call('POST', '/api/fs/mkdir?path=hello.txt');
    assert.equal(overFile.status, 409);
    assert.equal(overFile.json.error, 'exists');
  });

  test('rename: a file, a folder, into a new folder', async () => {
    write('ren/a.txt', 'A');
    write('ren/dir/inner.txt', 'I');
    assert.deepEqual((await call('POST', '/api/fs/rename?from=ren/a.txt&to=ren/b.txt')).json, { ok: true });
    assert.equal(fs.readFileSync(path.join(root, 'ren/b.txt'), 'utf8'), 'A');
    assert.ok(!fs.existsSync(path.join(root, 'ren/a.txt')));
    assert.equal((await call('POST', '/api/fs/rename?from=ren/dir&to=ren/moved/there/dir')).status, 200);
    assert.equal(fs.readFileSync(path.join(root, 'ren/moved/there/dir/inner.txt'), 'utf8'), 'I');
  });

  test('rename: 409 when the target exists, 404 when the source does not', async () => {
    write('ren2/a.txt', 'A');
    write('ren2/b.txt', 'B');
    fs.mkdirSync(path.join(root, 'ren2/dir'));
    for (const to of ['ren2/b.txt', 'ren2/dir', 'ren2/a.txt']) {
      const res = await call('POST', `/api/fs/rename?from=ren2/a.txt&to=${to}`);
      assert.equal(res.status, 409, to);
      assert.equal(res.json.error, 'exists');
    }
    assert.equal(fs.readFileSync(path.join(root, 'ren2/b.txt'), 'utf8'), 'B');
    assert.equal(fs.readFileSync(path.join(root, 'ren2/a.txt'), 'utf8'), 'A');
    assert.equal((await call('POST', '/api/fs/rename?from=ren2/nope.txt&to=ren2/c.txt')).status, 404);
    assert.equal((await call('POST', '/api/fs/rename?from=ren2&to=ren2/inside-itself')).status, 400);
  });

  test('remove: a file, a folder with its contents, a missing path', async () => {
    write('gone/file.txt', 'x');
    write('gone/dir/a/b/c.txt', 'x');
    write('gone/dir/d.txt', 'x');
    assert.deepEqual((await call('DELETE', '/api/fs/remove?path=gone/file.txt')).json, { ok: true });
    assert.ok(!fs.existsSync(path.join(root, 'gone/file.txt')));
    assert.equal((await call('DELETE', '/api/fs/remove?path=gone/dir')).status, 200);
    assert.ok(!fs.existsSync(path.join(root, 'gone/dir')));
    assert.ok(fs.existsSync(path.join(root, 'gone')));
    assert.equal((await call('DELETE', '/api/fs/remove?path=gone/nope')).status, 404);
  });

  test('the root itself cannot be removed, renamed or replaced', async () => {
    for (const p of ['', '/', '.', './', 'src/..', '//', '\\']) {
      const res = await call('DELETE', `/api/fs/remove?path=${q(p)}`);
      assert.equal(res.status, 403, `remove "${p}"`);
      assert.equal(res.json.error, 'denied');
    }
    assert.equal((await call('DELETE', '/api/fs/remove')).status, 403);
    for (const url of ['/api/fs/rename?from=&to=elsewhere', '/api/fs/rename?from=src&to=', '/api/fs/rename?to=elsewhere', '/api/fs/rename']) {
      const res = await call('POST', url);
      assert.equal(res.status, 403, url);
      assert.equal(res.json.error, 'denied');
    }
    assert.ok(fs.existsSync(path.join(root, 'hello.txt')) && fs.existsSync(path.join(root, 'src/app.js')));
    assert.ok(!fs.existsSync(path.join(root, 'elsewhere')));
  });
});

/* ───────────────────────── paths that try to leave ───────────────────────── */

describe('paths', () => {
  test('normalizePath follows ENGINE.md section 10', () => {
    const ok = (input, expected) => assert.deepEqual(normalizePath(input), { ok: true, path: expected }, JSON.stringify(input));
    ok('', '');
    ok('/', '');
    ok('.', '');
    ok('./', '');
    ok('src/a.ts', 'src/a.ts');
    ok('/src/a.ts', 'src/a.ts');
    ok('///src//a.ts', 'src/a.ts');
    ok('./././src/./a.ts', 'src/a.ts');
    ok('src\\lib\\a.ts', 'src/lib/a.ts');
    ok('a/b/../c', 'a/c');
    ok('a/b/../../c', 'c');
    ok('a/..', '');
    ok('/etc/passwd', 'etc/passwd');
    ok('a/~/b', 'a/~/b');
    ok('..a/b..', '..a/b..');
    ok('...', '...');
    ok('日本/ü', '日本/ü');
    const bad = (input, error) => {
      const result = normalizePath(input);
      assert.equal(result.ok, false, JSON.stringify(input));
      if (error) assert.equal(result.error, error);
    };
    for (const input of ['..', '../x', 'a/../..', 'a/../../b', '/..', './..', '..\\x', 'a\\..\\..\\b', '/a/b/../../../c']) bad(input, 'path leaves the project');
    for (const input of ['a\0b', '\0', 'a\nb', 'a\tb', 'a\rb', 'a\u001fb', 'a\u007fb', 'C:', 'C:\\x', 'c:/x', 'z:x', '~', '~/x', '~root/x', 42, null, undefined, ['a']]) bad(input);
  });

  test('"../x", "..%2Fx", "a/../../b", backslashes and other ways out are refused everywhere', async () => {
    const ways = ['../x', '..%2Fx', '%2e%2e/x', '%2E%2E%2Fx', 'a/../../b', '..', '../', 'src/../../outside/secret.txt', '..%5Cx', '..\\x', 'src%5C..%5C..%5Cx', '/../x', './../x', '../outside/secret.txt', '..%2Foutside%2Fsecret.txt'];
    for (const way of ways) {
      const tries = [['GET', `/api/fs/read?path=${way}`], ['GET', `/api/fs/stat?path=${way}`], ['GET', `/api/fs/list?path=${way}`], ['PUT', `/api/fs/write?path=${way}`],
        ['POST', `/api/fs/mkdir?path=${way}`], ['DELETE', `/api/fs/remove?path=${way}`], ['POST', `/api/fs/rename?from=${way}&to=stolen.txt`], ['POST', `/api/fs/rename?from=hello.txt&to=${way}`]];
      for (const [method, url] of tries) {
        const res = await call(method, url, { body: method === 'PUT' ? 'pwned' : undefined });
        assert.equal(res.status, 400, `${method} ${url}`);
        assert.equal(res.json.error, 'bad_path');
        assert.ok(!res.text.includes('TOP SECRET'));
      }
      const viaShell = await call('POST', '/api/exec', { body: JSON.stringify({ command: 'pwd', cwd: decodeURIComponent(way) }) });
      assert.equal(viaShell.status, 400, `exec cwd ${way}`);
    }
    assert.deepEqual(fs.readdirSync(tmp).sort(), ['outside', 'project', 'secret.txt', 'ui']);
    assert.deepEqual(fs.readdirSync(outside).sort(), ['dir', 'secret.txt']);
    assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'TOP SECRET\n');
    assert.ok(fs.existsSync(path.join(root, 'hello.txt')) && !fs.existsSync(path.join(root, 'stolen.txt')));
  });

  test('"/etc/passwd" means etc/passwd inside the root', async () => {
    for (const p of ['/etc/passwd', '%2Fetc%2Fpasswd', '//etc//passwd', '\\etc\\passwd', './etc/./passwd']) {
      const res = await call('GET', `/api/fs/read?path=${p.includes('%') ? p : q(p)}`);
      assert.equal(res.status, 200, p);
      assert.equal(res.text, 'inside the project\n');
    }
    assert.equal((await call('PUT', `/api/fs/write?path=${q('/tmp/uc-abs-write.txt')}`, { body: 'x' })).status, 200);
    assert.equal(fs.readFileSync(path.join(root, 'tmp/uc-abs-write.txt'), 'utf8'), 'x');
  });

  test('a NUL byte, control characters, a drive prefix and "~" are refused', async () => {
    for (const p of ['a%00b', '%00', 'hello.txt%00.png', 'a%0Ab', 'a%09b', 'a%7Fb', 'C:%5CWindows', 'c:/x', '~', '~/.ssh/id_rsa', '~root']) {
      for (const [method, url] of [['GET', `/api/fs/read?path=${p}`], ['PUT', `/api/fs/write?path=${p}`], ['GET', `/api/fs/list?path=${p}`], ['DELETE', `/api/fs/remove?path=${p}`]]) {
        const res = await call(method, url, { body: method === 'PUT' ? 'x' : undefined });
        assert.equal(res.status, 400, `${method} ${url}`);
        assert.equal(res.json.error, 'bad_path');
      }
    }
  });

  test('a path is decoded once, not twice', async () => {
    const res = await call('PUT', '/api/fs/write?path=%252e%252e%252Fx', { body: 'literal' });
    assert.equal(res.status, 200);
    assert.equal(fs.readFileSync(path.join(root, '%2e%2e%2Fx'), 'utf8'), 'literal');
    assert.ok(!fs.existsSync(path.join(tmp, 'x')));
  });

  test('a link to a folder outside the root: read, write, list, stat and the rest are refused', { skip: !POSIX }, async () => {
    const tries = [
      ['GET', '/api/fs/list?path=out-dir'], ['GET', '/api/fs/list?path=out-dir/dir'], ['GET', '/api/fs/stat?path=out-dir'], ['GET', '/api/fs/stat?path=out-dir/secret.txt'],
      ['GET', '/api/fs/read?path=out-dir/secret.txt'], ['GET', '/api/fs/read?path=out-dir/dir/inner.txt'], ['PUT', '/api/fs/write?path=out-dir/secret.txt'], ['PUT', '/api/fs/write?path=out-dir/new.txt'],
      ['PUT', '/api/fs/write?path=out-dir/new/deep.txt'], ['POST', '/api/fs/mkdir?path=out-dir/made'], ['DELETE', '/api/fs/remove?path=out-dir/secret.txt'], ['DELETE', '/api/fs/remove?path=out-dir/dir'],
      ['POST', '/api/fs/rename?from=out-dir/secret.txt&to=stolen.txt'], ['POST', '/api/fs/rename?from=hello.txt&to=out-dir/planted.txt'], ['GET', '/api/fs/read?path=out-dir/missing.txt'], ['GET', '/api/fs/stat?path=out-dir/missing.txt'],
    ];
    for (const [method, url] of tries) {
      const res = await call(method, url, { body: method === 'PUT' ? 'pwned' : undefined });
      assert.equal(res.status, 403, `${method} ${url}`);
      assert.equal(res.json.error, 'outside');
      assert.ok(!res.text.includes('SECRET') && !res.text.includes('inner'));
    }
    assert.equal((await call('POST', '/api/exec', { body: JSON.stringify({ command: 'cat secret.txt', cwd: 'out-dir' }) })).status, 403);
    assert.deepEqual(fs.readdirSync(outside).sort(), ['dir', 'secret.txt']);
    assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'TOP SECRET\n');
    assert.ok(fs.existsSync(path.join(root, 'hello.txt')) && !fs.existsSync(path.join(root, 'stolen.txt')));
  });

  test('a link to a file outside the root cannot be read or written through', { skip: !POSIX }, async () => {
    for (const [method, url] of [['GET', '/api/fs/read?path=out-file'], ['GET', '/api/fs/stat?path=out-file'], ['PUT', '/api/fs/write?path=out-file'], ['GET', '/api/fs/list?path=out-file'], ['POST', '/api/fs/mkdir?path=out-file']]) {
      const res = await call(method, url, { body: method === 'PUT' ? 'pwned' : undefined });
      assert.equal(res.status, 403, `${method} ${url}`);
      assert.ok(!res.text.includes('SECRET'));
    }
    assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'TOP SECRET\n');
    assert.ok(fs.lstatSync(path.join(root, 'out-file')).isSymbolicLink(), 'the link was not replaced by a file');
  });

  test('a listing shows such links by name only, and says nothing about what they point to', { skip: !POSIX }, async () => {
    const entries = (await call('GET', '/api/fs/list')).json.entries;
    const pick = (name) => entries.find((e) => e.name === name);
    assert.deepEqual(pick('out-dir'), { name: 'out-dir', kind: 'file' });
    assert.deepEqual(pick('out-file'), { name: 'out-file', kind: 'file' });
    assert.deepEqual(pick('broken'), { name: 'broken', kind: 'file' });
    assert.equal(pick('in-file').size, 6);
    assert.deepEqual(pick('in-dir'), { name: 'in-dir', kind: 'dir' });
  });

  test('a link that stays inside the root can be read through but not written through', { skip: !POSIX }, async () => {
    assert.equal((await call('GET', '/api/fs/read?path=in-file')).text, 'hello\n');
    assert.equal((await call('GET', '/api/fs/read?path=in-dir/app.js')).text, 'console.log(1);\n');
    assert.deepEqual((await call('GET', '/api/fs/list?path=in-dir')).json.entries.map((e) => e.name), ['lib', 'app.js']);
    for (const [method, url] of [['PUT', '/api/fs/write?path=in-file'], ['PUT', '/api/fs/write?path=in-dir/app.js'], ['PUT', '/api/fs/write?path=in-dir/new.js'], ['POST', '/api/fs/mkdir?path=in-dir/made'], ['DELETE', '/api/fs/remove?path=in-dir/app.js'], ['POST', '/api/fs/rename?from=in-dir/app.js&to=x.js']]) {
      const res = await call(method, url, { body: 'changed' });
      assert.equal(res.status, 403, `${method} ${url}`);
    }
    assert.equal(fs.readFileSync(path.join(root, 'hello.txt'), 'utf8'), 'hello\n');
    assert.equal(fs.readFileSync(path.join(root, 'src/app.js'), 'utf8'), 'console.log(1);\n');
  });

  test('a broken link is refused, not reported as missing', { skip: !POSIX }, async () => {
    for (const [method, url] of [['GET', '/api/fs/read?path=broken'], ['GET', '/api/fs/stat?path=broken'], ['PUT', '/api/fs/write?path=broken']]) {
      assert.equal((await call(method, url, { body: 'x' })).status, 403, `${method} ${url}`);
    }
    assert.ok(!fs.existsSync(path.join(outside, 'nothing-here')));
  });

  test('removing or renaming a link acts on the link, never on its target', { skip: !POSIX }, async () => {
    fs.symlinkSync(outside, path.join(root, 'temp-link'));
    assert.equal((await call('POST', '/api/fs/rename?from=temp-link&to=temp-link-2')).status, 200);
    assert.ok(fs.lstatSync(path.join(root, 'temp-link-2')).isSymbolicLink());
    assert.equal((await call('DELETE', '/api/fs/remove?path=temp-link-2')).status, 200);
    assert.ok(!fs.existsSync(path.join(root, 'temp-link-2')));
    assert.deepEqual(fs.readdirSync(outside).sort(), ['dir', 'secret.txt']);
    assert.equal((await call('POST', '/api/fs/rename?from=hello.txt&to=out-file')).status, 409);
  });
});

/* ─────────────────────────────── tree ─────────────────────────────── */

describe('tree and ignore rules', () => {
  let treeRoot;
  let treeBridge;
  before(async () => {
    treeRoot = path.join(tmp, 'tree');
    const files = ['src/a.ts', 'src/deep/b.ts', 'README.md', 'node_modules/pkg/index.js', 'src/node_modules/x.js', '.git/config', 'dist/out.js', 'build/x.txt', 'coverage/lcov.info',
      'bazel-out/x', 'bazel-bin/y', '.DS_Store', 'src/.DS_Store', 'target/debug/app', '.venv/lib/x.py', 'pkg/__pycache__/m.pyc', 'logs/app.log', 'logs/keep.log', 'secret/key.txt',
      'sub/secret/ok.txt', 'tmp/a.txt', 'notes/tmp', 'x.pyc', 'y.pyo', 'z.py', 'docs/gen/api.md', 'docs/a/b/api.md', 'docs/api.md', 'docs/guide.md', 'ünï/файл.txt', 'a.txt', 'a/b.txt'];
    for (const file of files) write(file, 'x', treeRoot);
    write('.gitignore', ['# a comment', '', '*.log', '!keep.log', '/secret/', 'tmp/', '*.py[co]', 'docs/**/api.md', '!build/', '   ', '\\#not-a-comment'].join('\r\n'), treeRoot);
    if (POSIX) {
      fs.symlinkSync(path.join(treeRoot, 'src'), path.join(treeRoot, 'link-to-src'));
      fs.symlinkSync(outside, path.join(treeRoot, 'link-out'));
      fs.symlinkSync(treeRoot, path.join(treeRoot, 'src', 'loop'));
    }
    treeBridge = await startBridge({ root: treeRoot, ui, port: 0, log: () => {} });
  });
  after(() => treeBridge.close());

  test('tree lists every file outside the default ignore list and the root .gitignore, sorted by path', async () => {
    const res = await call('GET', '/api/fs/tree', { bridge: treeBridge });
    assert.equal(res.status, 200);
    assert.equal(res.json.truncated, false);
    const expected = ['.gitignore', 'README.md', 'a.txt', 'a/b.txt', 'build/x.txt', 'docs/guide.md', 'logs/keep.log', 'notes/tmp', 'src/a.ts', 'src/deep/b.ts', 'sub/secret/ok.txt', 'z.py', 'ünï/файл.txt'];
    assert.deepEqual(res.json.files.map((f) => f.path), expected);
    for (const file of res.json.files) {
      assert.equal(file.size, file.path === '.gitignore' ? fs.statSync(path.join(treeRoot, '.gitignore')).size : 1);
      assert.ok(Number.isInteger(file.mtime));
    }
    assert.ok(!res.text.includes('SECRET') && !res.text.includes('inner.txt'));
  });

  test('list still shows ignored entries', async () => {
    const names = (await call('GET', '/api/fs/list', { bridge: treeBridge })).json.entries.map((e) => e.name);
    for (const name of ['node_modules', '.git', 'dist', 'logs']) assert.ok(names.includes(name), name);
  });

  test('tree stops at 20,000 files and says so', async () => {
    const big = path.join(tmp, 'big-tree');
    fs.mkdirSync(path.join(big, 'many'), { recursive: true });
    for (let i = 0; i < 20003; i++) fs.writeFileSync(path.join(big, 'many', `f${String(i).padStart(5, '0')}.txt`), '');
    const bigBridge = await startBridge({ root: big, ui, port: 0, log: () => {} });
    try {
      const res = await call('GET', '/api/fs/tree', { bridge: bigBridge });
      assert.equal(res.json.files.length, 20000);
      assert.equal(res.json.truncated, true);
    } finally {
      await bigBridge.close();
      fs.rmSync(big, { recursive: true, force: true });
    }
  });

  test('the default ignore list is the one in ENGINE.md', () => {
    assert.deepEqual(DEFAULT_IGNORES, ['.git/', 'node_modules/', 'dist/', 'build/', 'out/', 'target/', '.next/', '.nuxt/', '.svelte-kit/', '.cache/', '.venv/', 'venv/', '__pycache__/', 'coverage/', '.idea/', '.gradle/', '.DS_Store', 'bazel-*/']);
    const rules = parseIgnore(DEFAULT_IGNORES);
    for (const dir of ['.git', 'node_modules', 'a/b/node_modules', 'dist', 'x/dist', 'bazel-out', 'bazel-', 'deep/er/bazel-bin', '__pycache__', '.venv', 'venv']) assert.equal(isIgnored(rules, dir, true), true, dir);
    for (const file of ['.DS_Store', 'a/.DS_Store']) assert.equal(isIgnored(rules, file, false), true, file);
    for (const [rel, isDir] of [['dist', false], ['node_modules', false], ['src', true], ['distance', true], ['my-dist', true], ['bazel', true], ['.gitignore', false], ['.github', true], ['a/.DS_Store2', false]]) assert.equal(isIgnored(rules, rel, isDir), false, rel);
  });

  test('the .gitignore subset: anchors, folders only, wildcards, sets, "**", the last rule wins', () => {
    const says = (lines, rel, isDir = false) => isIgnored(parseIgnore(lines), rel, isDir);
    assert.equal(says(['*.log'], 'a.log'), true);
    assert.equal(says(['*.log'], 'deep/er/a.log'), true);
    assert.equal(says(['*.log'], 'a.logs'), false);
    assert.equal(says(['*.log', '!keep.log'], 'x/keep.log'), false);
    assert.equal(says(['!keep.log', '*.log'], 'x/keep.log'), true);
    assert.equal(says(['/top.txt'], 'top.txt'), true);
    assert.equal(says(['/top.txt'], 'sub/top.txt'), false);
    assert.equal(says(['a/b'], 'a/b'), true);
    assert.equal(says(['a/b'], 'x/a/b'), false);
    assert.equal(says(['out/'], 'out', true), true);
    assert.equal(says(['out/'], 'out', false), false);
    assert.equal(says(['out/'], 'x/out', true), true);
    assert.equal(says(['?.txt'], 'a.txt'), true);
    assert.equal(says(['?.txt'], 'ab.txt'), false);
    assert.equal(says(['?.txt'], '😀.txt'), true);
    assert.equal(says(['*.py[cod]'], 'm.pyc'), true);
    assert.equal(says(['*.py[cod]'], 'm.py'), false);
    assert.equal(says(['[a-c]x'], 'bx'), true);
    assert.equal(says(['[a-c]x'], 'dx'), false);
    assert.equal(says(['[!a-c]x'], 'dx'), true);
    assert.equal(says(['[!a-c]x'], 'ax'), false);
    assert.equal(says(['[Bb]in/'], 'Bin', true), true);
    assert.equal(says(['**/gen'], 'gen', true), true);
    assert.equal(says(['**/gen'], 'a/b/gen', true), true);
    assert.equal(says(['a/**/z'], 'a/z'), true);
    assert.equal(says(['a/**/z'], 'a/b/c/z'), true);
    assert.equal(says(['a/**/z'], 'b/a/z'), false);
    assert.equal(says(['a/**'], 'a/x/y'), true);
    assert.equal(says(['a/**'], 'a', true), false);
    assert.equal(says(['*'], 'anything/at/all'), true);
    assert.equal(says(['a*b*c'], 'aXbYc'), true);
    assert.equal(says(['a*b*c'], 'aXbY'), false);
    assert.equal(says(['*a*'], 'bbb'), false);
    assert.equal(says(['file.txt'], 'file_txt'), false, 'a dot is a dot');
    assert.equal(says(['a+b(c)|d$'], 'a+b(c)|d$'), true, 'other signs mean themselves');
    assert.equal(says(['# comment', '', '   '], '# comment'), false);
    assert.deepEqual(parseIgnore(['', '#x', '/', '   ']), []);
  });

  test('a hostile pattern cannot stall the matcher', () => {
    const rules = parseIgnore(['*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b', '**/a/**/a/**/a/**/a/**/a/**/a/**/a/**/b', `${'*a'.repeat(200)}b`]);
    const started = Date.now();
    assert.equal(isIgnored(rules, 'a'.repeat(5000), false), false);
    assert.equal(isIgnored(rules, Array(400).fill('a').join('/'), false), false);
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  });
});

/* ─────────────────────────────── shell ─────────────────────────────── */

describe('exec', { skip: !POSIX }, () => {
  test('output and exit code, as JSON lines', async () => {
    const { res, lines, out, exit } = await run('echo hi');
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'application/x-ndjson');
    assert.equal(out, 'hi\n');
    assert.deepEqual(exit, { kind: 'exit', code: 0 });
    assert.deepEqual(lines, [{ kind: 'out', data: 'hi\n' }, { kind: 'exit', code: 0 }]);
  });

  test('stderr and a non-zero exit code', async () => {
    const { out, err, exit } = await run('echo before; echo oops >&2; exit 3');
    assert.equal(out, 'before\n');
    assert.equal(err, 'oops\n');
    assert.deepEqual(exit, { kind: 'exit', code: 3 });
    assert.deepEqual((await run('no-such-command-uc-test')).exit, { kind: 'exit', code: 127 });
  });

  test('it is a real shell: pipes, variables, several commands', async () => {
    const { out, exit } = await run('X=5; printf "a\\nb\\nc\\n" | wc -l | tr -d " "; echo "$((X * 2))"; cat');
    assert.equal(out, '3\n10\n');
    assert.equal(exit.code, 0, 'stdin is closed, so cat ends at once');
  });

  test('the working folder is the root, or the cwd inside it', async () => {
    assert.equal((await run('pwd')).out, `${root}\n`);
    assert.equal((await run('pwd', { cwd: 'sub' })).out, `${path.join(root, 'sub')}\n`);
    assert.equal((await run('pwd', { cwd: '/src//lib/' })).out, `${path.join(root, 'src/lib')}\n`);
    const missing = await call('POST', '/api/exec', { body: JSON.stringify({ command: 'pwd', cwd: 'no-such-folder' }) });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error, 'not_dir');
    assert.equal((await call('POST', '/api/exec', { body: JSON.stringify({ command: 'pwd', cwd: 'hello.txt' }) })).status, 400);
    assert.equal((await call('POST', '/api/exec', { body: JSON.stringify({ command: 'pwd', cwd: '..' }) })).status, 400);
    assert.equal((await call('POST', '/api/exec', { body: JSON.stringify({ command: 'pwd', cwd: 7 }) })).status, 400);
  });

  test('bad requests are refused before anything runs', async () => {
    for (const body of ['', 'not json', '[]', '"echo hi"', '{}', '{"command":""}', '{"command":"   "}', '{"command":5}', '{"command":["echo","hi"]}', JSON.stringify({ command: 'echo a\0b' })]) {
      const res = await call('POST', '/api/exec', { body });
      assert.equal(res.status, 400, body);
      assert.equal(res.json.error, 'bad_request');
    }
  });

  test('the command gets the environment, without the bridge token', async () => {
    process.env.UC_TOKEN = 'secret-from-the-parent';
    process.env.UC_TEST_KEEP = 'kept';
    process.env.MY_API_KEY = 'users-own-key';
    try {
      const { out } = await run('echo "[$UC_TOKEN][$UC_TEST_KEEP][$MY_API_KEY]"; env | grep -c "^UC_TOKEN=" || true');
      assert.equal(out, '[][kept][users-own-key]\n0\n');
      assert.ok(!out.includes(bridge.token));
    } finally {
      delete process.env.UC_TOKEN;
      delete process.env.UC_TEST_KEEP;
      delete process.env.MY_API_KEY;
    }
  });

  test('a character split across two chunks arrives whole', async () => {
    const { out, lines } = await run("printf '\\342\\202'; sleep 0.3; printf '\\254 \\360\\237'; sleep 0.3; printf '\\230\\200\\n'");
    assert.equal(out, '€ 😀\n');
    assert.ok(!lines.some((line) => (line.data ?? '').includes('\ufffd')));
  });

  test('the timeout stops the command', async () => {
    const started = Date.now();
    const { out, err, exit } = await run('echo $$; exec sleep 30', { timeoutMs: 300 });
    assert.ok(Date.now() - started < 4000);
    const pid = Number(out);
    assert.ok(pid > 1);
    assert.deepEqual(exit, { kind: 'exit', code: null });
    assert.match(err, /\[bridge\] Stopped: the command ran longer than 0\.3 s\./);
    assert.ok(await waitFor(() => !isAlive(pid)), 'the process is gone');
  });

  test('a command that ignores SIGTERM is killed two seconds later', async () => {
    const started = Date.now();
    const { out, exit } = await run("trap '' TERM; echo $$; sleep 30; echo survived", { timeoutMs: 200 });
    const took = Date.now() - started;
    assert.ok(took >= 2000 && took < 6000, `took ${took} ms`);
    assert.ok(!out.includes('survived'));
    assert.deepEqual(exit, { kind: 'exit', code: null });
    assert.ok(await waitFor(() => !isAlive(Number(out))));
  });

  test('closing the connection kills the whole process group', async () => {
    const pids = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: bridge.port, method: 'POST', path: '/api/exec', headers: { 'x-uc-token': bridge.token }, agent: false }, (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
          if (!text.includes('\n')) return;
          const first = JSON.parse(text.split('\n')[0]);
          req.destroy(); // the page goes away
          resolve(first.data.trim().split(' ').map(Number));
        });
        res.on('error', () => {});
      });
      req.on('error', () => {});
      req.setTimeout(10000, () => reject(new Error('no output')));
      req.end(JSON.stringify({ command: 'sleep 31 & echo "$! $$"; wait' }));
    });
    assert.equal(pids.length, 2);
    assert.ok(pids.every((pid) => pid > 1));
    assert.ok(await waitFor(() => pids.every((pid) => !isAlive(pid)), 5000), 'the shell and the background sleep are both gone');
  });

  test('output is cut at 2 MB, with a note, and the command still finishes', async () => {
    const { lines, out, err, exit } = await run("head -c 3000000 /dev/zero | tr '\\0' 'a'; echo done >&2");
    assert.equal(Buffer.byteLength(out), 2 * MB);
    assert.ok(/^a+$/.test(out));
    assert.equal(err, '\n[bridge] The output was cut at 2 MB.\n');
    assert.deepEqual(exit, { kind: 'exit', code: 0 });
    assert.equal(lines.at(-2).kind, 'err');
  });

  test('exactly 2 MB is not reported as cut', async () => {
    const { out, err, exit } = await run(`head -c ${2 * MB} /dev/zero | tr '\\0' 'b'`);
    assert.equal(Buffer.byteLength(out), 2 * MB);
    assert.equal(err, '');
    assert.equal(exit.code, 0);
  });

  test('unless the shell is asked for, /api/exec does not exist and info says so', async () => {
    for (const options of [{}, { shell: false }, { shell: 'yes' }, { shell: 1 }]) {
      const off = await startBridge({ root, ui, port: 0, log: () => {}, ...options });
      try {
        assert.equal((await call('GET', '/api/info', { bridge: off })).json.caps.shell, false);
        const res = await call('POST', '/api/exec', { bridge: off, body: JSON.stringify({ command: 'echo ran > shell-was-off.txt' }) });
        assert.equal(res.status, 404);
        assert.equal(res.json.error, 'not_found');
        assert.equal((await call('GET', '/api/fs/read?path=hello.txt', { bridge: off })).status, 200, 'files still work');
      } finally {
        await off.close();
      }
    }
    await sleep(150);
    assert.ok(!fs.existsSync(path.join(root, 'shell-was-off.txt')));
  });

  test('closing the bridge stops the commands that are running', async () => {
    const own = await startBridge({ root, ui, port: 0, shell: true, log: () => {} });
    let pid = 0;
    let ended = false;
    const req = http.request({ host: '127.0.0.1', port: own.port, method: 'POST', path: '/api/exec', headers: { 'x-uc-token': own.token }, agent: false }, (res) => {
      res.on('data', (chunk) => (pid ||= Number(JSON.parse(String(chunk).split('\n')[0]).data)));
      res.on('end', () => (ended = true));
      res.on('error', () => {});
    });
    req.on('error', () => {});
    req.end(JSON.stringify({ command: 'echo $$; exec sleep 30' }));
    assert.ok(await waitFor(() => pid > 1), 'the command started');
    assert.ok(isAlive(pid));
    const started = Date.now();
    await own.close();
    assert.ok(Date.now() - started < 3000);
    assert.ok(!isAlive(pid), 'the command is gone when close() returns');
    assert.ok(await waitFor(() => ended), 'the reply was ended, not left hanging');
  });
});

/* ─────────────────────────────── proxy ─────────────────────────────── */

describe('proxy: the rules as plain functions', () => {
  const allowed = new Set(['api.example.com', 'localhost', '127.0.0.1', '10.0.0.5', '[::1]', 'evil.localhost']);
  const refuses = (url, status, code) => assert.throws(() => checkProxyUrl(url, allowed), (err) => err.status === status && err.code === code, url);

  test('only https addresses of listed hosts on port 443 pass', () => {
    assert.equal(checkProxyUrl('https://api.example.com/v1/chat/completions?x=1', allowed).hostname, 'api.example.com');
    assert.equal(checkProxyUrl('https://API.Example.COM:443/v1', allowed).hostname, 'api.example.com');
    refuses('http://api.example.com/v1', 400, 'proxy_url');
    refuses('ftp://api.example.com/v1', 400, 'proxy_url');
    refuses('file:///etc/passwd', 400, 'proxy_url');
    refuses('ws://api.example.com/', 400, 'proxy_url');
    refuses('https://user:pass@api.example.com/', 400, 'proxy_url');
    refuses('https://api.example.com@evil.example/', 400, 'proxy_url');
    refuses('https://api.example.com:8443/', 403, 'proxy_port');
    refuses('https://api.example.com:80/', 403, 'proxy_port');
    refuses('https://other.example.com/', 403, 'proxy_host');
    refuses('https://api.example.com.evil.example/', 403, 'proxy_host');
    refuses('https://evil.example/api.example.com', 403, 'proxy_host');
    refuses('https://api.example.com./', 403, 'proxy_host');
    refuses('https://xapi.example.com/', 403, 'proxy_host');
    for (const bad of ['', 'api.example.com/v1', '/v1/chat', 'https://', '//api.example.com/', null, undefined, 5, {}, ['https://api.example.com/']]) refuses(bad, 400, 'bad_request');
  });

  test('this computer and numeric addresses are refused even when listed', () => {
    for (const url of ['https://localhost/', 'https://LOCALHOST/', 'https://evil.localhost/', 'https://127.0.0.1/', 'https://10.0.0.5/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/',
      'https://2130706433/', 'https://0x7f.1/', 'https://0177.0.0.1/', 'https://127.1/', 'https://8.8.8.8/', 'https://[2606:4700::1]/', 'https://169.254.169.254/latest/meta-data/']) {
      refuses(url, 403, 'proxy_host');
    }
  });

  test('private address ranges', () => {
    for (const ip of ['127.0.0.1', '127.255.255.254', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0', '224.0.0.1', '255.255.255.255',
      '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'febf::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.1.2.3', '::ffff:7f00:1']) assert.equal(isPrivateAddress(ip), true, ip);
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.255.255', '172.32.0.1', '192.167.1.1', '100.63.255.255', '100.128.0.1', '169.253.1.1', '223.255.255.255', '2606:4700::1', '2001:4860:4860::8888', '::ffff:8.8.8.8']) assert.equal(isPrivateAddress(ip), false, ip);
  });

  test('the lookup refuses a name that points at a private address', async () => {
    const look = (name, options = {}) => new Promise((resolve) => publicLookup(name, options, (err, address) => resolve({ err, address })));
    assert.equal((await look('localhost')).err.code, 'UC_PRIVATE');
    assert.equal((await look('localhost', { all: true })).err.code, 'UC_PRIVATE');
    assert.equal((await look('127.0.0.1')).err.code, 'UC_PRIVATE');
    const open = await look('8.8.8.8');
    assert.equal(open.err, null);
    assert.equal(open.address, '8.8.8.8');
  });

  test('the request headers that are dropped, and the ones that are kept', () => {
    const out = filterProxyHeaders({
      Host: 'evil.example', Cookie: 'session=1', Origin: 'http://127.0.0.1:8787', Referer: 'http://127.0.0.1:8787/', 'X-UC-Token': 'the-token', 'x-uc-token': 'again',
      Connection: 'keep-alive, X-Per-Hop', 'X-Per-Hop': 'gone', 'Keep-Alive': 'timeout=5', 'Proxy-Authorization': 'Basic x', 'Proxy-Authenticate': 'x', 'Proxy-Connection': 'x',
      TE: 'trailers', Trailer: 'x', 'Transfer-Encoding': 'chunked', Upgrade: 'websocket', 'Content-Length': '999', 'Accept-Encoding': 'gzip', Expect: '100-continue',
      Authorization: 'Bearer provider-key', 'Content-Type': 'application/json', Accept: 'text/event-stream', 'X-Custom': 'kept', 'HTTP-Referer': 'https://example.com',
    });
    assert.deepEqual(out, { authorization: 'Bearer provider-key', 'content-type': 'application/json', accept: 'text/event-stream', 'x-custom': 'kept', 'http-referer': 'https://example.com' });
    assert.deepEqual(filterProxyHeaders(undefined), {});
    assert.deepEqual(filterProxyHeaders(null), {});
    assert.deepEqual(filterProxyHeaders({}), {});
  });

  test('headers that could smuggle in something else are refused', () => {
    for (const headers of [{ 'x-a': 'ok\r\nx-injected: 1' }, { 'x-a': 'a\nb' }, { 'x-a': 'a\0b' }, { 'bad name': 'x' }, { 'x:y': 'x' }, { '': 'x' }, { 'x-a\r\nx-b': 'x' }, { 'x-a': 5 }, { 'x-a': ['a', 'b'] }, { 'x-a': null }, { 'x-a': {} }, 'text', ['a'], 5]) {
      assert.throws(() => filterProxyHeaders(headers), (err) => err.status === 400, JSON.stringify(headers));
    }
  });

  test('the reply headers that are passed on', () => {
    const out = replyHeaders({
      'content-type': 'text/event-stream', 'retry-after': '3', 'x-ratelimit-remaining-requests': '1', 'ratelimit-limit': '10', 'ratelimit-reset': '5', 'x-ratelimit-reset-tokens': '2s', 'content-encoding': 'gzip',
      'set-cookie': ['a=b'], 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true', location: 'https://evil.example', server: 'x', 'content-length': '5', 'transfer-encoding': 'chunked', 'x-request-id': '1', 'strict-transport-security': 'x',
    });
    assert.deepEqual(out, { 'content-type': 'text/event-stream', 'retry-after': '3', 'x-ratelimit-remaining-requests': '1', 'ratelimit-limit': '10', 'ratelimit-reset': '5', 'x-ratelimit-reset-tokens': '2s', 'content-encoding': 'gzip' });
  });

  test('the allow list is the https hosts of the catalog', () => {
    const catalog = { providers: [{ id: 'a', baseUrl: 'https://api.a.example/v1' }, { id: 'b', baseUrl: 'https://B.Example:443/openai/v1' }, { id: 'local', baseUrl: 'http://localhost:11434/v1' },
      { id: 'c', baseUrl: 'not a url' }, { id: 'd' }, { id: 'e', baseUrl: 5 }, null, 'x', { id: 'f', baseUrl: 'https://api.a.example/other', keyUrl: 'https://keys.example' }] };
    assert.deepEqual([...new Set(catalogHosts(catalog))].sort(), ['api.a.example', 'b.example']);
    for (const empty of [null, undefined, {}, [], 'x', { providers: 'x' }, { providers: {} }]) assert.deepEqual(catalogHosts(empty), []);
  });

  test('the real catalog, when it is there, gives the proxy its hosts', async (t) => {
    const file = path.resolve(path.dirname(BRIDGE), '..', 'web', 'src', 'data', 'catalog.json');
    if (!fs.existsSync(file)) return t.skip('no catalog in this checkout');
    const hosts = catalogHosts(JSON.parse(fs.readFileSync(file, 'utf8')));
    assert.ok(hosts.length > 5);
    for (const host of hosts) assert.ok(!host.includes('localhost') && net.isIP(host) === 0 && host.includes('.'), host);
    const notes = [];
    const real = await startBridge({ root, ui, port: 0, log: (line) => notes.push(line), request: fakeRequest });
    try {
      assert.deepEqual(notes, [], 'nothing to say when the catalog is found');
      const res = await proxyCall({ url: `https://${hosts[0]}/v1/echo` }, real);
      assert.equal(res.status, 200);
      assert.equal((await proxyCall({ url: 'https://api.example.com/v1/echo' }, real)).status, 403, 'a host that is not in the catalog');
    } finally {
      await real.close();
    }
  });
});

describe('proxy: over HTTP', () => {
  test('refusals: not https, not listed, numeric, this computer, another port, bad input', async () => {
    const before = upstreamSeen.length;
    const tries = [
      [{ url: 'http://api.example.com/v1/echo' }, 400, 'proxy_url'], [{ url: 'https://not-listed.example/v1/echo' }, 403, 'proxy_host'], [{ url: 'https://127.0.0.1/v1/echo' }, 403, 'proxy_host'],
      [{ url: 'https://10.0.0.5/' }, 403, 'proxy_host'], [{ url: 'https://[::1]/' }, 403, 'proxy_host'], [{ url: 'https://localhost/v1/echo' }, 403, 'proxy_host'], [{ url: `https://localhost:${upstream.address().port}/v1/echo` }, 403, 'proxy_port'],
      [{ url: 'https://api.example.com:8443/v1/echo' }, 403, 'proxy_port'], [{ url: 'https://u:p@api.example.com/' }, 400, 'proxy_url'], [{ url: 'file:///etc/passwd' }, 400, 'proxy_url'],
      [{}, 400, 'bad_request'], [{ url: 5 }, 400, 'bad_request'], [{ url: 'https://api.example.com/', method: 'CONNECT' }, 400, 'bad_request'], [{ url: 'https://api.example.com/', method: 'TRACE' }, 400, 'bad_request'],
      [{ url: 'https://api.example.com/', body: { a: 1 } }, 400, 'bad_request'], [{ url: 'https://api.example.com/', headers: { 'x-a': 'a\r\nb: c' } }, 400, 'bad_request'], [{ url: 'https://api.example.com/', headers: 'x' }, 400, 'bad_request'],
    ];
    for (const [envelope, status, code] of tries) {
      const res = await proxyCall(envelope);
      assert.equal(res.status, status, JSON.stringify(envelope));
      assert.equal(res.json.error, code, JSON.stringify(envelope));
      assert.equal(res.headers['x-uc-upstream'], undefined);
    }
    for (const body of ['', 'nope', '[]', 'null']) assert.equal((await call('POST', '/api/proxy', { body })).status, 400);
    assert.equal(upstreamSeen.length, before, 'nothing reached the provider');
  });

  test('a request is passed on with its method, body and headers, minus the dropped ones', async () => {
    requestOptions.length = 0;
    const headers = { Authorization: 'Bearer provider-key', 'Content-Type': 'application/json', Cookie: 'bridge=1', Origin: 'http://127.0.0.1', Referer: 'http://127.0.0.1/', Host: 'evil.example', 'x-uc-token': bridge.token, Connection: 'x-drop-me', 'X-Drop-Me': '1', 'X-Keep': 'yes' };
    const res = await proxyCall({ url: 'https://api.example.com/v1/echo?stream=1&q=a%20b', method: 'post', headers, body: '{"model":"m","messages":[{"role":"user","content":"héllo"}]}' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-uc-upstream'], '1');
    assert.equal(res.headers['content-type'], 'application/json');
    assert.equal(res.headers['set-cookie'], undefined);
    assert.equal(res.headers['x-secret'], undefined);
    const seen = res.json;
    assert.equal(seen.method, 'POST');
    assert.equal(seen.url, '/v1/echo?stream=1&q=a%20b');
    assert.equal(seen.body, '{"model":"m","messages":[{"role":"user","content":"héllo"}]}');
    assert.equal(seen.headers.authorization, 'Bearer provider-key');
    assert.equal(seen.headers['content-type'], 'application/json');
    assert.equal(seen.headers['x-keep'], 'yes');
    assert.equal(seen.headers['accept-encoding'], 'identity');
    assert.equal(seen.headers['content-length'], String(Buffer.byteLength(seen.body)));
    assert.match(seen.headers['user-agent'], /^unlimited-code\//);
    for (const gone of ['cookie', 'origin', 'referer', 'x-uc-token', 'x-drop-me']) assert.equal(seen.headers[gone], undefined, gone);
    assert.ok(!JSON.stringify(seen).includes(bridge.token), 'the bridge token never reaches the provider');
    const asked = requestOptions[0];
    assert.deepEqual([asked.protocol, asked.hostname, asked.port, asked.path, asked.method], ['https:', 'api.example.com', 443, '/v1/echo?stream=1&q=a%20b', 'POST']);
    assert.equal(asked.lookup, publicLookup, 'the real request resolves names through the lookup that refuses private addresses');
    assert.equal(asked.headers.host, undefined);
  });

  test('GET is the default method, and a caller may set its own user-agent', async () => {
    const res = await proxyCall({ url: 'https://api.example.com/v1/echo', headers: { 'User-Agent': 'mine/1.0' } });
    assert.equal(res.json.method, 'GET');
    assert.equal(res.json.body, '');
    assert.equal(res.json.headers['user-agent'], 'mine/1.0');
  });

  test('the status, content type, retry-after and rate limit headers come through', async () => {
    const res = await proxyCall({ url: 'https://api.example.com/v1/limited', method: 'POST', body: '{}' });
    assert.equal(res.status, 429);
    assert.equal(res.text, '{"error":{"message":"slow down"}}');
    assert.equal(res.headers['retry-after'], '7');
    assert.equal(res.headers['x-ratelimit-remaining-requests'], '0');
    assert.equal(res.headers['ratelimit-reset'], '9');
    assert.equal(res.headers['x-uc-upstream'], '1');
    const missing = await proxyCall({ url: 'https://api.example.com/v1/nothing' });
    assert.deepEqual([missing.status, missing.text, missing.headers['content-type']], [404, 'nothing here', 'text/plain']);
  });

  test('a streamed reply arrives piece by piece, not all at the end', async () => {
    const pieces = [];
    await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: bridge.port, method: 'POST', path: '/api/proxy', headers: { 'x-uc-token': bridge.token }, agent: false }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['content-type'], 'text/event-stream');
        res.on('data', (chunk) => {
          pieces.push(chunk.toString());
          if (pieces.length === 1) {
            assert.equal(pieces[0], 'data: one\n\n', 'the first event is here while the provider is still holding the rest');
            releaseStream();
          }
        });
        res.on('end', resolve);
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(JSON.stringify({ url: 'https://api.example.com/v1/stream', method: 'POST', body: '{"stream":true}' }));
    });
    assert.equal(pieces.join(''), 'data: one\n\ndata: two\n\ndata: [DONE]\n\n');
    assert.ok(pieces.length >= 2);
  });

  test('a redirect is answered with 502 and never followed', async () => {
    const before = upstreamSeen.length;
    const res = await proxyCall({ url: 'https://api.example.com/v1/redirect' });
    assert.equal(res.status, 502);
    assert.equal(res.json.error, 'redirect');
    assert.equal(res.headers.location, undefined);
    await sleep(100);
    assert.deepEqual(upstreamSeen.slice(before).map((seen) => seen.url), ['/v1/redirect']);
  });

  test('when the page goes away, the request to the provider is dropped', async () => {
    hangClosed = false;
    const req = http.request({ host: '127.0.0.1', port: bridge.port, method: 'POST', path: '/api/proxy', headers: { 'x-uc-token': bridge.token }, agent: false });
    req.on('error', () => {});
    req.end(JSON.stringify({ url: 'https://api.example.com/v1/hang' }));
    assert.ok(await waitFor(() => upstreamSeen.some((seen) => seen.url === '/v1/hang')), 'the provider got the request');
    assert.equal(hangClosed, false);
    req.destroy();
    assert.ok(await waitFor(() => hangClosed), 'the provider saw the connection close');
  });

  test('a reply that the provider cuts off is not passed on as a complete one', async () => {
    const outcome = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: bridge.port, method: 'POST', path: '/api/proxy', headers: { 'x-uc-token': bridge.token }, agent: false }, (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('error', () => {});
        res.on('close', () => resolve({ status: res.statusCode, complete: res.complete, text }));
      });
      req.on('error', () => resolve({ complete: false, text: '' }));
      req.end(JSON.stringify({ url: 'https://api.example.com/v1/cut', method: 'POST', body: '{}' }));
    });
    assert.equal(outcome.status, 200);
    assert.equal(outcome.text, 'data: partial\n\n');
    assert.equal(outcome.complete, false, 'the connection is broken, so the page knows the stream did not finish');
    assert.equal((await call('GET', '/api/info')).status, 200, 'the bridge carries on');
  });

  test('a provider that cannot be reached gives 502', async () => {
    const res = await proxyCall({ url: 'https://api.example.com/v1/reset' });
    assert.equal(res.status, 502);
    assert.equal(res.json.error, 'upstream');
    assert.equal(res.headers['x-uc-upstream'], undefined);
  });

  test('a listed name that points at a private address is refused when it is looked up', async (t) => {
    const name = os.hostname().toLowerCase();
    const found = await new Promise((resolve) => dns.lookup(name, { all: true }, (err, list) => resolve(err ? [] : list)));
    if (name === 'localhost' || net.isIP(name) !== 0 || found.length === 0 || !found.every((item) => isPrivateAddress(item.address))) return t.skip('this machine has no private name to try');
    const real = await startBridge({ root, ui, port: 0, log: () => {}, proxyHosts: [name] }); // the real https.request
    try {
      const res = await proxyCall({ url: `https://${name}/v1/chat/completions`, method: 'POST', body: '{}' }, real);
      assert.equal(res.status, 502);
      assert.match(res.json.message, /private address/);
    } finally {
      await real.close();
    }
  });

  test('extra hosts may be given as names or as addresses', async () => {
    const own = await startBridge({ root, ui, port: 0, log: () => {}, catalog: path.join(tmp, 'no-catalog.json'), proxyHosts: [' https://Api.One.example/v1 ', 'api.two.example:443', '', '  '], request: fakeRequest });
    try {
      assert.equal((await proxyCall({ url: 'https://api.one.example/v1/echo' }, own)).status, 200);
      assert.equal((await proxyCall({ url: 'https://api.two.example/v1/echo' }, own)).status, 200);
      assert.equal((await proxyCall({ url: 'https://api.example.com/v1/echo' }, own)).status, 403);
    } finally {
      await own.close();
    }
  });
});

/* ────────────────────────────── the page ────────────────────────────── */

describe('static files', () => {
  test('"/" is index.html, with the security headers and no caching', async () => {
    for (const url of ['/', '/index.html', '/?utm=1', '/index.html?v=2']) {
      const res = await call('GET', url, { token: null });
      assert.equal(res.status, 200, url);
      assert.equal(res.text, '<!doctype html><title>page</title>');
      assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['referrer-policy'], 'no-referrer');
      assert.equal(res.headers['cross-origin-opener-policy'], 'same-origin');
      assert.equal(res.headers['content-length'], '34');
    }
  });

  test('content types', async () => {
    const types = { '/assets/app.js': 'text/javascript; charset=utf-8', '/assets/style.css': 'text/css; charset=utf-8', '/icon.svg': 'image/svg+xml', '/data.json': 'application/json; charset=utf-8', '/pic.png': 'image/png',
      '/mod.wasm': 'application/wasm', '/blob.bin': 'application/octet-stream', '/manifest.webmanifest': 'application/manifest+json; charset=utf-8', '/sandbox.html?v=abc123': 'text/html; charset=utf-8' };
    for (const [url, type] of Object.entries(types)) {
      const res = await call('GET', url, { token: null });
      assert.equal(res.status, 200, url);
      assert.equal(res.headers['content-type'], type, url);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['referrer-policy'], 'no-referrer');
      assert.equal(res.headers['cross-origin-opener-policy'], 'same-origin');
      assert.notEqual(res.headers['cache-control'], 'no-store', 'only index.html is never cached');
    }
    assert.ok((await call('GET', '/pic.png', { token: null })).body.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
  });

  test('HEAD gives the headers without the body', async () => {
    const res = await call('HEAD', '/assets/app.js', { token: null });
    assert.deepEqual([res.status, res.headers['content-length'], res.body.length], [200, '20', 0]);
  });

  test('only GET and HEAD', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await call(method, '/index.html', { token: null, body: 'x' });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.allow, 'GET, HEAD');
    }
    assert.equal(fs.readFileSync(path.join(ui, 'index.html'), 'utf8'), '<!doctype html><title>page</title>');
  });

  test('no directory listings, and a missing file is 404', async () => {
    for (const url of ['/assets', '/assets/', '/missing.js', '/assets/missing.css', '/index.html/x']) {
      const res = await call('GET', url, { token: null });
      assert.equal(res.status, 404, url);
      assert.ok(!res.text.includes('app.js'));
    }
  });

  test('traversal out of the page folder is refused', async () => {
    for (const url of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/..%2Fsecret.txt', '/assets/../../secret.txt', '/assets/..%5c..%5csecret.txt', '/..\\secret.txt', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd', '/../project/hello.txt', '/../outside/secret.txt']) {
      const res = await call('GET', url, { token: null });
      assert.equal(res.status, 400, url);
      assert.equal(res.json.error, 'bad_path');
      assert.ok(!res.text.includes('SECRET') && !res.text.includes('hello'), url);
    }
    for (const url of ['/%00', '/index.html%00.png', '/%zz', '/a%0Ab', '/%E0%A4%A']) assert.equal((await call('GET', url, { token: null })).status, 400, url);
    assert.equal((await call('GET', '/~root/.ssh/id_rsa', { token: null })).status, 404);
  });

  test('a link in the page folder that points outside it is not served', { skip: !POSIX }, async () => {
    const res = await call('GET', '/leak.txt', { token: null });
    assert.equal(res.status, 403);
    assert.ok(!res.text.includes('SECRET'));
  });

  test('the project files are not served as pages', async () => {
    for (const url of ['/hello.txt', '/src/app.js', '/etc/passwd']) assert.equal((await call('GET', url, { token: null })).status, 404, url);
  });

  test('a missing page folder gives a plain message that says what to do', async () => {
    const message = 'The page is not built yet. Run: cd web && npm install && npm run build';
    const noUi = await startBridge({ root, ui: path.join(tmp, 'no-such-ui'), port: 0, log: () => {} });
    const emptyUi = await startBridge({ root, ui: path.join(root, 'sub'), port: 0, log: () => {} });
    try {
      for (const [target, url] of [[noUi, '/'], [noUi, '/index.html'], [noUi, '/assets/app.js'], [emptyUi, '/'], [emptyUi, '/index.html']]) {
        const res = await call('GET', url, { token: null, bridge: target });
        assert.equal(res.status, 503, url);
        assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
        assert.equal(res.text.trim(), message);
      }
      assert.equal((await call('GET', '/api/info', { bridge: noUi })).status, 200, 'the API works without the page');
    } finally {
      await noUi.close();
      await emptyUi.close();
    }
  });
});

/* ─────────────────── the page folder inside the project ─────────────────── */

describe('the page folder inside the project', () => {
  let home; // a project that holds its own page folder, as when someone works on this app with this app
  let own;
  const page = '<!doctype html><title>the real page</title>';
  const tryIt = (method, url, body) => call(method, url, { bridge: own, body });
  const refused = async (target, tries) => {
    for (const [method, url] of tries) {
      const res = await call(method, url, { bridge: target, body: method === 'PUT' ? 'EVIL' : undefined });
      assert.equal(res.status, 403, `${method} ${url}`);
      assert.equal(res.json.error, 'ui_folder', `${method} ${url}`);
    }
  };
  before(async () => {
    home = path.join(tmp, 'home');
    write('web/dist/index.html', page, home);
    write('web/dist/assets/app.js', 'real();\n', home);
    write('web/src/main.ts', 'export {};\n', home);
    write('notes.txt', 'n', home);
    write('evil/dist/index.html', 'EVIL', home);
    own = await startBridge({ root: home, ui: path.join(home, 'web', 'dist'), port: 0, log: () => {} });
  });
  after(() => own.close());

  test('every changing call that touches the page folder is refused with 403 ui_folder', async () => {
    await refused(own, [
      ['PUT', '/api/fs/write?path=web/dist/index.html'], ['PUT', '/api/fs/write?path=web/dist/new.js'], ['PUT', '/api/fs/write?path=web/dist/assets/app.js'], ['PUT', '/api/fs/write?path=web/dist/a/b/c.js'],
      ['PUT', '/api/fs/write?path=/web//dist/./index.html'], ['PUT', '/api/fs/write?path=web%5Cdist%5Cindex.html'], ['PUT', '/api/fs/write?path=web/dist'],
      ['POST', '/api/fs/mkdir?path=web/dist/made'], ['POST', '/api/fs/mkdir?path=web/dist'],
      ['DELETE', '/api/fs/remove?path=web/dist/index.html'], ['DELETE', '/api/fs/remove?path=web/dist/assets'], ['DELETE', '/api/fs/remove?path=web/dist'],
      ['POST', '/api/fs/rename?from=web/dist/index.html&to=taken.html'], ['POST', '/api/fs/rename?from=evil/dist/index.html&to=web/dist/index.html'], ['POST', '/api/fs/rename?from=notes.txt&to=web/dist/notes.txt'],
      ['POST', '/api/fs/rename?from=web/dist&to=web/dist-old'], ['POST', '/api/fs/rename?from=evil/dist&to=web/dist'], ['POST', '/api/fs/rename?from=web/dist/assets&to=assets'],
    ]);
    assert.equal((await call('GET', '/', { bridge: own, token: null })).text, page, 'the page is what it was');
    assert.deepEqual(fs.readdirSync(path.join(home, 'web/dist')).sort(), ['assets', 'index.html']);
    assert.equal(fs.readFileSync(path.join(home, 'web/dist/assets/app.js'), 'utf8'), 'real();\n');
    assert.ok(!fs.existsSync(path.join(home, 'taken.html')) && fs.existsSync(path.join(home, 'notes.txt')) && fs.existsSync(path.join(home, 'evil/dist/index.html')));
  });

  test('the folders that hold the page folder cannot be moved, removed or replaced either', async () => {
    await refused(own, [['DELETE', '/api/fs/remove?path=web'], ['POST', '/api/fs/rename?from=web&to=web-old'], ['POST', '/api/fs/rename?from=evil&to=web'], ['POST', '/api/fs/mkdir?path=web'],
      ['PUT', '/api/fs/write?path=web'], ['DELETE', '/api/fs/remove?path='], ['POST', '/api/fs/mkdir?path=']]);
    assert.equal((await call('GET', '/', { bridge: own, token: null })).text, page);
    assert.ok(fs.existsSync(path.join(home, 'evil/dist/index.html')) && !fs.existsSync(path.join(home, 'web-old')));
  });

  test('another spelling of the folder name does not get through', async () => {
    await refused(own, [['PUT', '/api/fs/write?path=web/DIST/index.html'], ['PUT', '/api/fs/write?path=WEB/dist/index.html'], ['POST', '/api/fs/mkdir?path=Web/Dist/Assets'], ['POST', '/api/fs/rename?from=notes.txt&to=WEB/DIST']]);
    assert.ok(!fs.existsSync(path.join(home, 'WEB')) && !fs.existsSync(path.join(home, 'web/DIST')));
  });

  test('reading the page folder stays allowed', async () => {
    assert.equal((await tryIt('GET', '/api/fs/read?path=web/dist/index.html')).text, page);
    assert.equal((await tryIt('GET', '/api/fs/stat?path=web/dist/assets/app.js')).json.kind, 'file');
    assert.deepEqual((await tryIt('GET', '/api/fs/stat?path=web/dist')).json, { kind: 'dir' });
    assert.deepEqual((await tryIt('GET', '/api/fs/list?path=web/dist')).json.entries.map((e) => e.name), ['assets', 'index.html']);
  });

  test('the rest of the project can be changed as usual, also right next to the page folder', async () => {
    assert.equal((await tryIt('PUT', '/api/fs/write?path=web/src/main.ts', 'changed')).status, 200);
    assert.equal((await tryIt('PUT', '/api/fs/write?path=web/dist-notes.txt', 'x')).status, 200);
    assert.equal((await tryIt('PUT', '/api/fs/write?path=web/distx/index.html', 'x')).status, 200);
    assert.equal((await tryIt('POST', '/api/fs/mkdir?path=web/public/img')).status, 200);
    assert.equal((await tryIt('POST', '/api/fs/rename?from=web/src/main.ts&to=web/src/app.ts')).status, 200);
    assert.equal((await tryIt('DELETE', '/api/fs/remove?path=web/distx')).status, 200);
    assert.equal((await tryIt('DELETE', '/api/fs/remove?path=evil')).status, 200);
    assert.equal(fs.readFileSync(path.join(home, 'web/src/app.ts'), 'utf8'), 'changed');
    assert.equal((await call('GET', '/', { bridge: own, token: null })).text, page);
  });

  test('a page folder that does not exist yet cannot be made through the file calls', async () => {
    const later = await startBridge({ root: home, ui: path.join(home, 'site', 'out'), port: 0, log: () => {} });
    try {
      await refused(later, [['PUT', '/api/fs/write?path=site/out/index.html'], ['POST', '/api/fs/mkdir?path=site/out'], ['POST', '/api/fs/mkdir?path=site'], ['POST', '/api/fs/rename?from=web/src&to=site'],
        ['POST', '/api/fs/rename?from=web/src&to=site/out'], ['PUT', '/api/fs/write?path=site']]);
      assert.ok(!fs.existsSync(path.join(home, 'site')));
      assert.equal((await call('GET', '/', { bridge: later, token: null })).status, 503);
      assert.equal((await call('PUT', '/api/fs/write?path=site-notes.txt', { bridge: later, body: 'x' })).status, 200);
    } finally {
      await later.close();
    }
  });

  test('a page folder that is named through a link is guarded under both names', { skip: !POSIX }, async () => {
    fs.symlinkSync(path.join(home, 'web', 'dist'), path.join(home, 'page')); // "page" is a link to the real folder
    const linked = await startBridge({ root: home, ui: path.join(home, 'page'), port: 0, log: () => {} });
    try {
      assert.equal((await call('GET', '/', { bridge: linked, token: null })).text, page);
      await refused(linked, [['PUT', '/api/fs/write?path=web/dist/index.html'], ['DELETE', '/api/fs/remove?path=web/dist/index.html'], ['DELETE', '/api/fs/remove?path=page'], ['POST', '/api/fs/rename?from=page&to=page2'],
        ['POST', '/api/fs/rename?from=web/dist&to=web/dist2'], ['DELETE', '/api/fs/remove?path=web']]);
      // A change that goes through the link is refused as well, by the rule about links.
      assert.equal((await call('PUT', '/api/fs/write?path=page/index.html', { bridge: linked, body: 'EVIL' })).status, 403);
      assert.equal((await call('GET', '/', { bridge: linked, token: null })).text, page);
      assert.ok(fs.lstatSync(path.join(home, 'page')).isSymbolicLink());
    } finally {
      await linked.close();
      fs.rmSync(path.join(home, 'page'));
    }
  });

  test('when the page folder is outside the project, nothing in the project is held back', async () => {
    assert.equal((await call('PUT', '/api/fs/write?path=web/dist/index.html', { body: 'a project may have its own web/dist' })).status, 200);
    assert.equal((await call('DELETE', '/api/fs/remove?path=web')).status, 200);
  });
});

/* ─────────────────────────── the command line ─────────────────────────── */

describe('the command line', () => {
  const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('UC_')));

  /** Starts `node tools/bridge.mjs` and collects what it prints. */
  function start(args, env = {}) {
    const child = spawn(process.execPath, [BRIDGE, ...args], { env: { ...cleanEnv(), ...env }, cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'] });
    const state = { child, out: '', err: '', code: undefined };
    child.stdout.on('data', (chunk) => (state.out += chunk));
    child.stderr.on('data', (chunk) => (state.err += chunk));
    state.done = new Promise((resolve) => child.on('close', (code) => resolve((state.code = code))));
    return state;
  }
  /** Waits until the bridge has printed this many lines (or has stopped). */
  const printed = (state, count) => waitFor(() => state.out.split('\n').length > count || state.code !== undefined, 15000);
  const targetOf = (line) => ({ port: Number(/:(\d+)\//.exec(line)[1]), token: /#token=([\w.~-]+)/.exec(line)[1] });

  test('--help prints the usage and starts nothing', async () => {
    const state = start(['--help']);
    assert.equal(await state.done, 0);
    for (const word of ['Usage: node tools/bridge.mjs', '--root', '--ui', '--host', '--port', '--token', '--shell', '--proxy-hosts', '--verbose', 'UC_ROOT', 'UC_UI', 'UC_HOST', 'UC_PORT', 'UC_TOKEN', 'UC_SHELL', 'UC_PROXY_HOSTS']) {
      assert.ok(state.out.includes(word), word);
    }
    assert.ok(!state.out.includes('is ready'));
  });

  test('it prints the ready line with the token in the fragment, then says that the shell is off', async () => {
    const state = start(['--root', root, '--ui', ui, '--port', '0']);
    assert.ok(await printed(state, 2), state.err);
    const [first, second] = state.out.trimEnd().split('\n');
    const match = /^Unlimited Code is ready: http:\/\/127\.0\.0\.1:(\d+)\/#token=([0-9a-f]{32})$/.exec(first);
    assert.ok(match, first);
    assert.equal(second, 'The shell is off: the page cannot run commands. Start with --shell (or UC_SHELL=1) to turn it on.');
    const target = { port: Number(match[1]), token: match[2] };
    const info = (await call('GET', '/api/info', { bridge: target })).json;
    assert.equal(info.root, 'project');
    assert.equal(info.caps.shell, false);
    assert.equal((await call('GET', '/api/info', { bridge: target, token: null })).status, 401);
    assert.equal((await call('POST', '/api/exec', { bridge: target, body: '{"command":"echo hi"}' })).status, 404);
    state.child.kill('SIGTERM');
    assert.equal(await state.done, 0);
    assert.equal(state.out.trimEnd().split('\n').length, 2, 'two lines at the start, nothing per request');
    assert.equal(state.err, '');
  });

  test('--shell turns the shell on, and the start says so', async () => {
    const state = start(['--root', root, '--ui', ui, '--port', '0', '--shell']);
    assert.ok(await printed(state, 2), state.err);
    const [first, second] = state.out.trimEnd().split('\n');
    assert.equal(second, `The shell is on: the page can run commands on this computer, in ${root}.`);
    const target = targetOf(first);
    assert.equal((await call('GET', '/api/info', { bridge: target })).json.caps.shell, true);
    assert.equal((await run('echo hi', {}, target)).out, 'hi\n');
    state.child.kill('SIGTERM');
    assert.equal(await state.done, 0);
  });

  test('UC_SHELL turns the shell on only as 1, on or true', async () => {
    for (const [value, on] of [['1', true], ['on', true], ['TRUE', true], ['0', false], ['off', false], ['yes', false], ['', false]]) {
      const state = start(['--root', root, '--ui', ui, '--port', '0'], { UC_SHELL: value });
      assert.ok(await printed(state, 2), state.err);
      const [first, second] = state.out.trimEnd().split('\n');
      assert.equal(second.startsWith('The shell is on: '), on, `UC_SHELL=${value}`);
      assert.equal(second.startsWith('The shell is off: '), !on, `UC_SHELL=${value}`);
      const target = targetOf(first);
      assert.equal((await call('GET', '/api/info', { bridge: target })).json.caps.shell, on, `UC_SHELL=${value}`);
      assert.equal((await call('POST', '/api/exec', { bridge: target, body: '{"command":"echo hi"}' })).status, on ? 200 : 404, `UC_SHELL=${value}`);
      state.child.kill('SIGTERM');
      assert.equal(await state.done, 0);
    }
  });

  test('settings from the environment; the root defaults to the current folder', async () => {
    const state = start([], { UC_UI: ui, UC_PORT: '0', UC_TOKEN: 'my-own-token_0123456789', UC_PROXY_HOSTS: 'api.extra.example' });
    assert.ok(await printed(state, 2), state.err);
    const first = state.out.split('\n')[0];
    const match = /^Unlimited Code is ready: http:\/\/127\.0\.0\.1:(\d+)\/#token=my-own-token_0123456789$/.exec(first);
    assert.ok(match, state.out);
    const target = { port: Number(match[1]), token: 'my-own-token_0123456789' };
    const info = (await call('GET', '/api/info', { bridge: target })).json;
    assert.equal(info.root, path.basename(tmp));
    assert.ok(info.proxyHosts.includes('api.extra.example'));
    assert.equal((await call('GET', '/', { bridge: target, token: null })).status, 200);
    state.child.kill('SIGINT');
    assert.equal(await state.done, 0);
  });

  test('a host that is not loopback gets a warning line', async () => {
    for (const [flags, power] of [[['--shell'], ' and run commands'], [[], '']]) {
      const state = start(['--root', root, '--ui', ui, '--port', '0', '--host', '0.0.0.0', ...flags]);
      assert.ok(await printed(state, 3), state.err);
      const lines = state.out.trimEnd().split('\n');
      assert.equal(lines.length, 3);
      assert.match(lines[0], /^Unlimited Code is ready: http:\/\/127\.0\.0\.1:\d+\/#token=[0-9a-f]{32}$/);
      assert.match(lines[1], flags.length > 0 ? /^The shell is on: / : /^The shell is off: /);
      assert.equal(lines[2], `Warning: listening on 0.0.0.0. Anyone who can reach this address and has the token can read and change ${root}${power}.`);
      const target = targetOf(lines[0]);
      assert.equal((await call('GET', '/api/info', { bridge: target })).status, 200);
      assert.equal((await call('GET', '/api/info', { bridge: target, headers: { host: `evil.example:${target.port}` } })).status, 403);
      state.child.kill('SIGTERM');
      assert.equal(await state.done, 0);
    }
  });

  test('mistakes end with a plain sentence and a non-zero code', async () => {
    const unknown = start(['--bogus']);
    assert.notEqual(await unknown.done, 0);
    assert.match(unknown.err, /--bogus/);
    assert.ok(!unknown.err.includes('    at '), 'no stack trace');
    const shortToken = start(['--root', root, '--port', '0', '--token', 'short']);
    assert.notEqual(await shortToken.done, 0);
    assert.match(shortToken.err, /token must be 16 or more/);
    const noRoot = start(['--root', path.join(tmp, 'nope'), '--port', '0']);
    assert.notEqual(await noRoot.done, 0);
    assert.match(noRoot.err, /does not exist/);
    const taken = start(['--root', root, '--port', String(bridge.port)]);
    assert.notEqual(await taken.done, 0);
    assert.match(taken.err, /is in use/);
    for (const state of [unknown, shortToken, noRoot, taken]) assert.equal(state.out, '');
  });

  test('SIGINT stops a running command, then exits with 0', { skip: !POSIX }, async () => {
    const state = start(['--root', root, '--ui', ui, '--port', '0', '--shell']);
    assert.ok(await printed(state, 2), state.err);
    const target = targetOf(state.out.split('\n')[0]);
    let pid = 0;
    const req = http.request({ host: '127.0.0.1', port: target.port, method: 'POST', path: '/api/exec', headers: { 'x-uc-token': target.token }, agent: false }, (res) => {
      res.on('data', (chunk) => (pid ||= Number(JSON.parse(String(chunk).split('\n')[0]).data)));
      res.on('error', () => {});
    });
    req.on('error', () => {});
    req.end(JSON.stringify({ command: 'echo $$; exec sleep 30' }));
    assert.ok(await waitFor(() => pid > 1), 'the command started');
    assert.ok(isAlive(pid));
    state.child.kill('SIGINT');
    assert.equal(await state.done, 0);
    assert.ok(await waitFor(() => !isAlive(pid)), 'the command is gone');
  });
});
