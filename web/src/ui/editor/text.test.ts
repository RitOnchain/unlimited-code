import { describe, expect, it } from 'vitest';
import { defaultIndent, detectIndent, editorFontPx, minimalChange } from './text';

const apply = (before: string, after: string): string => {
  const change = minimalChange(before, after);
  return change ? before.slice(0, change.from) + change.insert + before.slice(change.to) : before;
};

describe('minimalChange', () => {
  it('is null when nothing changed', () => {
    expect(minimalChange('same', 'same')).toBeNull();
    expect(minimalChange('', '')).toBeNull();
  });

  it('replaces only the part between the common start and end', () => {
    expect(minimalChange('const a = 1;\nconst b = 2;\n', 'const a = 1;\nconst b = 3;\n')).toEqual({ from: 23, to: 24, insert: '3' });
    expect(minimalChange('abc', 'abXc')).toEqual({ from: 2, to: 2, insert: 'X' });
    expect(minimalChange('abXc', 'abc')).toEqual({ from: 2, to: 3, insert: '' });
  });

  it('handles text added or removed at either end', () => {
    expect(minimalChange('', 'new file')).toEqual({ from: 0, to: 0, insert: 'new file' });
    expect(minimalChange('gone', '')).toEqual({ from: 0, to: 4, insert: '' });
    expect(minimalChange('tail', 'head tail')).toEqual({ from: 0, to: 0, insert: 'head ' });
    expect(minimalChange('head', 'head tail')).toEqual({ from: 4, to: 4, insert: ' tail' });
  });

  it('does not let the common start and end overlap in repeated text', () => {
    expect(minimalChange('aaa', 'aaaa')).toEqual({ from: 3, to: 3, insert: 'a' });
    expect(minimalChange('abab', 'ab')).toEqual({ from: 2, to: 4, insert: '' });
  });

  it('always produces the new text when applied', () => {
    const pairs: [string, string][] = [
      ['one\ntwo\nthree\n', 'one\n2\nthree\n'],
      ['export function render(data) {\n  el.textContent = 1;\n}\n', "import x from './x.js';\n\nexport function render(data) {\n  el.replaceChildren();\n}\n\nfunction card() {}\n"],
      ['x', 'y'],
      ['aXbXc', 'aYbYc'],
      ['emoji 😀 here', 'emoji 😁 here'],
      ['😀', '😀😀'],
    ];
    for (const [before, after] of pairs) expect(apply(before, after)).toBe(after);
  });

  it('never splits a character made of two code units', () => {
    // the two emoji share their first code unit
    const change = minimalChange('a😀b', 'a😁b')!;
    expect(change).toEqual({ from: 1, to: 3, insert: '😁' });
  });
});

describe('detectIndent', () => {
  it('finds two and four spaces', () => {
    expect(detectIndent('function a() {\n  return 1;\n}\n')).toBe('  ');
    expect(detectIndent('def a():\n    return 1\n')).toBe('    ');
    expect(detectIndent('a:\n    b:\n        c: 1\n')).toBe('    ');
  });

  it('finds tabs', () => {
    expect(detectIndent('func main() {\n\tfmt.Println("hi")\n\tif x {\n\t\treturn\n\t}\n}\n')).toBe('\t');
  });

  it('uses the fallback when no line is indented', () => {
    expect(detectIndent('')).toBe('  ');
    expect(detectIndent('a\nb\nc\n')).toBe('  ');
    expect(detectIndent('a\nb\n', '    ')).toBe('    ');
  });

  it('is not fooled by blank lines of spaces or by comment stars', () => {
    expect(detectIndent('/**\n * note\n */\nfunction a() {\n    return 1;\n}\n      \n')).toBe('    ');
  });

  it('never goes above eight spaces', () => {
    expect(detectIndent(`a\n${' '.repeat(12)}b\n`)).toBe(' '.repeat(8));
  });
});

describe('defaultIndent', () => {
  it('starts Go with tabs, Python with four spaces and the web with two', () => {
    expect(defaultIndent('go')).toBe('\t');
    expect(defaultIndent('python')).toBe('    ');
    expect(defaultIndent('typescript')).toBe('  ');
    expect(defaultIndent(null)).toBe('  ');
  });
});

describe('editorFontPx', () => {
  it('uses the setting as it is on most devices', () => {
    expect(editorFontPx(13, false)).toBe(13);
    expect(editorFontPx(18, false)).toBe(18);
  });

  it('never goes under 16 px on iPhone and iPad, where smaller text fields make the page zoom', () => {
    expect(editorFontPx(13, true)).toBe(16);
    expect(editorFontPx(20, true)).toBe(20);
  });

  it('keeps odd settings in a sane range', () => {
    expect(editorFontPx(2, false)).toBe(10);
    expect(editorFontPx(500, false)).toBe(32);
    expect(editorFontPx(Number.NaN, false)).toBe(13);
    expect(editorFontPx(13.4, false)).toBe(13);
  });
});
