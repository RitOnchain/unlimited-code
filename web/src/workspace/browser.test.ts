import 'fake-indexeddb/auto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { WorkspaceError } from '../contracts';
import {
  createBrowserWorkspace,
  deleteBrowserWorkspace,
  listBrowserWorkspaces,
  openBrowserWorkspace,
} from './browser';
import { eraseAll, fileRange, forceMemoryDb, getAllKeys } from './db';
import { workspaceContract } from './testing/contract';

beforeEach(async () => {
  forceMemoryDb(false);
  await eraseAll();
});
afterAll(eraseAll);

workspaceContract('browser', async () => ({ ws: await createBrowserWorkspace('Test project') }));

const nextTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

describe('BrowserWorkspace', () => {
  test('starts with the files it is given and survives being reopened', async () => {
    const ws = await createBrowserWorkspace('  My   site ', { 'index.html': '<h1>Hi</h1>', 'img/dot.bin': new Uint8Array([1, 2, 3]) });
    expect(ws.name).toBe('My site');
    expect(ws.kind).toBe('browser');
    await ws.mkdir('empty');
    await ws.close();

    const again = await openBrowserWorkspace(ws.id);
    expect(again.name).toBe('My site');
    expect(await again.readText('index.html')).toBe('<h1>Hi</h1>');
    expect([...(await again.readBytes('img/dot.bin'))]).toEqual([1, 2, 3]);
    expect((await again.list('')).map((e) => e.path)).toEqual(['empty', 'img', 'index.html']);
    await again.close();
  });

  test('refuses starter files that contradict each other, and leaves nothing behind', async () => {
    await expect(createBrowserWorkspace('Bad', { a: 'file', 'a/b.txt': 'inside a file' })).rejects.toMatchObject({ code: 'not_dir' });
    await expect(createBrowserWorkspace('Bad', { '../escape.txt': 'x' })).rejects.toMatchObject({ code: 'bad_path' });
    expect(await listBrowserWorkspaces()).toEqual([]);
    expect(await getAllKeys('files')).toEqual([]);
  });

  test('lists and deletes projects', async () => {
    const a = await createBrowserWorkspace('First', { 'a.txt': '1' });
    await nextTurn();
    const b = await createBrowserWorkspace('owner/repo', { 'b.txt': '2' }, { kind: 'github', detail: 'owner/repo, branch main' });
    expect(b.kind).toBe('github');
    expect((await listBrowserWorkspaces()).map((r) => r.name)).toEqual(['owner/repo', 'First']);
    expect((await listBrowserWorkspaces())[0]).toMatchObject({ kind: 'github', detail: 'owner/repo, branch main' });

    await deleteBrowserWorkspace(a.id);
    expect((await listBrowserWorkspaces()).map((r) => r.id)).toEqual([b.id]);
    expect(await getAllKeys('files', fileRange(a.id))).toEqual([]);
    expect((await getAllKeys('files', fileRange(b.id))).length).toBe(1);
    await expect(openBrowserWorkspace(a.id)).rejects.toMatchObject({ code: 'not_found' });
    await a.close();
    await b.close();
  });

  test('a deleted project cannot be written to from a tab that still has it open', async () => {
    const ws = await createBrowserWorkspace('Gone soon', { 'a.txt': '1' });
    await deleteBrowserWorkspace(ws.id);
    await expect(ws.writeText('b.txt', '2')).rejects.toBeInstanceOf(WorkspaceError);
    expect(await getAllKeys('files', fileRange(ws.id))).toEqual([]);
    await ws.close();
  });

  test('two tabs on the same project see each other\'s changes', async () => {
    const first = await createBrowserWorkspace('Shared', { 'a.txt': '1' });
    const second = await openBrowserWorkspace(first.id);
    const heard: string[][] = [];
    second.onChange((paths) => heard.push(paths));

    await first.writeText('src/new.txt', 'from the first tab');
    await first.rename('a.txt', 'b.txt');
    await nextTurn();

    expect(heard).toEqual([['src/new.txt'], ['a.txt', 'b.txt']]);
    expect((await second.tree()).map((e) => e.path)).toEqual(['b.txt', 'src/new.txt']);
    expect(await second.readText('src/new.txt')).toBe('from the first tab');
    await first.close();
    await second.close();
  });

  test('writes many files at once and reports them as one change', async () => {
    const ws = await createBrowserWorkspace('Bulk');
    const seen: string[][] = [];
    ws.onChange((paths) => seen.push(paths));
    const files: [string, string][] = [];
    for (let i = 0; i < 950; i++) files.push([`pkg${i % 7}/file${i}.txt`, `content ${i}`]);
    await ws.writeMany(files);
    expect(seen.length).toBe(1);
    expect(seen[0]?.length).toBe(950);
    expect((await ws.tree()).length).toBe(950);
    expect(await ws.readText('pkg3/file3.txt')).toBe('content 3');
    const reopened = await openBrowserWorkspace(ws.id);
    expect((await reopened.tree()).length).toBe(950);
    await ws.close();
    await reopened.close();
  });

  test('stores only the bytes of a file that is a window on a larger buffer', async () => {
    const ws = await createBrowserWorkspace('Views');
    const big = new Uint8Array(1000).fill(7);
    await ws.writeMany([['part.bin', big.subarray(10, 14)]]);
    expect([...(await ws.readBytes('part.bin'))]).toEqual([7, 7, 7, 7]);
    const mine = new Uint8Array([1, 2, 3]);
    const pending = ws.writeBytes('mine.bin', mine);
    mine.fill(9);
    await pending;
    expect([...(await ws.readBytes('mine.bin'))]).toEqual([1, 2, 3]);
    await ws.close();
  });

  test('works without IndexedDB, in memory', async () => {
    forceMemoryDb(true);
    const ws = await createBrowserWorkspace('Private window', { 'a/b.txt': 'kept in memory' });
    await ws.rename('a', 'c');
    expect(await ws.readText('c/b.txt')).toBe('kept in memory');
    const again = await openBrowserWorkspace(ws.id);
    expect((await again.tree()).map((e) => e.path)).toEqual(['c/b.txt']);
    await ws.close();
    await again.close();
    forceMemoryDb(false);
  });
});
