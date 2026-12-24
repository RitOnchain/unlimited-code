import { describe, expect, test } from 'vitest';
import { DEFAULT_IGNORES, IgnoreMatcher, basename, dirname, extname, globMatch, isBinaryPath, joinPath, looksBinary, normalizePath } from '../../../src/engine/paths';
import { lcg, loadVectors, pick } from './helpers';

interface BytesRecipe {
  length: number;
  fill: number;
  nulAt: number[];
}

/** `length` bytes of value `fill`, with a 0 at each index in `nulAt`. */
function bytesOf(recipe: BytesRecipe): Uint8Array {
  const bytes = new Uint8Array(recipe.length).fill(recipe.fill);
  for (const at of recipe.nulAt) bytes[at] = 0;
  return bytes;
}

function run(fn: string, input: Record<string, unknown>): unknown {
  const i = input as { path: string; a: string; b: string; pattern: string; rules: string[]; isDir: boolean };
  if (fn === 'normalizePath') return normalizePath(i.path);
  if (fn === 'joinPath') return joinPath(i.a, i.b);
  if (fn === 'dirname') return dirname(i.path);
  if (fn === 'basename') return basename(i.path);
  if (fn === 'extname') return extname(i.path);
  if (fn === 'globMatch') return globMatch(i.pattern, i.path);
  if (fn === 'ignores') return new IgnoreMatcher(i.rules).ignores(i.path, i.isDir);
  if (fn === 'ignoresDefault') return new IgnoreMatcher(DEFAULT_IGNORES).ignores(i.path, i.isDir);
  if (fn === 'defaultIgnores') return DEFAULT_IGNORES;
  if (fn === 'isBinaryPath') return isBinaryPath(i.path);
  if (fn === 'looksBinary') return looksBinary(bytesOf(input as unknown as BytesRecipe));
  throw new Error(`unknown fn ${fn}`);
}

describe('paths vectors', () => {
  for (const c of loadVectors('paths').cases) {
    test(c.name, () => {
      expect(run(c.fn, c.in)).toEqual(c.out);
    });
  }
});

const PIECES = ['..', '.', '/', '\\', 'a', 'b.c', '~', 'C:', ' ', '%2e%2e', '//', '..\\', '../', './', 'x y', 'ド', '...', '.git', '\u0000', '\n', '%2f', '/..', '\\..\\'];

describe('paths properties', () => {
  test('a normalized path never has "..", ".", an empty segment, a leading "/" or a backslash', () => {
    const rnd = lcg(20261224);
    let accepted = 0;
    let refused = 0;
    for (let round = 0; round < 5000; round++) {
      let input = '';
      const n = pick(rnd, 9);
      for (let i = 0; i < n; i++) input += PIECES[pick(rnd, PIECES.length)]!;
      const got = normalizePath(input);
      if (!got.ok) {
        refused++;
        expect(got.error.length).toBeGreaterThan(5);
        continue;
      }
      accepted++;
      const path = got.path;
      expect(path.startsWith('/')).toBe(false);
      expect(path.endsWith('/')).toBe(false);
      expect(path.includes('\\')).toBe(false);
      for (let i = 0; i < path.length; i++) {
        const code = path.charCodeAt(i);
        expect(code >= 32 && code !== 127).toBe(true);
      }
      if (path !== '') {
        for (const segment of path.split('/')) {
          expect(segment).not.toBe('');
          expect(segment).not.toBe('.');
          expect(segment).not.toBe('..');
        }
      }
      // normalizing again changes nothing, unless the result now starts like a home or drive path
      if (!path.startsWith('~') && !/^[A-Za-z]:/.test(path)) expect(normalizePath(path)).toEqual({ ok: true, path });
    }
    expect(accepted).toBeGreaterThan(500);
    expect(refused).toBeGreaterThan(500);
  });

  test('a path that climbs above its start is always refused, however it is written', () => {
    const rnd = lcg(8);
    const sep = ['/', '\\', '//', '/./', '\\.\\'];
    for (let round = 0; round < 2000; round++) {
      const depth = pick(rnd, 4);
      const parts: string[] = [];
      for (let i = 0; i < depth; i++) parts.push(['a', 'b', 'src', 'x.y'][pick(rnd, 4)]!);
      const ups = depth + 1 + pick(rnd, 3);
      for (let i = 0; i < ups; i++) parts.push('..');
      parts.push('etc');
      let input = ['', '/', './', '\\', '//'][pick(rnd, 5)]!;
      for (let i = 0; i < parts.length; i++) input += (i === 0 ? '' : sep[pick(rnd, sep.length)]!) + parts[i]!;
      expect(normalizePath(input), input).toEqual({ ok: false, error: 'the path leaves the project' });
    }
  });

  test('dirname and basename split a path that joinPath puts back', () => {
    const rnd = lcg(9);
    for (let round = 0; round < 500; round++) {
      const parts: string[] = [];
      const n = 1 + pick(rnd, 5);
      for (let i = 0; i < n; i++) parts.push(['src', 'a.ts', '.env', 'x y', 'ド', 'b.tar.gz'][pick(rnd, 6)]!);
      const path = parts.join('/');
      expect(joinPath(dirname(path), basename(path))).toBe(path);
      expect(basename(path)).toBe(parts[parts.length - 1]);
      expect(extname(path)).toBe(extname(basename(path)));
    }
  });

  test('globs: a plain path matches itself, ** matches everything, * stays inside one folder', () => {
    const rnd = lcg(10);
    for (let round = 0; round < 500; round++) {
      const parts: string[] = [];
      const n = 1 + pick(rnd, 5);
      for (let i = 0; i < n; i++) parts.push(['src', 'lib', 'a.ts', 'b.test.js', '.env', 'ド', 'x-y_z'][pick(rnd, 7)]!);
      const path = parts.join('/');
      expect(globMatch(path, path)).toBe(true);
      expect(globMatch('**', path)).toBe(true);
      expect(globMatch('**/*', path)).toBe(true);
      expect(globMatch(`**/${parts[n - 1]!}`, path)).toBe(true);
      expect(globMatch(parts[n - 1]!, path)).toBe(true);
      expect(globMatch(parts.map(() => '*').join('/'), path)).toBe(true);
      expect(globMatch(`${parts.map(() => '*').join('/')}/*`, path)).toBe(false);
      if (n > 1) expect(globMatch(`${parts[0]!}/*`, path)).toBe(n === 2);
    }
  });

  test('globs: many stars do not make matching slow', () => {
    const path = `${'a/'.repeat(40)}a.ts`;
    const started = performance.now();
    expect(globMatch(`${'**/a/'.repeat(12)}**/b.ts`, path)).toBe(false);
    expect(globMatch(`${'*a*'.repeat(10)}.x`, 'a'.repeat(200))).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test('ignore rules: everything inside an ignored folder is ignored', () => {
    const rnd = lcg(11);
    const matcher = new IgnoreMatcher([...DEFAULT_IGNORES, '*.log', '!keep.log', '/secret', 'tmp/']);
    const names = ['src', 'node_modules', 'dist', 'a.ts', 'keep.log', 'x.log', 'tmp', 'secret', '.git', 'lib'];
    for (let round = 0; round < 2000; round++) {
      const parts: string[] = [];
      const n = 1 + pick(rnd, 5);
      for (let i = 0; i < n; i++) parts.push(names[pick(rnd, names.length)]!);
      for (let i = 1; i < n; i++) {
        if (matcher.ignores(parts.slice(0, i).join('/'), true)) expect(matcher.ignores(parts.join('/'), false), parts.join('/')).toBe(true);
      }
    }
    expect(matcher.ignores('', true)).toBe(false);
  });

  test('binary checks agree with the extension and the first 8,000 bytes only', () => {
    expect(isBinaryPath('deep/folder/Photo.PNG')).toBe(isBinaryPath('photo.png'));
    const bytes = new Uint8Array(16000).fill(97);
    for (const at of [0, 1, 4000, 7999]) {
      const copy = bytes.slice();
      copy[at] = 0;
      expect(looksBinary(copy)).toBe(true);
    }
    for (const at of [8000, 8001, 15999]) {
      const copy = bytes.slice();
      copy[at] = 0;
      expect(looksBinary(copy)).toBe(false);
    }
  });
});
