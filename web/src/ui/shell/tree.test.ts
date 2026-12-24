import { describe, expect, it } from 'vitest';
import { buildTree, flattenTree, foldersWithChanges, rowWindow, scrollToRow, targetDir, treeKey, withAncestorsOpen } from './tree';
import type { TreeNode } from './tree';

const files = (...paths: string[]) => paths.map((path) => ({ path, kind: 'file' as const }));
const names = (node: TreeNode): string[] => node.children.map((child) => (child.kind === 'dir' ? `${child.name}/` : child.name));

describe('buildTree', () => {
  it('derives folders from file paths and puts folders first, then files, by name', () => {
    const root = buildTree(files('README.md', 'src/main.js', 'src/util/format.js', 'index.html', 'styles/main.css', '.gitignore', 'src/api.js'));
    expect(names(root)).toEqual(['src/', 'styles/', '.gitignore', 'index.html', 'README.md']);
    const src = root.children[0]!;
    expect(src.path).toBe('src');
    expect(names(src)).toEqual(['util/', 'api.js', 'main.js']);
    expect(src.children[0]!.children[0]!.path).toBe('src/util/format.js');
  });

  it('sorts names without regard to case and counts digits as numbers', () => {
    const root = buildTree(files('b.txt', 'A.txt', 'file10.txt', 'file2.txt', 'Zed.txt', 'a.txt'));
    // names that differ only by case keep a fixed order: capitals first
    expect(names(root)).toEqual(['A.txt', 'a.txt', 'b.txt', 'file2.txt', 'file10.txt', 'Zed.txt']);
  });

  it('ignores a path listed twice and an empty path', () => {
    const root = buildTree(files('a.txt', 'a.txt', ''));
    expect(names(root)).toEqual(['a.txt']);
  });

  it('keeps folder entries, extra folders and deleted files', () => {
    const root = buildTree([{ path: 'empty', kind: 'dir' }, { path: 'src/a.js', kind: 'file' }], { dirs: ['new/inner'], ghosts: ['src/gone.js', 'src/a.js'] });
    expect(names(root)).toEqual(['empty/', 'new/', 'src/']);
    expect(names(root.children[1]!)).toEqual(['inner/']);
    const src = root.children[2]!;
    expect(src.children.map((child) => [child.name, child.ghost])).toEqual([
      ['a.js', false],
      ['gone.js', true],
    ]);
  });

  it('builds 10,000 files quickly and only walks open folders when flattening', () => {
    const many = [];
    for (let dir = 0; dir < 100; dir++) for (let file = 0; file < 100; file++) many.push({ path: `pkg${dir}/src/file${file}.ts`, kind: 'file' as const });
    const started = performance.now();
    const root = buildTree(many);
    const built = performance.now() - started;
    expect(root.children).toHaveLength(100);
    expect(built).toBeLessThan(1500);

    expect(flattenTree(root, new Set())).toHaveLength(100);
    const rows = flattenTree(root, new Set(['pkg7', 'pkg7/src']));
    expect(rows).toHaveLength(100 + 1 + 100);
    // pkg7 sorts after pkg0..pkg6 because digits compare as numbers
    expect(rows[7]).toMatchObject({ path: 'pkg7', depth: 0, open: true });
    expect(rows[8]).toMatchObject({ path: 'pkg7/src', depth: 1, open: true });
    expect(rows[9]).toMatchObject({ path: 'pkg7/src/file0.ts', depth: 2, kind: 'file' });
  });
});

describe('flattenTree', () => {
  const root = buildTree(files('a/b/c.txt', 'a/d.txt', 'e.txt'));

  it('shows only the top level when nothing is open', () => {
    expect(flattenTree(root, new Set()).map((row) => row.path)).toEqual(['a', 'e.txt']);
  });

  it('lists the children of open folders in place, with their depth', () => {
    const rows = flattenTree(root, new Set(['a', 'a/b']));
    expect(rows.map((row) => [row.path, row.depth, row.open])).toEqual([
      ['a', 0, true],
      ['a/b', 1, true],
      ['a/b/c.txt', 2, false],
      ['a/d.txt', 1, false],
      ['e.txt', 0, false],
    ]);
  });

  it('does not show what is inside an open folder whose parent is closed', () => {
    expect(flattenTree(root, new Set(['a/b'])).map((row) => row.path)).toEqual(['a', 'e.txt']);
  });
});

describe('rowWindow', () => {
  it('draws the rows on screen plus the overscan', () => {
    expect(rowWindow(0, 280, 28, 1000, 4)).toEqual({ start: 0, end: 14, offset: 0, total: 28000 });
    expect(rowWindow(2800, 280, 28, 1000, 4)).toEqual({ start: 96, end: 114, offset: 96 * 28, total: 28000 });
  });

  it('never draws more than a screen and the overscan, however long the list', () => {
    const win = rowWindow(123456, 600, 28, 10000);
    expect(win.end - win.start).toBeLessThanOrEqual(Math.ceil(600 / 28) + 1 + 16);
    expect(win.start).toBeLessThanOrEqual(Math.floor(123456 / 28));
    expect(win.end).toBeGreaterThanOrEqual(Math.ceil((123456 + 600) / 28));
  });

  it('stays inside the list at both ends and when the scroll position is stale', () => {
    expect(rowWindow(-50, 300, 30, 5)).toEqual({ start: 0, end: 5, offset: 0, total: 150 });
    const past = rowWindow(99999, 300, 30, 100, 2);
    expect(past.end).toBe(100);
    expect(past.start).toBe(88);
  });

  it('is empty for an empty list or a row height of zero', () => {
    expect(rowWindow(0, 300, 28, 0)).toEqual({ start: 0, end: 0, offset: 0, total: 0 });
    expect(rowWindow(0, 300, 0, 10)).toEqual({ start: 0, end: 0, offset: 0, total: 0 });
  });

  it('draws the overscan rows even before the list has been measured', () => {
    expect(rowWindow(0, 0, 28, 100, 8)).toMatchObject({ start: 0, end: 8 });
  });
});

describe('scrollToRow', () => {
  it('leaves the scroll alone when the row is in view', () => {
    expect(scrollToRow(3, 0, 280, 28)).toBe(0);
  });
  it('scrolls up to a row above and down to a row below', () => {
    expect(scrollToRow(2, 200, 280, 28)).toBe(56);
    expect(scrollToRow(20, 0, 280, 28)).toBe(21 * 28 - 280);
  });
});

describe('tree helpers', () => {
  it('opens every folder above a path, and returns the same set when nothing changes', () => {
    const open = new Set(['src']);
    const next = withAncestorsOpen(open, 'src/util/deep/format.js');
    expect([...next].sort()).toEqual(['src', 'src/util', 'src/util/deep']);
    expect(withAncestorsOpen(next, 'src/util/x.js')).toBe(next);
    expect(withAncestorsOpen(open, 'top.txt')).toBe(open);
  });

  it('finds the folders that hold changed files', () => {
    expect([...foldersWithChanges(['src/util/a.js', 'tests/b.js', 'c.js'])].sort()).toEqual(['src', 'src/util', 'tests']);
  });

  it('picks the folder a new entry goes into', () => {
    expect(targetDir(null)).toBe('');
    expect(targetDir({ path: 'src/util', kind: 'dir' })).toBe('src/util');
    expect(targetDir({ path: 'src/util/a.js', kind: 'file' })).toBe('src/util');
    expect(targetDir({ path: 'a.js', kind: 'file' })).toBe('');
  });
});

describe('treeKey', () => {
  const root = buildTree(files('a/b/c.txt', 'a/d.txt', 'e.txt'));
  const rows = flattenTree(root, new Set(['a']));
  // rows: a (open), a/b (closed), a/d.txt, e.txt

  it('moves up and down and stops at the ends', () => {
    expect(treeKey(rows, 0, 'ArrowDown')).toEqual({ index: 1 });
    expect(treeKey(rows, 3, 'ArrowDown')).toEqual({ index: 3 });
    expect(treeKey(rows, 0, 'ArrowUp')).toEqual({ index: 0 });
    expect(treeKey(rows, 2, 'Home')).toEqual({ index: 0 });
    expect(treeKey(rows, 0, 'End')).toEqual({ index: 3 });
  });

  it('starts at the first row when nothing is picked yet', () => {
    expect(treeKey(rows, -1, 'ArrowDown')).toEqual({ index: 0 });
  });

  it('opens a closed folder with the right arrow, then steps into it', () => {
    expect(treeKey(rows, 1, 'ArrowRight')).toEqual({ index: 1, toggle: 'a/b' });
    expect(treeKey(rows, 0, 'ArrowRight')).toEqual({ index: 1 });
    expect(treeKey(rows, 2, 'ArrowRight')).toEqual({ index: 2 });
  });

  it('closes an open folder with the left arrow, or goes to the parent', () => {
    expect(treeKey(rows, 0, 'ArrowLeft')).toEqual({ index: 0, toggle: 'a' });
    expect(treeKey(rows, 2, 'ArrowLeft')).toEqual({ index: 0 });
    expect(treeKey(rows, 1, 'ArrowLeft')).toEqual({ index: 0 });
    expect(treeKey(rows, 3, 'ArrowLeft')).toEqual({ index: 3 });
  });

  it('ignores other keys and an empty tree', () => {
    expect(treeKey(rows, 0, 'x')).toBeNull();
    expect(treeKey([], 0, 'ArrowDown')).toBeNull();
  });
});
