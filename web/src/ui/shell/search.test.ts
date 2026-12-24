import { describe, expect, it } from 'vitest';
import { matchRange, patternError, resultSummary, searchRows } from './search';

describe('patternError', () => {
  it('accepts plain text and good patterns', () => {
    expect(patternError('render(', false)).toBeNull();
    expect(patternError('render\\(', true)).toBeNull();
    expect(patternError('', true)).toBeNull();
  });
  it('explains a broken pattern in plain words', () => {
    expect(patternError('render(', true)).toMatch(/not complete/);
    expect(patternError('[a-', true)).toMatch(/not complete/);
  });
});

describe('matchRange', () => {
  const plain = { regex: false, matchCase: false };
  it('finds plain text without regard to case by default', () => {
    expect(matchRange('export function Render(data) {', 'render(', plain)).toEqual([16, 23]);
    expect(matchRange('nothing here', 'render', plain)).toBeNull();
  });
  it('respects case when asked', () => {
    expect(matchRange('Render and render', 'render', { regex: false, matchCase: true })).toEqual([11, 17]);
    expect(matchRange('Render', 'render', { regex: false, matchCase: true })).toBeNull();
  });
  it('treats regex characters as text unless regex is on', () => {
    expect(matchRange('a.b a+b', 'a+b', plain)).toEqual([4, 7]);
    expect(matchRange('aab', 'a+b', { regex: true, matchCase: false })).toEqual([0, 3]);
  });
  it('never throws on a broken pattern or an empty match', () => {
    expect(matchRange('text', '(', { regex: true, matchCase: false })).toBeNull();
    expect(matchRange('text', 'x*', { regex: true, matchCase: false })).toBeNull();
    expect(matchRange('text', '', plain)).toBeNull();
  });
});

describe('searchRows', () => {
  const matches = [
    { path: 'src/main.js', line: 5, text: 'render(await forecast(city));' },
    { path: 'src/view.js', line: 1, text: 'export function render(data) {' },
    { path: 'src/main.js', line: 2, text: "import { render } from './view.js';" },
  ];
  it('groups matches under their file, keeping first-seen order', () => {
    const { rows, files } = searchRows(matches, new Set());
    expect(files).toBe(2);
    expect(rows.map((row) => (row.kind === 'file' ? `${row.path} (${row.count})` : `  ${row.match.line}`))).toEqual(['src/main.js (2)', '  5', '  2', 'src/view.js (1)', '  1']);
  });
  it('hides the matches of a folded file but keeps its row', () => {
    const { rows } = searchRows(matches, new Set(['src/main.js']));
    expect(rows.map((row) => row.kind)).toEqual(['file', 'file', 'match']);
    expect(rows[0]).toMatchObject({ path: 'src/main.js', open: false, count: 2 });
  });
});

describe('resultSummary', () => {
  it('counts results and files in words', () => {
    expect(resultSummary(0, 0)).toBe('No results');
    expect(resultSummary(1, 1)).toBe('1 result in 1 file');
    expect(resultSummary(12, 4)).toBe('12 results in 4 files');
  });
});
