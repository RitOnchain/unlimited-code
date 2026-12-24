import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { eraseAll, forceMemoryDb } from './db';
import { forgetLocalFolder, isLocalSupported, LocalWorkspace, openLocalFolder, pickLocalFolder, reopenLocalFolder } from './local';
import { workspaceContract } from './testing/contract';
import { FakeFs } from './testing/fakeFs';

// A real directory handle can be stored in IndexedDB. The fake one cannot be copied, so these tests keep it in memory.
beforeEach(async () => {
  forceMemoryDb(true);
  await eraseAll();
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, 'showDirectoryPicker');
  forceMemoryDb(false);
});

workspaceContract('local', async () => ({ ws: new LocalWorkspace('local_test', new FakeFs().handle()) }));
workspaceContract('local', async () => ({ ws: new LocalWorkspace('local_move', new FakeFs({ move: true }).handle()) }));

describe('LocalWorkspace', () => {
  test('sees what other programs put in the folder', async () => {
    const fs = new FakeFs({ name: 'my-app' });
    fs.seed('src/main.js', 'console.log(1)');
    fs.seed('node_modules/dep/index.js', 'x');
    const ws = new LocalWorkspace('id', fs.handle());
    expect(ws.name).toBe('my-app');
    expect(ws.caps).toEqual({ write: true, shell: false, watch: false });
    expect((await ws.tree()).map((e) => e.path)).toEqual(['src/main.js']);
    fs.seed('src/added.js', 'later');
    await ws.rescan();
    expect((await ws.tree()).map((e) => e.path)).toEqual(['src/added.js', 'src/main.js']);
    expect(await ws.readText('src/added.js')).toBe('later');
  });

  test('recovers when a folder it remembered was replaced', async () => {
    const fs = new FakeFs();
    fs.seed('src/a.txt', 'one');
    const ws = new LocalWorkspace('id', fs.handle());
    expect(await ws.readText('src/a.txt')).toBe('one');
    fs.root.children.delete('src');
    expect(await ws.stat('src/a.txt')).toBeNull();
    fs.seed('src/a.txt', 'two');
    expect(await ws.readText('src/a.txt')).toBe('two');
  });

  test('moves a folder by copying when the browser cannot move, and cleans up after itself', async () => {
    const fs = new FakeFs();
    fs.seed('old/a.txt', 'a');
    fs.seed('old/deep/b.txt', 'b');
    fs.seed('old/node_modules/x.js', 'ignored files move too');
    const ws = new LocalWorkspace('id', fs.handle());
    await ws.rename('old', 'new/place');
    expect(fs.dump()).toEqual({ 'new/place/a.txt': 'a', 'new/place/deep/b.txt': 'b', 'new/place/node_modules/x.js': 'ignored files move too' });
  });

  test('never deletes the only copy when just the capital letters of a name change', async () => {
    const plain = new FakeFs({ ignoreCase: true });
    plain.seed('readme.md', 'precious');
    const ws = new LocalWorkspace('id', plain.handle());
    await expect(ws.rename('readme.md', 'README.md')).rejects.toMatchObject({ code: 'exists' });
    expect(plain.dump()).toEqual({ 'readme.md': 'precious' });

    const moving = new FakeFs({ ignoreCase: true, move: true });
    moving.seed('readme.md', 'precious');
    await new LocalWorkspace('id', moving.handle()).rename('readme.md', 'README.md');
    expect(moving.dump()).toEqual({ 'README.md': 'precious' });
  });

  test('says clearly when permission was lost', async () => {
    const fs = new FakeFs();
    fs.seed('a.txt', 'x');
    const ws = new LocalWorkspace('id', fs.handle());
    fs.permission = 'prompt';
    await expect(ws.writeText('a.txt', 'y')).rejects.toMatchObject({ code: 'denied' });
    await expect(ws.readText('a.txt')).rejects.toMatchObject({ code: 'denied', message: expect.stringContaining('Open the folder again') });
    await expect(ws.tree()).rejects.toMatchObject({ code: 'denied' });
    fs.permission = 'granted';
    expect(fs.dump()).toEqual({ 'a.txt': 'x' });
  });

  test('tree stops early on a huge folder and can be stopped', async () => {
    const fs = new FakeFs();
    for (let i = 0; i < 300; i++) fs.seed(`d${String(i % 10)}/f${String(i).padStart(3, '0')}.txt`, 'x');
    const ws = new LocalWorkspace('id', fs.handle());
    const some = await ws.tree({ max: 25 });
    expect(some.length).toBe(25);
    expect(some[0]?.path).toBe('d0/f000.txt');
    const stop = new AbortController();
    stop.abort();
    await expect(ws.tree({ signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('opening local folders', () => {
  test('is only offered where the browser has a folder picker', () => {
    expect(isLocalSupported()).toBe(false);
    Object.defineProperty(globalThis, 'showDirectoryPicker', { value: async () => new FakeFs().handle(), configurable: true });
    expect(isLocalSupported()).toBe(true);
  });

  test('picks a folder for reading and writing, and null when the picker is closed', async () => {
    const fs = new FakeFs({ name: 'picked' });
    const asked: unknown[] = [];
    Object.defineProperty(globalThis, 'showDirectoryPicker', {
      configurable: true,
      value: async (options: unknown) => {
        asked.push(options);
        return fs.handle();
      },
    });
    const ws = await pickLocalFolder();
    expect(ws?.name).toBe('picked');
    expect(asked[0]).toMatchObject({ mode: 'readwrite' });

    Object.defineProperty(globalThis, 'showDirectoryPicker', {
      configurable: true,
      value: async () => {
        throw new DOMException('The user aborted a request.', 'AbortError');
      },
    });
    expect(await pickLocalFolder()).toBeNull();
    Reflect.deleteProperty(globalThis, 'showDirectoryPicker');
    await expect(pickLocalFolder()).rejects.toMatchObject({ code: 'denied' });
  });

  test('the same folder keeps its id, so its conversations are found again', async () => {
    const fs = new FakeFs({ name: 'site' });
    const first = await openLocalFolder(fs.handle());
    const second = await openLocalFolder(fs.handle());
    const other = await openLocalFolder(new FakeFs({ name: 'site' }).handle());
    expect(second.id).toBe(first.id);
    expect(other.id).not.toBe(first.id);
  });

  test('reopens a remembered folder, asking for permission only inside a click', async () => {
    const fs = new FakeFs({ name: 'site' });
    fs.seed('index.html', '<p>hi</p>');
    const { id } = await openLocalFolder(fs.handle());

    const ready = await reopenLocalFolder(id);
    expect(ready.status).toBe('ready');
    if (ready.status === 'ready') expect(await ready.workspace.readText('index.html')).toBe('<p>hi</p>');

    fs.permission = 'prompt';
    expect(await reopenLocalFolder(id)).toEqual({ status: 'needs_click', name: 'site' });

    fs.userGesture = true;
    fs.answer = 'denied';
    expect(await reopenLocalFolder(id)).toEqual({ status: 'denied', name: 'site' });

    fs.permission = 'prompt';
    fs.answer = 'granted';
    expect((await reopenLocalFolder(id)).status).toBe('ready');

    expect(await reopenLocalFolder('local_unknown')).toEqual({ status: 'missing' });
    await forgetLocalFolder(id);
    expect(await reopenLocalFolder(id)).toEqual({ status: 'missing' });
  });
});
