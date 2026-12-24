/** Line endings and small string helpers. ENGINE.md section 1. */

export type Eol = '\n' | '\r\n';

/** "\r\n" when the text has more CRLF line ends than bare LF ones, else "\n". */
export function detectEol(text: string): Eol {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 10) continue;
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
    else lf++;
  }
  return crlf > 0 && crlf > lf ? '\r\n' : '\n';
}

/** Every CRLF becomes LF. A lone CR is left alone. */
export function toLf(text: string): string {
  return text.indexOf('\r\n') === -1 ? text : text.split('\r\n').join('\n');
}

/** `text` must be LF. Gives it the line ending `eol`. */
export function withEol(text: string, eol: Eol): string {
  return eol === '\n' ? text : text.split('\n').join('\r\n');
}

/** Splits on LF. "" gives [""]; a final LF gives a last empty element. */
export function splitLines(text: string): string[] {
  return text.split('\n');
}

const isBlank = (code: number): boolean => code === 32 || code === 9;

/** Removes trailing spaces and tabs. */
export function rtrim(line: string): string {
  let end = line.length;
  while (end > 0 && isBlank(line.charCodeAt(end - 1))) end--;
  return end === line.length ? line : line.slice(0, end);
}

/** Removes leading spaces and tabs. */
export function ltrim(line: string): string {
  const n = leadingWs(line).length;
  return n === 0 ? line : line.slice(n);
}

/** Removes leading and trailing spaces and tabs. */
export function trimWs(line: string): string {
  return ltrim(rtrim(line));
}

/** The run of spaces and tabs a line starts with. */
export function leadingWs(line: string): string {
  let i = 0;
  while (i < line.length && isBlank(line.charCodeAt(i))) i++;
  return line.slice(0, i);
}

/** Number of non-overlapping places `needle` occurs in `hay`, scanning left to right. `needle` must not be empty. */
export function countOccurrences(hay: string, needle: string): number {
  let n = 0;
  let at = hay.indexOf(needle);
  while (at !== -1) {
    n++;
    at = hay.indexOf(needle, at + needle.length);
  }
  return n;
}

/** Replaces every non-overlapping occurrence, left to right, without treating anything as a pattern. */
export function replaceEvery(hay: string, needle: string, replacement: string): string {
  let out = '';
  let from = 0;
  let at = hay.indexOf(needle);
  while (at !== -1) {
    out += hay.slice(from, at) + replacement;
    from = at + needle.length;
    at = hay.indexOf(needle, from);
  }
  return out + hay.slice(from);
}

/** 1-based line number of the character at `index` in LF text. */
export function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/** The first `max` characters of `text`, counted as Unicode characters, so a surrogate pair is never cut in half. */
export function takeChars(text: string, max: number): string {
  if (text.length <= max) return text;
  let i = 0;
  let count = 0;
  while (i < text.length && count < max) {
    const c = text.charCodeAt(i);
    const pair = c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff;
    i += pair ? 2 : 1;
    count++;
  }
  return text.slice(0, i);
}
