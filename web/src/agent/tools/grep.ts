import type { SearchMatch } from '../../contracts';
import { bool, clip, str } from '../args';
import { defineTool } from './define';
import { fail, messageOf, plural } from './util';

const MAX_MATCHES = 100;

/** `src`, `src/` and `./src` all mean "under src"; a pattern with a wildcard is used as it is. */
export function includeGlob(include: string): string | undefined {
  let p = include.trim().replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/^\/+/, '').replace(/\/+$/, '');
  if (p === '' || p === '.') return undefined;
  if (/[*?[{]/.test(p)) return p;
  // A name with a dot in its last part is taken as one file, anything else as a folder.
  return /\.[A-Za-z0-9]+$/.test(p) ? p : `${p}/**`;
}

export const grep = defineTool({
  name: 'grep',
  description:
    'Search the text of the project files. Returns matching lines as path:line: text. The query is plain text unless regex is true. Not case sensitive unless case_sensitive is true.',
  kind: 'read',
  params: [
    { name: 'query', type: 'string', required: true, description: 'The text to search for', aliases: ['q', 'pattern', 'search', 'text', 'regex_pattern', 'search_term', 'keyword'] },
    { name: 'include', type: 'string', description: 'Only search files matching this glob, like src/**/*.js', aliases: ['glob', 'path', 'file_pattern', 'files', 'dir', 'directory'] },
    { name: 'regex', type: 'boolean', description: 'Treat query as a regular expression. Default false.', aliases: ['is_regex', 'use_regex', 'regexp'] },
    { name: 'case_sensitive', type: 'boolean', description: 'Match upper and lower case exactly. Default false.', aliases: ['match_case'] },
  ],
  example: '{"query": "addEventListener", "include": "src/**/*.js"}',
  title: (args) => `Search for "${clip(str(args, 'query'), 60)}"`,

  async run(args, ctx) {
    const query = str(args, 'query');
    if (query.trim() === '') return fail('grep needs a "query": the text to search for.');
    const include = includeGlob(str(args, 'include'));
    const regex = bool(args, 'regex');
    let matches: SearchMatch[];
    let truncated: boolean;
    try {
      const res = await ctx.search(query, {
        regex,
        caseSensitive: bool(args, 'case_sensitive'),
        ...(include ? { include } : {}),
        maxMatches: MAX_MATCHES,
        signal: ctx.signal,
      });
      matches = res.matches;
      truncated = res.truncated;
    } catch (err) {
      if (ctx.signal.aborted) return fail('The search was stopped.');
      return fail(
        regex
          ? `The search failed: ${messageOf(err)}. If the query is not meant as a regular expression, set regex to false.`
          : `The search failed: ${messageOf(err)}`,
      );
    }
    const where = include ? ` in ${include}` : '';
    if (matches.length === 0) {
      const tip = !regex && /[\\^$|()[\]{}+*?]/.test(query) ? ' The query was searched as plain text; set regex to true if it is a pattern.' : ' Try a shorter or different word.';
      return { content: `No matches for "${clip(query, 80)}"${where}.${tip}`, display: { kind: 'matches', matches: [] } };
    }
    const lines = matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
    const files = new Set(matches.map((m) => m.path)).size;
    const more = truncated ? `\n[More matches were left out. Narrow the search with a longer query or with include.]` : '';
    return {
      content: `${plural(matches.length, 'match', 'matches')} in ${plural(files, 'file')}${where}:\n${lines.join('\n')}${more}`,
      display: { kind: 'matches', matches, ...(truncated ? { truncated: true } : {}) },
    };
  },
});
