/** Searching inside one file's text. ENGINE.md section 11. */
import { takeChars } from './text';

export interface GrepHit {
  /** 1-based */
  line: number;
  /** the matching line, without the spaces around it, at most 300 characters */
  text: string;
}

export interface GrepOptions {
  /** treat the query as a regular expression */
  regex?: boolean;
  caseSensitive?: boolean;
}

/** The lines of `text` that hold `query`. Plain text and case-insensitive unless the options say otherwise. */
export function grepText(text: string, query: string, options: GrepOptions = {}, max = 200): GrepHit[] {
  const hits: GrepHit[] = [];
  if (query === '') return hits;
  let test: (line: string) => boolean;
  if (options.regex === true) {
    let re: RegExp;
    try {
      re = new RegExp(query, options.caseSensitive === true ? '' : 'i');
    } catch {
      return hits; // not a valid expression: nothing matches
    }
    test = (line) => re.test(line);
  } else if (options.caseSensitive === true) {
    test = (line) => line.includes(query);
  } else {
    const needle = query.toLowerCase();
    test = (line) => line.toLowerCase().includes(needle);
  }

  let lineNo = 0;
  let start = 0;
  while (start <= text.length && hits.length < max) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    lineNo++;
    let line = text.slice(start, end);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (test(line)) hits.push({ line: lineNo, text: takeChars(line.trim(), 300) });
    start = end + 1;
  }
  return hits;
}

/** Is the query a usable regular expression? */
export function isValidRegex(query: string): boolean {
  try {
    new RegExp(query);
    return true;
  } catch {
    return false;
  }
}
