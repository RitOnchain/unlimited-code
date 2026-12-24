import 'fake-indexeddb/auto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { listBrowserWorkspaces } from './browser';
import { describeImport, ImportError } from './common';
import { eraseAll, forceMemoryDb, getAllKeys } from './db';
import { importGitHub, parseGitHubInput, type GitHubProgress } from './github';

const SECRET = 'test-token-not-a-real-one';

interface Call {
  url: string;
  auth: string | null;
}

interface Blob {
  path: string;
  size?: number;
  mode?: string;
  type?: string;
  content?: string;
}

/** A pretend GitHub: one repository with the given files on the given branches. */
function github(options: {
  branches?: Record<string, Blob[]>;
  defaultBranch?: string;
  isPrivate?: boolean;
  truncated?: boolean;
  fail?: (url: string) => Response | 'network' | undefined;
}) {
  const calls: Call[] = [];
  const branches = options.branches ?? { main: [{ path: 'README.md', content: '# Hello' }] };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get('authorization') });
    if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const failure = options.fail?.(url);
    if (failure === 'network') throw new TypeError('Failed to fetch');
    if (failure) return failure;
    const u = new URL(url);
    if (u.hostname === 'api.github.com') {
      if (options.isPrivate && headers.get('authorization') !== `Bearer ${SECRET}`) return json({ message: 'Not Found' }, 404);
      if (u.pathname === '/repos/octo/demo') return json({ default_branch: options.defaultBranch ?? 'main', private: options.isPrivate === true });
      const tree = /^\/repos\/octo\/demo\/git\/trees\/(.+)$/.exec(u.pathname);
      if (tree) {
        const files = branches[decodeURIComponent(tree[1] as string)];
        if (!files || u.searchParams.get('recursive') !== '1') return json({ message: 'Not Found' }, 404);
        return json({
          truncated: options.truncated === true,
          tree: files.map((f, i) => ({ path: f.path, type: f.type ?? 'blob', mode: f.mode ?? '100644', size: f.size ?? (f.content ?? '').length, sha: `sha${i}` })),
        });
      }
      const blob = /^\/repos\/octo\/demo\/git\/blobs\/sha(\d+)$/.exec(u.pathname);
      if (blob) {
        const all = Object.values(branches).flat();
        return new Response(all[Number(blob[1])]?.content ?? '', { status: 200 });
      }
      return json({ message: 'Not Found' }, 404);
    }
    if (u.hostname === 'raw.githubusercontent.com') {
      if (options.isPrivate) return new Response('404: Not Found', { status: 404 });
      for (const [branch, files] of Object.entries(branches)) {
        const prefix = `/octo/demo/${branch}/`;
        if (!u.pathname.startsWith(prefix)) continue;
        const file = files.find((f) => f.path === decodeURIComponent(u.pathname.slice(prefix.length)));
        if (file) return new Response(file.content ?? '', { status: 200 });
      }
      return new Response('404: Not Found', { status: 404 });
    }
    throw new Error(`unexpected host ${u.hostname}`);
  };
  return { calls, fetch: fetchFn };
}

beforeEach(async () => {
  forceMemoryDb(false);
  await eraseAll();
});
afterAll(eraseAll);

describe('parseGitHubInput', () => {
  test('reads every form of repository address', () => {
    const plain = { owner: 'octo', repo: 'demo', rest: [] };
    for (const input of [
      'octo/demo',
      '  octo/demo  ',
      'octo/demo.git',
      'https://github.com/octo/demo',
      'https://github.com/octo/demo/',
      'https://github.com/octo/demo.git',
      'http://www.github.com/octo/demo',
      'github.com/octo/demo',
      'git@github.com:octo/demo.git',
      'https://github.com/octo/demo/issues/12',
      'https://github.com/octo/demo?tab=readme#top',
    ]) {
      expect(parseGitHubInput(input), input).toEqual(plain);
    }
    expect(parseGitHubInput('https://github.com/octo/demo/tree/dev')).toEqual({ owner: 'octo', repo: 'demo', rest: ['dev'] });
    expect(parseGitHubInput('https://github.com/octo/demo/tree/dev/src/app')).toEqual({ owner: 'octo', repo: 'demo', rest: ['dev', 'src', 'app'] });
    expect(parseGitHubInput('https://github.com/octo/demo/tree/v1.0/my%20docs/')).toEqual({ owner: 'octo', repo: 'demo', rest: ['v1.0', 'my docs'] });
    expect(parseGitHubInput('Octo-Cat/My.Repo_1')).toEqual({ owner: 'Octo-Cat', repo: 'My.Repo_1', rest: [] });
  });

  test('refuses what is not a GitHub repository', () => {
    for (const input of ['', 'demo', 'https://gitlab.com/octo/demo', 'https://github.com/octo', 'https://evil.example/github.com/octo/demo', 'octo/demo/extra', '../etc', 'octo/..', 'a b/c', 'https://github.com.evil.io/octo/demo']) {
      expect(parseGitHubInput(input), input).toBeNull();
    }
  });
});

describe('importGitHub', () => {
  test('imports the default branch of a public repository', async () => {
    const gh = github({
      defaultBranch: 'trunk',
      branches: {
        trunk: [
          { path: 'README.md', content: '# Demo' },
          { path: 'src/app.ts', content: 'export const a = 1;' },
          { path: 'src', type: 'tree' },
          { path: 'docs/my notes #1.md', content: 'spaces and a hash' },
        ],
      },
    });
    const progress: GitHubProgress[] = [];
    const ws = await importGitHub('https://github.com/octo/demo', { fetch: gh.fetch, onProgress: (p) => progress.push(p) });
    expect(ws.name).toBe('octo/demo');
    expect(ws.kind).toBe('github');
    expect(ws.detail).toBe('octo/demo, branch trunk');
    expect((await ws.tree()).map((e) => e.path)).toEqual(['README.md', 'docs/my notes #1.md', 'src/app.ts']);
    expect(await ws.readText('docs/my notes #1.md')).toBe('spaces and a hash');
    expect(gh.calls.map((c) => c.url)).toEqual([
      'https://api.github.com/repos/octo/demo',
      'https://api.github.com/repos/octo/demo/git/trees/trunk?recursive=1',
      expect.stringContaining('https://raw.githubusercontent.com/octo/demo/trunk/'),
      expect.stringContaining('https://raw.githubusercontent.com/octo/demo/trunk/'),
      expect.stringContaining('https://raw.githubusercontent.com/octo/demo/trunk/'),
    ]);
    expect(gh.calls.some((c) => c.url === 'https://raw.githubusercontent.com/octo/demo/trunk/docs/my%20notes%20%231.md')).toBe(true);
    expect(gh.calls.every((c) => c.auth === null)).toBe(true);
    expect(progress[0]).toEqual({ phase: 'listing', done: 0, total: 0 });
    expect(progress.at(-1)).toEqual({ phase: 'done', done: 3, total: 3 });
    expect(ws.importReport).toMatchObject({ imported: 3, skipped: { ignored: 0, binary: 0, tooLarge: 0 } });
    await ws.close();
  });

  test('imports a named branch without asking for the repository first', async () => {
    const gh = github({ branches: { dev: [{ path: 'a.txt', content: 'on dev' }], main: [{ path: 'a.txt', content: 'on main' }] } });
    const ws = await importGitHub('octo/demo/tree/dev'.replace('octo/demo', 'https://github.com/octo/demo'), { fetch: gh.fetch });
    expect(await ws.readText('a.txt')).toBe('on dev');
    expect(gh.calls[0]?.url).toBe('https://api.github.com/repos/octo/demo/git/trees/dev?recursive=1');
    await ws.close();
  });

  test('imports one folder of a branch, also when the branch name has a slash', async () => {
    const files = [
      { path: 'README.md', content: 'root' },
      { path: 'packages/web/index.html', content: '<p>web</p>' },
      { path: 'packages/web/src/main.js', content: 'main' },
      { path: 'packages/webby/other.txt', content: 'not this one' },
    ];
    const gh = github({ branches: { 'feature/login': files } });
    const ws = await importGitHub('https://github.com/octo/demo/tree/feature/login/packages/web', { fetch: gh.fetch });
    expect((await ws.tree()).map((e) => e.path)).toEqual(['index.html', 'src/main.js']);
    expect(ws.detail).toBe('octo/demo, branch feature/login, folder packages/web');
    expect(gh.calls.slice(0, 2).map((c) => c.url)).toEqual([
      'https://api.github.com/repos/octo/demo/git/trees/feature?recursive=1',
      'https://api.github.com/repos/octo/demo/git/trees/feature/login?recursive=1',
    ]);
    expect(gh.calls.some((c) => c.url === 'https://raw.githubusercontent.com/octo/demo/feature/login/packages/web/src/main.js')).toBe(true);
    await ws.close();

    await expect(importGitHub('https://github.com/octo/demo/tree/feature/login/nope', { fetch: gh.fetch })).rejects.toMatchObject({
      code: 'not_found',
      message: 'The folder nope was not found on the branch feature/login.',
    });
    await expect(importGitHub('https://github.com/octo/demo/tree/missing', { fetch: gh.fetch })).rejects.toMatchObject({ code: 'not_found' });
  });

  test('leaves out ignored folders, binary files, large files and links, and says so', async () => {
    const gh = github({
      truncated: true,
      branches: {
        main: [
          { path: 'index.js', content: 'ok' },
          { path: 'node_modules/dep/index.js', content: 'x' },
          { path: 'dist/bundle.js', content: 'x' },
          { path: 'logo.png', content: 'x' },
          { path: 'font.woff2', content: 'x' },
          { path: 'data/huge.csv', size: 1024 * 1024 + 1, content: 'x' },
          { path: 'link-to-etc', mode: '120000', content: '/etc/passwd' },
          { path: 'vendor/lib', type: 'commit' },
          { path: 'lies.txt', size: 10, content: 'y'.repeat(1024 * 1024 + 5) },
        ],
      },
    });
    const ws = await importGitHub('octo/demo', { fetch: gh.fetch });
    expect((await ws.tree()).map((e) => e.path)).toEqual(['index.js']);
    expect(ws.importReport).toMatchObject({
      imported: 1,
      skipped: { ignored: 2, binary: 2, tooLarge: 2, unsafe: 1, overLimit: 0, failed: 0 },
    });
    expect(ws.importReport?.examples).toEqual(expect.arrayContaining(['logo.png', 'data/huge.csv', 'link-to-etc']));
    expect(describeImport(ws.importReport!)).toBe(
      'Imported 1 file. Left out 2 files in ignored folders, 2 binary files, 2 files that are too large and 1 entry with an unsafe path. GitHub listed only part of this repository because it is very large.',
    );
    expect(gh.calls.some((c) => c.url.includes('logo.png') || c.url.includes('node_modules') || c.url.includes('huge.csv'))).toBe(false);
    await ws.close();
  });

  test('stops at 3,000 files', async () => {
    const files = Array.from({ length: 3010 }, (_, i) => ({ path: `f/${String(i).padStart(5, '0')}.txt`, content: String(i) }));
    const gh = github({ branches: { main: files } });
    const ws = await importGitHub('octo/demo', { fetch: gh.fetch });
    expect((await ws.tree()).length).toBe(3000);
    expect(ws.importReport?.skipped.overLimit).toBe(10);
    expect(ws.importReport?.notes).toContain('Only the first 3,000 files were imported.');
    expect(await ws.readText('f/02999.txt')).toBe('2999');
    expect(await ws.stat('f/03000.txt')).toBeNull();
    await ws.close();
  });

  test('never downloads more than six files at once', async () => {
    const files = Array.from({ length: 40 }, (_, i) => ({ path: `f${i}.txt`, content: String(i) }));
    const gh = github({ branches: { main: files } });
    let running = 0;
    let most = 0;
    const slow = async (url: string, init?: RequestInit): Promise<Response> => {
      if (!url.startsWith('https://raw.')) return gh.fetch(url, init);
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
      return gh.fetch(url, init);
    };
    const ws = await importGitHub('octo/demo', { fetch: slow });
    expect((await ws.tree()).length).toBe(40);
    expect(most).toBe(6);
    await ws.close();
  });

  test('sends the token only to api.github.com, in a header, and reads a private repository through the API', async () => {
    const gh = github({ isPrivate: true, branches: { main: [{ path: 'secret.txt', content: 'private body' }, { path: 'b.txt', content: 'two' }] } });
    const ws = await importGitHub('octo/demo', { fetch: gh.fetch, token: `  ${SECRET} ` });
    expect(await ws.readText('secret.txt')).toBe('private body');
    expect(gh.calls.length).toBe(4);
    for (const call of gh.calls) {
      expect(new URL(call.url).hostname).toBe('api.github.com');
      expect(call.auth).toBe(`Bearer ${SECRET}`);
      expect(call.url).not.toContain(SECRET);
    }
    expect(JSON.stringify(await listBrowserWorkspaces())).not.toContain(SECRET);
    expect(JSON.stringify(ws.importReport)).not.toContain(SECRET);
    await ws.close();
  });

  test('with a token on a public repository, bodies still come from the raw host without the token', async () => {
    const gh = github({ branches: { main: [{ path: 'a.txt', content: 'public' }] } });
    const ws = await importGitHub('https://github.com/octo/demo/tree/main', { fetch: gh.fetch, token: SECRET });
    expect(await ws.readText('a.txt')).toBe('public');
    for (const call of gh.calls) {
      expect(call.url).not.toContain(SECRET);
      expect(call.auth).toBe(new URL(call.url).hostname === 'api.github.com' ? `Bearer ${SECRET}` : null);
    }
    expect(gh.calls.filter((c) => c.url.startsWith('https://raw.githubusercontent.com/')).length).toBe(1);
    await ws.close();
  });

  test('explains the hourly limit, with and without a token', async () => {
    const reset = Math.floor(new Date(2026, 11, 24, 15, 7, 30).getTime() / 1000);
    const limited = (status: number) => (): Response =>
      new Response(JSON.stringify({ message: 'API rate limit exceeded for 203.0.113.9.' }), {
        status,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
      });
    await expect(importGitHub('octo/demo', { fetch: github({ fail: limited(403) }).fetch })).rejects.toMatchObject({
      code: 'rate_limit',
      message: 'GitHub allows 60 requests an hour without a token. Try again after 15:07, or add a token.',
    });
    await expect(importGitHub('octo/demo', { fetch: github({ fail: limited(429) }).fetch })).rejects.toMatchObject({
      message: 'GitHub allows 60 requests an hour without a token. Try again after 15:07, or add a token.',
    });
    const withToken = importGitHub('octo/demo', { fetch: github({ fail: limited(403) }).fetch, token: SECRET });
    await expect(withToken).rejects.toMatchObject({ code: 'rate_limit', message: "GitHub's hourly limit for this token is used up. Try again after 15:07." });
    await withToken.catch((e: Error) => expect(e.message).not.toContain(SECRET));
  });

  test('explains a missing or private repository, a bad token and a dead connection', async () => {
    const status = (code: number) => (): Response => new Response(JSON.stringify({ message: 'x' }), { status: code });
    await expect(importGitHub('octo/demo', { fetch: github({ fail: status(404) }).fetch })).rejects.toMatchObject({
      code: 'not_found',
      message: 'That repository was not found, or it is private.',
    });
    await expect(importGitHub('octo/demo', { fetch: github({ fail: status(401) }).fetch, token: 'bad' })).rejects.toMatchObject({ code: 'auth' });
    await expect(importGitHub('octo/demo', { fetch: github({ fail: status(502) }).fetch })).rejects.toMatchObject({ code: 'server' });
    await expect(importGitHub('octo/demo', { fetch: github({ fail: () => 'network' }).fetch })).rejects.toMatchObject({
      code: 'network',
      message: 'GitHub could not be reached. Check your connection and try again.',
    });
    await expect(importGitHub('not a repo', { fetch: github({}).fetch })).rejects.toBeInstanceOf(ImportError);
    const empty = github({ branches: { main: [{ path: 'logo.png', content: 'x' }] } });
    await expect(importGitHub('octo/demo', { fetch: empty.fetch })).rejects.toMatchObject({ code: 'empty' });
    expect(await listBrowserWorkspaces()).toEqual([]);
  });

  test('retries a file that fails once, and reports one that never comes', async () => {
    let flaky = 0;
    const gh = github({
      branches: { main: [{ path: 'ok.txt', content: 'fine' }, { path: 'flaky.txt', content: 'second try' }, { path: 'gone.txt', content: 'never' }] },
      fail: (url) => {
        if (url.endsWith('/flaky.txt') && flaky++ === 0) return new Response('busy', { status: 503 });
        if (url.endsWith('/gone.txt')) return new Response('404: Not Found', { status: 404 });
        return undefined;
      },
    });
    const ws = await importGitHub('octo/demo', { fetch: gh.fetch });
    expect((await ws.tree()).map((e) => e.path)).toEqual(['flaky.txt', 'ok.txt']);
    expect(await ws.readText('flaky.txt')).toBe('second try');
    expect(ws.importReport).toMatchObject({ imported: 2, skipped: { failed: 1 } });
    expect(ws.importReport?.examples).toEqual(['gone.txt']);
    await ws.close();
  });

  test('gives up and leaves nothing behind when the connection dies part-way', async () => {
    const files = Array.from({ length: 60 }, (_, i) => ({ path: `f${String(i).padStart(2, '0')}.txt`, content: String(i) }));
    const gh = github({ branches: { main: files }, fail: (url) => (url.startsWith('https://raw.') && !url.endsWith('/f00.txt') ? new Response('no', { status: 404 }) : undefined) });
    await expect(importGitHub('octo/demo', { fetch: gh.fetch })).rejects.toMatchObject({ code: 'network' });
    expect(await listBrowserWorkspaces()).toEqual([]);
    expect(await getAllKeys('files')).toEqual([]);
  });

  test('can be stopped, and then leaves nothing behind', async () => {
    const files = Array.from({ length: 30 }, (_, i) => ({ path: `f${i}.txt`, content: String(i) }));
    const gh = github({ branches: { main: files } });
    const stop = new AbortController();
    let raw = 0;
    const counting = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.startsWith('https://raw.') && ++raw === 8) stop.abort();
      return gh.fetch(url, init);
    };
    await expect(importGitHub('octo/demo', { fetch: counting, signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(raw).toBeLessThan(30);
    expect(await listBrowserWorkspaces()).toEqual([]);
    expect(await getAllKeys('files')).toEqual([]);

    const before = new AbortController();
    before.abort();
    const untouched = github({});
    await expect(importGitHub('octo/demo', { fetch: untouched.fetch, signal: before.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(untouched.calls).toEqual([]);
  });
});
