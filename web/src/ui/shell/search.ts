/** Helpers for the search panel: checking a pattern, finding what to highlight in a result line, grouping results. */
import type { SearchMatch, WsPath } from '../../contracts';

export interface SearchSwitches {
  regex: boolean;
  matchCase: boolean;
}

/** Null when the pattern can be used, else a plain sentence that says what is wrong. */
export function patternError(query: string, regex: boolean): string | null {
  if (!regex || !query) return null;
  try {
    new RegExp(query);
    return null;
  } catch {
    return 'That pattern is not complete. Check the brackets and backslashes.';
  }
}

/** Where the first match sits in a result line, as [start, end), or null when it cannot be found. */
export function matchRange(line: string, query: string, switches: SearchSwitches): [number, number] | null {
  if (!query) return null;
  if (switches.regex) {
    try {
      const found = new RegExp(query, switches.matchCase ? '' : 'i').exec(line);
      return found && found[0].length ? [found.index, found.index + found[0].length] : null;
    } catch {
      return null;
    }
  }
  const at = switches.matchCase ? line.indexOf(query) : line.toLowerCase().indexOf(query.toLowerCase());
  return at < 0 ? null : [at, at + query.length];
}

export type SearchRow = { kind: 'file'; path: WsPath; count: number; open: boolean } | { kind: 'match'; match: SearchMatch };

/** One row per file, followed by its matches unless that file is folded. Files keep the order they first appear in. */
export function searchRows(matches: readonly SearchMatch[], folded: ReadonlySet<WsPath>): { rows: SearchRow[]; files: number } {
  const groups = new Map<WsPath, SearchMatch[]>();
  for (const match of matches) {
    const group = groups.get(match.path);
    if (group) group.push(match);
    else groups.set(match.path, [match]);
  }
  const rows: SearchRow[] = [];
  for (const [path, group] of groups) {
    const open = !folded.has(path);
    rows.push({ kind: 'file', path, count: group.length, open });
    if (open) for (const match of group) rows.push({ kind: 'match', match });
  }
  return { rows, files: groups.size };
}

/** "12 results in 4 files" */
export function resultSummary(matches: number, files: number): string {
  if (!matches) return 'No results';
  return `${matches} ${matches === 1 ? 'result' : 'results'} in ${files} ${files === 1 ? 'file' : 'files'}`;
}
