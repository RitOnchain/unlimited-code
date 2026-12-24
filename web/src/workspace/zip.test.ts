import 'fake-indexeddb/auto';
import { strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { createBrowserWorkspace, listBrowserWorkspaces } from './browser';
import { describeImport } from './common';
import { eraseAll, forceMemoryDb, getAllKeys } from './db';
import { LocalWorkspace } from './local';
import { FakeFs } from './testing/fakeFs';
import { exportZip, exportZipBlob, importDirectoryHandle, importFileList, importZip, safeEntryPath } from './zip';

beforeEach(async () => {
  forceMemoryDb(false);
  await eraseAll();
});
afterAll(eraseAll);

const text = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);

async function contents(ws: { tree(): Promise<{ path: string }[]>; readText(p: string): Promise<string> }): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await ws.tree()) out[entry.path] = await ws.readText(entry.path);
  return out;
}

/** Rewrites the name of one entry in a finished archive (same length), in both places a zip stores it. */
function renameEntry(zip: Uint8Array, from: string, to: string): Uint8Array {
  if (from.length !== to.length) throw new Error('same length only');
  const out = zip.slice();
  const a = strToU8(from);
  const b = strToU8(to);
  for (let i = 0; i + a.length <= out.length; i++) {
    if (a.every((byte, j) => out[i + j] === byte)) out.set(b, i);
  }
  return out;
}

/** Makes every entry claim a larger unpacked size, as a zip bomb's directory would. */
function claimSize(zip: Uint8Array, size: number): Uint8Array {
  const out = zip.slice();
  const view = new DataView(out.buffer);
  for (let i = 0; i + 46 <= out.length; i++) {
    if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, size, true);
  }
  return out;
}

describe('safeEntryPath', () => {
  test('accepts ordinary names and refuses anything that could leave the project', () => {
    expect(safeEntryPath('src/app.js')).toBe('src/app.js');
    expect(safeEntryPath('src\\win\\file.txt')).toBe('src/win/file.txt');
    expect(safeEntryPath('./a//b.txt')).toBe('a/b.txt');
    for (const bad of ['../evil.txt', 'a/../../evil.txt', 'a/../b.txt', '/etc/passwd', '\\\\server\\share', 'C:\\Windows\\x', 'c:evil', '~/x', 'a\u0000b', '', '/', '.']) {
      expect(safeEntryPath(bad), bad).toBeNull();
    }
  });
});

describe('importZip', () => {
  test('round trip: export a project, import the archive, get the same files', async () => {
    const original = await createBrowserWorkspace('My site', {
      'index.html': '<h1>Hi</h1>',
      'css/style.css': 'body { margin: 0 }',
      'data/été 🚀.json': '{"a":1}',
      'empty.txt': '',
      'img/pixel.dat': new Uint8Array([0, 1, 2, 3, 255]),
    });
    const zip = await exportZip(original);
    expect(Object.keys(unzipSync(zip)).sort()).toEqual(['My site/css/style.css', 'My site/data/été 🚀.json', 'My site/empty.txt', 'My site/img/pixel.dat', 'My site/index.html']);

    const copy = await importZip(zip, 'My site.zip');
    expect(copy.name).toBe('My site');
    expect(copy.kind).toBe('browser');
    expect((await copy.tree()).map((e) => e.path)).toEqual((await original.tree()).map((e) => e.path));
    expect(await copy.readText('data/été 🚀.json')).toBe('{"a":1}');
    expect(await copy.readText('empty.txt')).toBe('');
    expect([...(await copy.readBytes('img/pixel.dat'))]).toEqual([0, 1, 2, 3, 255]);
    expect(copy.importReport).toMatchObject({ imported: 5, bytes: 11 + 18 + 7 + 5 });
    expect(describeImport(copy.importReport!)).toBe('Imported 5 files.');

    const blob = await exportZipBlob(original);
    expect(blob.type).toBe('application/zip');
    const fromBlob = await importZip(blob, 'again');
    expect(await fromBlob.readText('index.html')).toBe('<h1>Hi</h1>');
    for (const ws of [original, copy, fromBlob]) await ws.close();
  });

  test('drops a single top-level folder, but not when files sit beside it', async () => {
    const wrapped = zipSync({ 'repo-main': { 'README.md': strToU8('readme'), src: { 'a.js': strToU8('a') } }, __MACOSX: { '._README.md': strToU8('junk') } });
    const one = await importZip(wrapped, 'repo');
    expect(await contents(one)).toEqual({ 'README.md': 'readme', 'src/a.js': 'a' });

    const flat = zipSync({ 'README.md': strToU8('readme'), src: { 'a.js': strToU8('a') } });
    const two = await importZip(flat, 'repo');
    expect(await contents(two)).toEqual({ 'README.md': 'readme', 'src/a.js': 'a' });

    // a project whose only folder is called "build" must not vanish into the ignore list
    const build = zipSync({ build: { 'index.html': strToU8('<p>site</p>'), node_modules: { 'x.js': strToU8('x') } } });
    const three = await importZip(build, 'build.zip');
    expect(await contents(three)).toEqual({ 'index.html': '<p>site</p>' });
    expect(three.importReport?.skipped.ignored).toBe(1);
    for (const ws of [one, two, three]) await ws.close();
  });

  test('zip-slip: entries that point outside the project are left out', async () => {
    const good: Zippable = { 'safe.txt': strToU8('safe'), 'aa/evil1.txt': strToU8('up'), 'bbbb/evil2.txt': strToU8('root'), 'cc/dd/evil3.txt': strToU8('mid'), 'ee/evil4.txt': strToU8('win') };
    let zip: Uint8Array = zipSync(good);
    zip = renameEntry(zip, 'aa/evil1.txt', '../evil1.txt');
    zip = renameEntry(zip, 'bbbb/evil2.txt', '/etc/evil2.txt');
    zip = renameEntry(zip, 'cc/dd/evil3.txt', 'cc/../evil3.txt');
    zip = renameEntry(zip, 'ee/evil4.txt', 'C:\\evil4.txt');
    expect(Object.keys(unzipSync(zip))).toContain('../evil1.txt');

    const ws = await importZip(zip, 'slip');
    expect(await contents(ws)).toEqual({ 'safe.txt': 'safe' });
    expect(ws.importReport).toMatchObject({ imported: 1, skipped: { unsafe: 4 } });
    expect(ws.importReport?.examples.sort()).toEqual(['../evil1.txt', '/etc/evil2.txt', 'C:\\evil4.txt', 'cc/../evil3.txt']);
    expect((await getAllKeys('files')).map((k) => (k as string[])[1])).toEqual(['safe.txt']);
    await ws.close();
  });

  test('leaves out links and entries that contradict each other', async () => {
    const zip = zipSync({
      'real.txt': strToU8('real'),
      link: [strToU8('/etc/passwd'), { os: 3, attrs: 0o120777 << 16 }],
      thing: strToU8('a file'),
      'thing/inside.txt': strToU8('cannot be inside a file'),
    });
    const ws = await importZip(zip, 'odd');
    expect(await contents(ws)).toEqual({ 'real.txt': 'real', thing: 'a file' });
    expect(ws.importReport?.skipped.unsafe).toBe(2);
    await ws.close();
  });

  test('zip bomb: stops at 10,000 entries', async () => {
    const many: Zippable = {};
    for (let i = 0; i < 10020; i++) many[`f${String(i).padStart(5, '0')}.txt`] = [strToU8('x'), { level: 0 }];
    const ws = await importZip(zipSync(many), 'many');
    expect((await ws.tree()).length).toBe(10000);
    expect(ws.importReport).toMatchObject({ imported: 10000, skipped: { overLimit: 20 } });
    expect(ws.importReport?.notes).toEqual(['The import stopped at the limit of 10,000 files or 200 MB.']);
    await ws.close();
  });

  test('zip bomb: stops before unpacking more than 200 MB', async () => {
    const files: Zippable = {};
    for (const name of ['a.txt', 'b.txt', 'c.txt']) files[name] = [strToU8(name), { level: 0 }];
    // Three entries that each claim 90 MB: the third would pass 200 MB and must not be unpacked.
    const ws = await importZip(claimSize(zipSync(files), 90 * 1024 * 1024), 'bomb');
    expect((await ws.tree()).map((e) => e.path)).toEqual(['a.txt', 'b.txt']);
    expect(ws.importReport).toMatchObject({ imported: 2, bytes: 10, skipped: { overLimit: 1 } });
    await ws.close();
  });

  test('says so when the file is not a zip, or has nothing usable in it', async () => {
    await expect(importZip(strToU8('this is not a zip archive at all, just text'), 'x')).rejects.toMatchObject({ code: 'bad_zip' });
    await expect(importZip(zipSync({ node_modules: { 'a.js': strToU8('x') }, '.git': { HEAD: strToU8('ref') } }), 'x')).rejects.toMatchObject({ code: 'empty' });
    await expect(importZip(zipSync({}), 'x')).rejects.toMatchObject({ code: 'empty' });
    expect(await listBrowserWorkspaces()).toEqual([]);
  });
});

describe('importFileList', () => {
  function picked(path: string, content: string): File {
    const file = new File([content], path.split('/').pop() as string);
    Object.defineProperty(file, 'webkitRelativePath', { value: path });
    return file;
  }

  test('imports a folder chosen with a file input, named after the folder', async () => {
    const ws = await importFileList([
      picked('my-app/index.html', '<p>hi</p>'),
      picked('my-app/src/main.js', 'main'),
      picked('my-app/node_modules/dep/index.js', 'dep'),
      picked('my-app/.git/HEAD', 'ref'),
      picked('my-app/.DS_Store', 'junk'),
    ]);
    expect(ws.name).toBe('my-app');
    expect(await contents(ws)).toEqual({ 'index.html': '<p>hi</p>', 'src/main.js': 'main' });
    expect(ws.importReport).toMatchObject({ imported: 2, skipped: { ignored: 3 } });
    await ws.close();
  });

  test('imports dropped files with paths given beside them, and loose files by name', async () => {
    const dropped = await importFileList(
      [
        { file: new File(['a'], 'a.txt'), path: 'docs/a.txt' },
        { file: new File(['b'], 'b.txt'), path: '../../b.txt' },
        { file: new File(['c'], 'c.txt'), path: 'c.txt' },
      ],
      'Dropped',
    );
    expect(dropped.name).toBe('Dropped');
    expect(await contents(dropped)).toEqual({ 'c.txt': 'c', 'docs/a.txt': 'a' });
    expect(dropped.importReport?.skipped.unsafe).toBe(1);

    const loose = await importFileList([new File(['x'], 'one.txt'), new File(['y'], 'two.txt')]);
    expect(loose.name).toBe('Imported files');
    expect(await contents(loose)).toEqual({ 'one.txt': 'x', 'two.txt': 'y' });
    await dropped.close();
    await loose.close();
  });
});

describe('importDirectoryHandle', () => {
  test('copies a folder into the browser without walking ignored folders', async () => {
    const fs = new FakeFs({ name: 'site' });
    fs.seed('index.html', '<p>hi</p>');
    fs.seed('assets/app.js', 'app');
    fs.seed('node_modules/big/index.js', 'x');
    fs.seed('node_modules/big/lib/more.js', 'x');
    fs.seed('target/debug/out', 'x');
    const ws = await importDirectoryHandle(fs.handle());
    expect(ws.name).toBe('site');
    expect(await contents(ws)).toEqual({ 'assets/app.js': 'app', 'index.html': '<p>hi</p>' });
    // one count per ignored folder: its files were never looked at
    expect(ws.importReport).toMatchObject({ imported: 2, skipped: { ignored: 2 } });
    await ws.close();

    const stop = new AbortController();
    stop.abort();
    await expect(importDirectoryHandle(fs.handle(), 'x', { signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('exportZip', () => {
  test('packs what the project shows, or everything when asked', async () => {
    const fs = new FakeFs({ name: 'local:app' });
    fs.seed('main.py', 'print(1)');
    fs.seed('.gitignore', 'secret.txt\n');
    fs.seed('secret.txt', 'hidden');
    fs.seed('dist/out.js', 'built');
    const ws = new LocalWorkspace('id', fs.handle());
    const shown = unzipSync(await exportZip(ws));
    expect(Object.keys(shown).sort()).toEqual(['local-app/.gitignore', 'local-app/main.py']);
    expect(text(shown['local-app/main.py'])).toBe('print(1)');
    const all = unzipSync(await exportZip(ws, { includeIgnored: true }));
    expect(Object.keys(all).sort()).toEqual(['local-app/.gitignore', 'local-app/dist/out.js', 'local-app/main.py', 'local-app/secret.txt']);
  });
});
