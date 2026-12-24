/** One set of tests that every kind of Workspace has to pass: browser, local folder and bridge. */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { WorkspaceError, type Workspace, type WorkspaceErrorCode } from '../../contracts';

export interface ContractSubject {
  ws: Workspace;
  cleanup?: () => Promise<void>;
}

async function codeOf(run: () => Promise<unknown>): Promise<WorkspaceErrorCode | 'no error' | 'other error'> {
  try {
    await run();
    return 'no error';
  } catch (e) {
    return e instanceof WorkspaceError ? e.code : 'other error';
  }
}

const paths = (entries: { path: string }[]): string[] => entries.map((e) => e.path);

export function workspaceContract(kind: string, make: () => Promise<ContractSubject>): void {
  describe(`Workspace contract: ${kind}`, () => {
    let ws: Workspace;
    let cleanup: (() => Promise<void>) | undefined;

    beforeEach(async () => {
      const subject = await make();
      ws = subject.ws;
      cleanup = subject.cleanup;
    });

    afterEach(async () => {
      await ws.close();
      await cleanup?.();
    });

    test('says what it is', () => {
      expect(ws.kind).toBe(kind);
      expect(ws.id).not.toBe('');
      expect(ws.name).not.toBe('');
      expect(ws.caps.write).toBe(true);
    });

    test('creates, reads and overwrites a file', async () => {
      expect(await ws.stat('notes.txt')).toBeNull();
      await ws.writeText('notes.txt', 'first');
      expect(await ws.readText('notes.txt')).toBe('first');
      await ws.writeText('notes.txt', 'second, longer');
      expect(await ws.readText('notes.txt')).toBe('second, longer');
      const stat = await ws.stat('notes.txt');
      expect(stat).toMatchObject({ path: 'notes.txt', kind: 'file', size: 14 });
      expect(typeof stat?.mtime).toBe('number');
    });

    test('keeps an empty file and raw bytes exactly', async () => {
      await ws.writeText('empty.txt', '');
      expect(await ws.readText('empty.txt')).toBe('');
      expect((await ws.stat('empty.txt'))?.size).toBe(0);
      const bytes = new Uint8Array([0, 1, 2, 250, 255, 0, 10]);
      await ws.writeBytes('data.bin', bytes);
      expect([...(await ws.readBytes('data.bin'))]).toEqual([...bytes]);
    });

    test('creates the folders above a new file', async () => {
      await ws.writeText('src/lib/deep/a.ts', 'export const a = 1;');
      expect(await ws.stat('src')).toMatchObject({ path: 'src', kind: 'dir' });
      expect(await ws.stat('src/lib/deep')).toMatchObject({ kind: 'dir' });
      expect(await ws.readText('src/lib/deep/a.ts')).toBe('export const a = 1;');
      expect(await ws.stat('')).toMatchObject({ path: '', kind: 'dir' });
    });

    test('lists folders first, then files, each by name', async () => {
      await ws.writeText('b.txt', '1');
      await ws.writeText('a.txt', '22');
      await ws.writeText('zeta/inner.txt', '1');
      await ws.writeText('alpha/inner.txt', '1');
      await ws.writeText('Beta.txt', '1');
      await ws.mkdir('empty');
      const root = await ws.list('');
      expect(paths(root)).toEqual(['alpha', 'empty', 'zeta', 'Beta.txt', 'a.txt', 'b.txt']);
      expect(root.map((e) => e.kind)).toEqual(['dir', 'dir', 'dir', 'file', 'file', 'file']);
      expect(root.find((e) => e.path === 'a.txt')?.size).toBe(2);
      expect(paths(await ws.list('alpha'))).toEqual(['alpha/inner.txt']);
      expect(await ws.list('empty')).toEqual([]);
      expect(await codeOf(() => ws.list('missing'))).toBe('not_found');
      expect(await codeOf(() => ws.list('a.txt'))).toBe('not_dir');
    });

    test('tree leaves out ignored folders and what the root .gitignore names', async () => {
      await ws.writeText('index.html', '<p>hi</p>');
      await ws.writeText('src/app.ts', 'x');
      await ws.writeText('src/app.log', 'x');
      await ws.writeText('node_modules/pkg/index.js', 'x');
      await ws.writeText('.git/HEAD', 'x');
      await ws.writeText('dist/out.js', 'x');
      await ws.writeText('secret/key.txt', 'x');
      await ws.writeText('keep.log', 'x');
      await ws.writeText('docs/readme.md', 'x');
      expect(paths(await ws.tree())).toEqual([
        'docs/readme.md',
        'index.html',
        'keep.log',
        'secret/key.txt',
        'src/app.log',
        'src/app.ts',
      ]);
      await ws.writeText('.gitignore', '# build output\n*.log\n!keep.log\nsecret/\n');
      expect(paths(await ws.tree())).toEqual(['.gitignore', 'docs/readme.md', 'index.html', 'keep.log', 'src/app.ts']);
      expect((await ws.tree()).every((e) => e.kind === 'file')).toBe(true);
      expect(paths(await ws.tree({ max: 2 }))).toEqual(['.gitignore', 'docs/readme.md']);
      // list() still shows what tree() hides
      expect(paths(await ws.list(''))).toContain('node_modules');
    });

    test('tree is in path order', async () => {
      for (const p of ['a/x.txt', 'a-b/x.txt', 'a.txt', 'a0.txt', 'B/x.txt']) await ws.writeText(p, 'x');
      expect(paths(await ws.tree())).toEqual(['B/x.txt', 'a-b/x.txt', 'a.txt', 'a/x.txt', 'a0.txt']);
    });

    test('renames a file', async () => {
      await ws.writeText('old.txt', 'content');
      await ws.rename('old.txt', 'sub/new.txt');
      expect(await ws.stat('old.txt')).toBeNull();
      expect(await ws.readText('sub/new.txt')).toBe('content');
      await ws.writeText('other.txt', 'x');
      expect(await codeOf(() => ws.rename('other.txt', 'sub/new.txt'))).toBe('exists');
      expect(await codeOf(() => ws.rename('missing.txt', 'x.txt'))).toBe('not_found');
      expect(await ws.readText('other.txt')).toBe('x');
    });

    test('renames a folder with everything in it', async () => {
      await ws.writeText('src/a.ts', 'a');
      await ws.writeText('src/deep/b.ts', 'b');
      await ws.mkdir('src/empty');
      await ws.writeText('keep.txt', 'k');
      await ws.rename('src', 'lib');
      expect(await ws.stat('src')).toBeNull();
      expect(await ws.readText('lib/a.ts')).toBe('a');
      expect(await ws.readText('lib/deep/b.ts')).toBe('b');
      expect(await ws.stat('lib/empty')).toMatchObject({ kind: 'dir' });
      expect(paths(await ws.tree())).toEqual(['keep.txt', 'lib/a.ts', 'lib/deep/b.ts']);
      expect(await codeOf(() => ws.rename('lib', 'lib/inside'))).toBe('bad_path');
    });

    test('removes a file and a folder with its contents', async () => {
      await ws.writeText('one/two/a.txt', 'a');
      await ws.writeText('one/two/b.txt', 'b');
      await ws.writeText('one/c.txt', 'c');
      await ws.remove('one/two/a.txt');
      expect(await ws.stat('one/two/a.txt')).toBeNull();
      expect(await ws.readText('one/two/b.txt')).toBe('b');
      await ws.remove('one');
      expect(await ws.stat('one')).toBeNull();
      expect(await ws.stat('one/two/b.txt')).toBeNull();
      expect(await ws.tree()).toEqual([]);
      expect(await codeOf(() => ws.remove('one'))).toBe('not_found');
      expect(await codeOf(() => ws.remove(''))).toBe('denied');
    });

    test('a folder stays when its last file is removed or moved away', async () => {
      await ws.writeText('box/only.txt', 'x');
      await ws.remove('box/only.txt');
      expect(await ws.stat('box')).toMatchObject({ kind: 'dir' });
      expect(await ws.list('box')).toEqual([]);
      await ws.writeText('crate/only.txt', 'x');
      await ws.rename('crate/only.txt', 'moved.txt');
      expect(await ws.stat('crate')).toMatchObject({ kind: 'dir' });
    });

    test('makes folders', async () => {
      await ws.mkdir('a/b/c');
      expect(await ws.stat('a/b/c')).toMatchObject({ kind: 'dir' });
      expect(paths(await ws.list('a'))).toEqual(['a/b']);
      await ws.mkdir('a/b/c');
      await ws.writeText('file.txt', 'x');
      expect(await codeOf(() => ws.mkdir('file.txt'))).toBe('exists');
    });

    test('tells files from folders', async () => {
      await ws.writeText('dir/file.txt', 'x');
      expect(await codeOf(() => ws.readText('dir'))).toBe('is_dir');
      expect(await codeOf(() => ws.readBytes('dir'))).toBe('is_dir');
      expect(await codeOf(() => ws.writeText('dir', 'x'))).toBe('is_dir');
      expect(await codeOf(() => ws.writeText('dir/file.txt/under.txt', 'x'))).toBe('not_dir');
      expect(await codeOf(() => ws.readText('nope.txt'))).toBe('not_found');
      expect(await codeOf(() => ws.readBytes('dir/nope.txt'))).toBe('not_found');
    });

    test('refuses binary and oversized files as text', async () => {
      await ws.writeBytes('image.dat', new Uint8Array([137, 80, 78, 71, 0, 0, 0, 13]));
      expect(await codeOf(() => ws.readText('image.dat'))).toBe('binary');
      expect((await ws.readBytes('image.dat')).length).toBe(8);
      const big = 'x'.repeat(2 * 1024 * 1024 + 1);
      await ws.writeText('big.txt', big);
      expect(await codeOf(() => ws.readText('big.txt'))).toBe('too_large');
      expect((await ws.readBytes('big.txt')).length).toBe(big.length);
      await ws.writeText('fits.txt', 'y'.repeat(2 * 1024 * 1024));
      expect((await ws.readText('fits.txt')).length).toBe(2 * 1024 * 1024);
    });

    test('never leaves the project folder', async () => {
      for (const bad of ['../x', 'a/../../b', '..', 'a/b/../../../c', 'C:\\Windows\\x', '~/x', 'a\u0000b']) {
        expect(await codeOf(() => ws.writeText(bad, 'x'))).toBe('bad_path');
        expect(await codeOf(() => ws.readText(bad))).toBe('bad_path');
        expect(await codeOf(() => ws.stat(bad))).toBe('bad_path');
        expect(await codeOf(() => ws.remove(bad))).toBe('bad_path');
        expect(await codeOf(() => ws.list(bad))).toBe('bad_path');
        expect(await codeOf(() => ws.rename('a.txt', bad))).toBe('bad_path');
      }
      // an absolute-looking path means "from the project root"
      await ws.writeText('/etc/passwd', 'inside the project');
      expect(await ws.readText('etc/passwd')).toBe('inside the project');
      await ws.writeText('./a/./b/../c.txt', 'tidy');
      expect(await ws.readText('a/c.txt')).toBe('tidy');
      expect(paths(await ws.tree())).toEqual(['a/c.txt', 'etc/passwd']);
    });

    test('tells listeners about every change', async () => {
      const seen: string[][] = [];
      const off = ws.onChange((changed) => seen.push(changed));
      await ws.writeText('a.txt', '1');
      await ws.writeBytes('b.bin', new Uint8Array([1]));
      await ws.rename('a.txt', 'c.txt');
      await ws.remove('b.bin');
      expect(seen).toEqual([['a.txt'], ['b.bin'], ['a.txt', 'c.txt'], ['b.bin']]);
      off();
      await ws.writeText('d.txt', '1');
      expect(seen.length).toBe(4);
    });

    test('a failed change tells nobody', async () => {
      const seen: string[][] = [];
      ws.onChange((changed) => seen.push(changed));
      await codeOf(() => ws.remove('missing.txt'));
      await codeOf(() => ws.rename('missing.txt', 'x.txt'));
      await codeOf(() => ws.writeText('../out.txt', 'x'));
      expect(seen).toEqual([]);
    });

    test('handles names in any language', async () => {
      const names = ['données/über café.txt', '日本語/ファイル.md', 'emoji 🚀/naïve file (1).txt', 'مرحبا.txt'];
      for (const name of names) await ws.writeText(name, `content of ${name}`);
      for (const name of names) expect(await ws.readText(name)).toBe(`content of ${name}`);
      expect(paths(await ws.tree()).sort()).toEqual([...names].sort());
      expect(paths(await ws.list('日本語'))).toEqual(['日本語/ファイル.md']);
      await ws.rename('日本語/ファイル.md', '日本語/名前.md');
      expect(await ws.readText('日本語/名前.md')).toBe('content of 日本語/ファイル.md');
    });

    test('keeps text exactly, whatever is in it', async () => {
      const text = 'line one\r\nline two\n\ttabbed "quoted" <tag> & é 漢字 🚀\n';
      await ws.writeText('mixed.txt', text);
      expect(await ws.readText('mixed.txt')).toBe(text);
    });
  });
}
