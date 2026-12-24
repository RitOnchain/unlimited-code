/** Small text helpers for the editor. No CodeMirror in here, so they are cheap to import and easy to test. */

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/**
 * The smallest single replacement that turns `before` into `after`: the two texts keep their common start and end.
 * Used when the agent rewrites an open file, so the editor only touches the part that changed and the cursor,
 * the scroll position and the rest of the screen stay where they were. Null when the texts are equal.
 */
export function minimalChange(before: string, after: string): TextChange | null {
  if (before === after) return null;
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  let end = 0;
  while (end < shorter - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
  // never cut a surrogate pair in two
  if (start > 0 && isHighSurrogate(before.charCodeAt(start - 1))) start--;
  if (end > 0 && isLowSurrogate(before.charCodeAt(before.length - end))) end--;
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * What one press of Tab should insert in this file: a tab when the file indents with tabs, else as many spaces
 * as its smallest indent (2 to 8). `fallback` is used for a file with no indented line yet.
 */
export function detectIndent(text: string, fallback = '  '): string {
  let tabbed = 0;
  let spaced = 0;
  let smallest = Infinity;
  let line = 0;
  let at = 0;
  while (at < text.length && line < 400) {
    const first = text.charCodeAt(at);
    if (first === 9) {
      tabbed++;
    } else if (first === 32) {
      let width = 0;
      while (text.charCodeAt(at + width) === 32) width++;
      const next = text.charCodeAt(at + width);
      // a line of only spaces, or one space before "*" in a block comment, says nothing about the indent
      if (width >= 2 && !Number.isNaN(next) && next !== 10 && next !== 13) {
        spaced++;
        if (width < smallest) smallest = width;
      }
    }
    const end = text.indexOf('\n', at);
    if (end < 0) break;
    at = end + 1;
    line++;
  }
  if (tabbed > spaced) return '\t';
  if (!spaced) return fallback;
  return ' '.repeat(Math.min(8, smallest));
}

/** The indent a new file of this language starts with, before it has any indented line. */
export function defaultIndent(language: string | null): string {
  if (language === 'go') return '\t';
  if (language === 'python' || language === 'rust' || language === 'java' || language === 'csharp' || language === 'kotlin' || language === 'swift' || language === 'php' || language === 'c' || language === 'cpp') return '    ';
  return '  ';
}

/**
 * The font size the editor really uses. iPhone and iPad zoom the whole page when a text field under 16 px gets
 * focus, so there the size never goes below 16.
 */
export function editorFontPx(setting: number, ios: boolean): number {
  const size = Number.isFinite(setting) ? Math.min(32, Math.max(10, Math.round(setting))) : 13;
  return ios ? Math.max(16, size) : size;
}
