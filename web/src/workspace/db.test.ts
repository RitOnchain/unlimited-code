import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  compareKeys,
  del,
  eraseAll,
  fileRange,
  forceMemoryDb,
  get,
  getAll,
  getAllKeys,
  isPersistent,
  kvDel,
  kvGet,
  kvSet,
  prefixRange,
  put,
  tx,
  type FileRecord,
} from './db';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function file(ws: string, path: string, text = 'x', mtime = 1): FileRecord {
  const content = bytes(text);
  return { ws, path, kind: 'file', size: content.length, mtime, content };
}

afterAll(async () => {
  forceMemoryDb(false);
  await eraseAll();
});

describe.each([
  ['IndexedDB', false],
  ['the in-memory fallback', true],
])('db on %s', (_name, memory) => {
  beforeEach(async () => {
    forceMemoryDb(memory);
    await eraseAll();
  });

  test('says whether data is kept', async () => {
    expect(await isPersistent()).toBe(!memory);
  });

  test('keeps key/value pairs', async () => {
    expect(await kvGet('theme')).toBeUndefined();
    await kvSet('theme', { name: 'dark', size: 13 });
    expect(await kvGet('theme')).toEqual({ name: 'dark', size: 13 });
    await kvSet('theme', 'light');
    expect(await kvGet('theme')).toBe('light');
    await kvDel('theme');
    expect(await kvGet('theme')).toBeUndefined();
  });

  test('hands out copies, not the stored object', async () => {
    const value = { list: [1, 2] };
    await kvSet('k', value);
    value.list.push(3);
    const first = await kvGet<{ list: number[] }>('k');
    expect(first).toEqual({ list: [1, 2] });
    first?.list.push(9);
    expect(await kvGet('k')).toEqual({ list: [1, 2] });
  });

  test('finds the files of one workspace and of one folder', async () => {
    const paths = ['a/x.txt', 'a/sub/y.txt', 'a-b.txt', 'a0', 'ab/z.txt', 'b.txt', 'a'];
    await tx('files', 'readwrite', async (t) => {
      for (const p of paths) {
        if (p === 'a') continue;
        await t.put('files', file('one', p));
      }
      await t.put('files', file('two', 'other.txt'));
      await t.put('files', file('on', 'near.txt'));
      await t.put('files', file('one2', 'near.txt'));
    });
    const all = (await getAllKeys('files', fileRange('one'))).map((k) => (k as string[])[1]);
    expect(all).toEqual(['a-b.txt', 'a/sub/y.txt', 'a/x.txt', 'a0', 'ab/z.txt', 'b.txt']);
    const inA = (await getAllKeys('files', fileRange('one', 'a'))).map((k) => (k as string[])[1]);
    expect(inA).toEqual(['a/sub/y.txt', 'a/x.txt']);
    const inSub = (await getAll<FileRecord>('files', fileRange('one', 'a/sub'))).map((r) => r.path);
    expect(inSub).toEqual(['a/sub/y.txt']);

    await del('files', fileRange('one', 'a'));
    expect((await getAllKeys('files', fileRange('one'))).length).toBe(4);
    await del('files', fileRange('one'));
    expect(await getAllKeys('files', fileRange('one'))).toEqual([]);
    expect((await getAllKeys('files')).length).toBe(3);
  });

  test('lists file facts from the index without the bodies', async () => {
    await put('files', file('w', 'b.txt', 'hello', 20));
    await put('files', file('w', 'a.txt', 'hi', 10));
    await put('files', { ws: 'w', path: 'empty', kind: 'dir', size: 0, mtime: 30 } satisfies FileRecord);
    await put('files', file('other', 'c.txt'));
    const rows = await tx('files', 'readonly', (t) => t.indexKeys('files', 'entries', fileRange('w')));
    expect(rows.map((r) => r.key)).toEqual([
      ['w', 'a.txt', 'file', 2, 10],
      ['w', 'b.txt', 'file', 5, 20],
      ['w', 'empty', 'dir', 0, 30],
    ]);
    expect(rows[0]?.primaryKey).toEqual(['w', 'a.txt']);
    const stored = await get<FileRecord>('files', ['w', 'b.txt']);
    expect(new TextDecoder().decode(stored?.content)).toBe('hello');
  });

  test('walks an index backwards and stops at a limit', async () => {
    for (let i = 1; i <= 5; i++) {
      await put('sessions', { id: `s${i}`, workspaceId: 'w', updated: i * 100, title: `Chat ${i}`, messages: [] });
    }
    await put('sessions', { id: 'x', workspaceId: 'v', updated: 999, title: 'Elsewhere', messages: [] });
    const rows = await tx('sessions', 'readonly', (t) =>
      t.indexKeys('sessions', 'byWorkspace', { lower: ['w'], upper: ['w', []] }, { reverse: true, limit: 3 }),
    );
    expect(rows.map((r) => r.primaryKey)).toEqual(['s5', 's4', 's3']);
    expect(rows[0]?.key).toEqual(['w', 500, 'Chat 5']);
  });

  test('a transaction that fails leaves nothing behind', async () => {
    await kvSet('keep', 1);
    await expect(
      tx(['kv', 'meta'], 'readwrite', async (t) => {
        await t.put('kv', 2, 'keep');
        await t.put('kv', 3, 'new');
        await t.put('meta', { a: 1 }, 'm');
        throw new Error('stop here');
      }),
    ).rejects.toThrow('stop here');
    expect(await kvGet('keep')).toBe(1);
    expect(await kvGet('new')).toBeUndefined();
    expect(await get('meta', 'm')).toBeUndefined();
  });

  test('a transaction returns what its function returns and reads its own writes', async () => {
    const seen = await tx('kv', 'readwrite', async (t) => {
      await t.put('kv', 'v1', 'a');
      const inside = await t.get<string>('kv', 'a');
      await t.del('kv', 'a');
      return [inside, await t.get<string>('kv', 'a')];
    });
    expect(seen).toEqual(['v1', undefined]);
  });

  test('finds string keys by prefix', async () => {
    for (const k of ['ws/a', 'ws/b', 'ws0', 'wr/z', 'recents']) await put('meta', k.toUpperCase(), k);
    expect(await getAllKeys('meta', prefixRange('ws/'))).toEqual(['ws/a', 'ws/b']);
    expect((await getAllKeys('meta', prefixRange(''))).length).toBe(5);
  });

  test('eraseAll removes everything and the database works again afterwards', async () => {
    await kvSet('a', 1);
    await put('files', file('w', 'a.txt'));
    await put('meta', { id: 'w' }, 'ws/w');
    await put('handles', { name: 'folder' }, 'w');
    await put('sessions', { id: 's', workspaceId: 'w', updated: 1, title: 't' });
    await eraseAll();
    for (const store of ['kv', 'files', 'meta', 'handles', 'sessions'] as const) {
      expect(await getAllKeys(store)).toEqual([]);
    }
    await kvSet('b', 2);
    expect(await kvGet('b')).toBe(2);
  });
});

describe('db without IndexedDB', () => {
  const real = globalThis.indexedDB;

  afterEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', { value: real, configurable: true, writable: true });
    forceMemoryDb(false);
  });

  test('works in memory when the browser has no IndexedDB', async () => {
    forceMemoryDb(false);
    Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true, writable: true });
    expect(await isPersistent()).toBe(false);
    await kvSet('a', 1);
    expect(await kvGet('a')).toBe(1);
  });

  test('works in memory when opening the database is refused', async () => {
    forceMemoryDb(false);
    const refusing = {
      open(): never {
        throw new DOMException('A mutation operation was attempted on a database that did not allow mutations.', 'InvalidStateError');
      },
    };
    Object.defineProperty(globalThis, 'indexedDB', { value: refusing, configurable: true, writable: true });
    expect(await isPersistent()).toBe(false);
    await put('files', file('w', 'a.txt', 'kept in memory'));
    expect((await get<FileRecord>('files', ['w', 'a.txt']))?.size).toBe(14);
  });
});

describe('compareKeys', () => {
  test('orders numbers, then strings, then lists', () => {
    const keys = [['b'], 'b', 2, ['a', 'z'], 'a', 1, ['a'], [], ['a', 1]];
    const sorted = [...keys].sort(compareKeys);
    expect(sorted).toEqual([1, 2, 'a', 'b', [], ['a'], ['a', 1], ['a', 'z'], ['b']]);
  });
});
