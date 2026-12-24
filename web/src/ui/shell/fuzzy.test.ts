import { describe, expect, it } from 'vitest';
import { fuzzyIndex, fuzzyMatch, fuzzyRank, highlightRuns } from './fuzzy';

const rank = (query: string, paths: string[], limit?: number) => fuzzyRank(query, fuzzyIndex(paths), limit).map((hit) => hit.path);
const one = (query: string, path: string) => fuzzyMatch(query, fuzzyIndex([path])[0]!);
const matched = (query: string, path: string) => one(query, path)!.positions.map((at) => path[at]).join('');

describe('fuzzyMatch', () => {
  it('needs every letter, in order', () => {
    expect(one('abc', 'a/b/c.txt')).not.toBeNull();
    expect(one('cba', 'a/b/c.txt')).toBeNull();
    expect(one('abcd', 'a/b/c.txt')).toBeNull();
    expect(one('longer than the path', 'a.ts')).toBeNull();
  });

  it('does not care about case or spaces in the query', () => {
    expect(one('APP', 'src/App.tsx')).not.toBeNull();
    expect(one('app tsx', 'src/App.tsx')).not.toBeNull();
  });

  it('returns positions that spell the query', () => {
    expect(matched('viewjs', 'src/view.js')).toBe('viewjs');
    expect(matched('sv', 'src/view.js')).toBe('sv');
    const hit = one('api', 'src/api.js')!;
    expect(hit.positions).toEqual([4, 5, 6]);
  });

  it('prefers letters in a row over the first ones it meets', () => {
    // a greedy matcher would take the a, b, c scattered at the front
    const hit = one('abc', 'a_b_c_abc.ts')!;
    expect(hit.positions).toEqual([6, 7, 8]);
  });

  it('matches a query with a slash against the whole path', () => {
    const hit = one('src/ma', 'src/main.js')!;
    expect(hit.positions).toEqual([0, 1, 2, 3, 4, 5]);
    expect(one('lib/ma', 'src/main.js')).toBeNull();
  });

  it('matches everything on an empty query', () => {
    expect(one('', 'src/main.js')).toEqual({ path: 'src/main.js', score: 0, positions: [] });
    expect(one('   ', 'src/main.js')!.positions).toEqual([]);
  });

  it('still matches a very long path', () => {
    const long = `${'deep/'.repeat(200)}target.ts`;
    const hit = one('target', long)!;
    expect(hit.positions.map((at) => long[at]).join('')).toBe('target');
  });
});

describe('fuzzyRank', () => {
  const project = ['README.md', 'index.html', 'package.json', 'src/api.js', 'src/main.js', 'src/util/format.js', 'src/view.js', 'styles/main.css', 'tests/api.test.js'];

  it('puts a match in the file name above a match spread over folders', () => {
    expect(rank('api', ['src/apiary/index.js', 'lib/a/p/i/thing.js', 'src/api.js'])[0]).toBe('src/api.js');
    expect(rank('main', ['main/src/other.js', 'src/main.js'])[0]).toBe('src/main.js');
  });

  it('puts a file name that starts with the query first', () => {
    expect(rank('view', ['src/preview.js', 'src/view.js', 'src/overview.md'])[0]).toBe('src/view.js');
  });

  it('puts word starts above letters in the middle of a word', () => {
    expect(rank('fb', ['src/fabric.js', 'src/foo-bar.js'])).toEqual(['src/foo-bar.js', 'src/fabric.js']);
    expect(rank('cp', ['src/scope.ts', 'src/CommandPalette.tsx'])[0]).toBe('src/CommandPalette.tsx');
  });

  it('breaks ties with the shorter path, then by name', () => {
    expect(rank('main', project).slice(0, 2)).toEqual(['src/main.js', 'styles/main.css']);
    expect(rank('a', ['b/a.ts', 'a/a.ts'])).toEqual(['a/a.ts', 'b/a.ts']);
  });

  it('leaves out files that do not match', () => {
    expect(rank('api', project)).toEqual(['src/api.js', 'tests/api.test.js']);
    expect(rank('zzz', project)).toEqual([]);
  });

  it('keeps the list order and the limit on an empty query', () => {
    expect(rank('', project, 3)).toEqual(['README.md', 'index.html', 'package.json']);
  });

  it('returns no more than the limit', () => {
    const many = Array.from({ length: 500 }, (_, i) => `src/file${i}.ts`);
    expect(rank('file', many, 20)).toHaveLength(20);
  });

  it('ranks 20,000 paths fast enough to do on every keystroke', () => {
    const many = [];
    for (let i = 0; i < 20000; i++) many.push(`packages/pkg${i % 200}/src/components/Component${i}.tsx`);
    const index = fuzzyIndex(many);
    const started = performance.now();
    const hits = fuzzyRank('comp12', index, 50);
    const took = performance.now() - started;
    expect(hits).toHaveLength(50);
    expect(hits[0]!.path).toBe('packages/pkg12/src/components/Component12.tsx');
    expect(took).toBeLessThan(1500);
  });
});

describe('highlightRuns', () => {
  it('splits text into matched and unmatched runs', () => {
    expect(highlightRuns('api.js', [0, 1, 2])).toEqual([
      { text: 'api', hit: true },
      { text: '.js', hit: false },
    ]);
    expect(highlightRuns('view.js', [])).toEqual([{ text: 'view.js', hit: false }]);
    expect(highlightRuns('', [1])).toEqual([]);
  });

  it('uses the offset of the text inside the path', () => {
    // path "src/api.js": the name starts at 4
    expect(highlightRuns('api.js', [0, 4, 5], 4)).toEqual([
      { text: 'ap', hit: true },
      { text: 'i.js', hit: false },
    ]);
    expect(highlightRuns('src', [0, 4, 5], 0)).toEqual([
      { text: 's', hit: true },
      { text: 'rc', hit: false },
    ]);
  });
});
