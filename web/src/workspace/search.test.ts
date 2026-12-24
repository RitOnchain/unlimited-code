import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Workspace } from '../contracts';
import { BrowserWorkspace, createBrowserWorkspace } from './browser';
import { eraseAll } from './db';
import { LocalWorkspace } from './local';
import { findFiles, fuzzyMatch, rankPaths, searchWorkspace } from './search';
import { FakeFs } from './testing/fakeFs';

const FILES: Record<string, string | Uint8Array> = {
  'README.md': '# Demo\nA small Project to test search.\n',
  'src/app.ts': 'import { helper } from "./util";\nexport function main() {\n  return helper(42);\n}\n',
  'src/util.ts': 'export function helper(n: number) {\n  // TODO: handle NaN\n  return n * 2;\n}\n',
  'src/styles/site.css': 'body { color: red; }\n.helper { margin: 0; }\n',
  'docs/notes.txt': 'todo: write docs\nHelper functions are in src/util.ts\r\nlast line without newline',
  'assets/logo.png': 'helper inside a file that is binary by name',
  'assets/blob.dat': new Uint8Array([104, 101, 108, 112, 101, 114, 0, 1, 2]),
  'node_modules/dep/index.js': 'helper in an ignored folder',
  'big.txt': `helper at the start\n${'x'.repeat(1024 * 1024)}`,
};

let ws: BrowserWorkspace;
beforeAll(async () => {
  ws = await createBrowserWorkspace('Search', FILES);
});
afterAll(async () => {
  await ws.close();
  await eraseAll();
});

describe('searchWorkspace', () => {
  test('finds plain text in every text file, ignoring case, in path order', async () => {
    const { matches, truncated } = await searchWorkspace(ws, 'helper');
    expect(truncated).toBe(false);
    expect(matches).toEqual([
      { path: 'docs/notes.txt', line: 2, text: 'Helper functions are in src/util.ts' },
      { path: 'src/app.ts', line: 1, text: 'import { helper } from "./util";' },
      { path: 'src/app.ts', line: 3, text: 'return helper(42);' },
      { path: 'src/styles/site.css', line: 2, text: '.helper { margin: 0; }' },
      { path: 'src/util.ts', line: 1, text: 'export function helper(n: number) {' },
    ]);
  });

  test('can be case-sensitive', async () => {
    const loose = await searchWorkspace(ws, 'TODO');
    expect(loose.matches.map((m) => m.path)).toEqual(['docs/notes.txt', 'src/util.ts']);
    const strict = await searchWorkspace(ws, 'TODO', { caseSensitive: true });
    expect(strict.matches).toEqual([{ path: 'src/util.ts', line: 2, text: '// TODO: handle NaN' }]);
  });

  test('searches with a regular expression', async () => {
    const found = await searchWorkspace(ws, 'return\\s+\\w+\\(\\d+\\)', { regex: true });
    expect(found.matches).toEqual([{ path: 'src/app.ts', line: 3, text: 'return helper(42);' }]);
    const plain = await searchWorkspace(ws, 'return\\s+\\w+');
    expect(plain.matches).toEqual([]);
    const literal = await searchWorkspace(ws, 'helper(42)');
    expect(literal.matches.length).toBe(1);
    await expect(searchWorkspace(ws, 'helper(', { regex: true })).rejects.toThrow('not a valid regular expression');
  });

  test('keeps to the files a glob names', async () => {
    expect((await searchWorkspace(ws, 'helper', { include: 'src/**/*.ts' })).matches.map((m) => m.path)).toEqual(['src/app.ts', 'src/app.ts', 'src/util.ts']);
    expect((await searchWorkspace(ws, 'helper', { include: '*.css' })).matches.map((m) => m.path)).toEqual(['src/styles/site.css']);
    expect((await searchWorkspace(ws, 'helper', { include: '*.{txt,md}' })).matches.map((m) => m.path)).toEqual(['docs/notes.txt']);
    expect((await searchWorkspace(ws, 'helper', { include: 'nothing/**' })).matches).toEqual([]);
  });

  test('skips binary files, files over 1 MB and ignored folders', async () => {
    const paths = new Set((await searchWorkspace(ws, 'helper')).matches.map((m) => m.path));
    for (const skipped of ['assets/logo.png', 'assets/blob.dat', 'node_modules/dep/index.js', 'big.txt']) expect(paths.has(skipped)).toBe(false);
  });

  test('stops at the limit and says there was more', async () => {
    const two = await searchWorkspace(ws, 'helper', { maxMatches: 2 });
    expect(two.matches.map((m) => `${m.path}:${m.line}`)).toEqual(['docs/notes.txt:2', 'src/app.ts:1']);
    expect(two.truncated).toBe(true);
    const exact = await searchWorkspace(ws, 'helper', { maxMatches: 5 });
    expect(exact.matches.length).toBe(5);
    expect(exact.truncated).toBe(false);
    const many = await createBrowserWorkspace('Many', { 'lines.txt': 'hit\n'.repeat(500) });
    const capped = await searchWorkspace(many, 'hit');
    expect(capped.matches.length).toBe(200);
    expect(capped.truncated).toBe(true);
    await many.close();
  });

  test('an empty search finds nothing', async () => {
    expect(await searchWorkspace(ws, '')).toEqual({ matches: [], truncated: false });
  });

  test('stops reading when it is aborted, and keeps what it found', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 80; i++) files[`f${String(i).padStart(2, '0')}.txt`] = `needle ${i}`;
    const inner = await createBrowserWorkspace('Abort', files);
    const stop = new AbortController();
    let reads = 0;
    const counting: Workspace = Object.create(inner, {
      readText: {
        value: async (path: string) => {
          if (++reads === 20) stop.abort();
          return inner.readText(path);
        },
      },
    }) as Workspace;
    const result = await searchWorkspace(counting, 'needle', { signal: stop.signal, maxMatches: 1000 });
    expect(result.truncated).toBe(true);
    expect(result.matches.length).toBeGreaterThan(0);
    expect(result.matches.length).toBeLessThan(80);
    expect(reads).toBeLessThan(40);

    const before = new AbortController();
    before.abort();
    expect(await searchWorkspace(inner, 'needle', { signal: before.signal })).toEqual({ matches: [], truncated: true });
    await inner.close();
  });

  test('works where sizes are not known in advance (a local folder)', async () => {
    const fs = new FakeFs();
    fs.seed('a.txt', 'find me');
    fs.seed('large.txt', `find me\n${'é'.repeat(600 * 1024)}`);
    fs.seed('huge.txt', `find me\n${'x'.repeat(3 * 1024 * 1024)}`);
    fs.seed('bin.dat', new Uint8Array([102, 105, 110, 100, 0]));
    const local = new LocalWorkspace('id', fs.handle());
    expect((await searchWorkspace(local, 'find me')).matches).toEqual([{ path: 'a.txt', line: 1, text: 'find me' }]);
  });
});

describe('findFiles', () => {
  test('lists the files a glob matches', async () => {
    expect(await findFiles(ws, '*.ts')).toEqual(['src/app.ts', 'src/util.ts']);
    expect(await findFiles(ws, 'src/**')).toEqual(['src/app.ts', 'src/styles/site.css', 'src/util.ts']);
    expect(await findFiles(ws, '**/*.{md,txt}')).toEqual(['README.md', 'big.txt', 'docs/notes.txt']);
    expect(await findFiles(ws, 'node_modules/**')).toEqual([]);
    expect(await findFiles(ws, '  ')).toEqual([]);
  });
});

describe('rankPaths', () => {
  const paths = [
    'src/components/Button.tsx',
    'src/components/ButtonGroup.tsx',
    'src/lib/builder.ts',
    'docs/buttons/overview.md',
    'src/index.ts',
    'src/side/index-data.json',
    'tests/unit/button.test.ts',
    'README.md',
    'package.json',
  ];

  test('puts a match in the file name before a match in the folders', () => {
    expect(rankPaths(paths, 'button').slice(0, 3)).toEqual(['tests/unit/button.test.ts', 'src/components/Button.tsx', 'src/components/ButtonGroup.tsx']);
    expect(rankPaths(paths, 'button').at(-1)).toBe('docs/buttons/overview.md');
    expect(rankPaths(paths, 'index')[0]).toBe('src/index.ts');
  });

  test('prefers letters that follow each other and that start a word', () => {
    expect(rankPaths(['src/a_b_c.ts', 'src/abc.ts', 'src/axbxc.ts'], 'abc')).toEqual(['src/abc.ts', 'src/a_b_c.ts', 'src/axbxc.ts']);
    expect(rankPaths(paths, 'bg')[0]).toBe('src/components/ButtonGroup.tsx');
    expect(rankPaths(paths, 'pj')).toEqual(['package.json']);
  });

  test('matches letters in order only, whatever their case, and ignores spaces', () => {
    expect(rankPaths(paths, 'README')).toEqual(['README.md']);
    expect(rankPaths(paths, 'read me')).toEqual(['README.md']);
    expect(rankPaths(paths, 'emdaer')).toEqual([]);
    expect(rankPaths(paths, 'src/idx')[0]).toBe('src/index.ts');
    expect(rankPaths(paths, 'zzz')).toEqual([]);
  });

  test('returns the paths as given when nothing is typed, and respects the limit', () => {
    expect(rankPaths(paths, '')).toEqual(paths);
    expect(rankPaths(paths, ' ', 2)).toEqual(paths.slice(0, 2));
    expect(rankPaths(paths, 's', 3).length).toBe(3);
  });

  test('reports which characters matched', () => {
    expect(fuzzyMatch('src/app.ts', 'app')?.positions).toEqual([4, 5, 6]);
    expect(fuzzyMatch('src/components/ButtonGroup.tsx', 'bg')?.positions).toEqual([15, 21]);
    expect(fuzzyMatch('a/b.ts', 'xyz')).toBeNull();
    expect(fuzzyMatch('a/b.ts', '')).toEqual({ score: 0, positions: [] });
    const long = `${'d/'.repeat(300)}target.ts`;
    expect(fuzzyMatch(long, 'target')?.positions.length).toBe(6);
  });
});
