import { globMatch } from '../../engine';
import type { WsPath } from '../../contracts';
import { str } from '../args';
import { defineTool } from './define';
import { fail, messageOf, plural } from './util';

const MAX_PATHS = 200;

/** Turns what the model wrote into a pattern the matcher understands. */
export function cleanPattern(pattern: string, base: string): string {
  let p = pattern.trim().replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/^\/+/, '');
  if (p === '' || p === '.') p = '**/*';
  // A bare folder name means everything in it.
  if (p.endsWith('/')) p = `${p}**/*`;
  const dir = base.replace(/\/+$/, '');
  return dir !== '' && !p.startsWith(`${dir}/`) ? `${dir}/${p.includes('/') ? p : `**/${p}`}` : p;
}

export const glob = defineTool({
  name: 'glob',
  description: 'Find files by name pattern. Examples: **/*.css, src/**/*.test.js, *.json. Returns matching paths.',
  kind: 'read',
  params: [
    { name: 'pattern', type: 'string', required: true, description: 'Glob pattern. * matches within one folder, ** matches across folders.', aliases: ['glob', 'glob_pattern', 'query', 'name', 'file_pattern', 'include'] },
    { name: 'path', type: 'string', role: 'path', description: 'Folder to search in.', aliases: ['dir', 'directory', 'folder', 'cwd'], hidden: true },
  ],
  example: '{"pattern": "**/*.css"}',
  title: (args) => `Find ${str(args, 'pattern') || 'files'}`,

  async run(args, ctx) {
    const pattern = cleanPattern(str(args, 'pattern'), str(args, 'path'));
    let files: WsPath[];
    try {
      files = (await ctx.ws.tree({ signal: ctx.signal })).map((f) => f.path);
    } catch (err) {
      return fail(`The file list could not be read: ${messageOf(err)}`);
    }
    let hits = files.filter((f) => globMatch(pattern, f));
    // "src/components" with no wildcard is a folder more often than a file.
    if (hits.length === 0 && !/[*?[{]/.test(pattern)) hits = files.filter((f) => f.startsWith(`${pattern}/`));
    if (hits.length === 0) {
      return {
        content: `No files match ${pattern}. Patterns look like **/*.js (every .js file) or src/**/*.css (under src). Ignored folders such as node_modules are not searched.`,
        display: { kind: 'files', paths: [], note: 'No matches' },
      };
    }
    const shown = hits.slice(0, MAX_PATHS);
    const more = hits.length > shown.length ? `\n[... ${plural(hits.length - shown.length, 'more file')} not shown. Use a narrower pattern.]` : '';
    return {
      content: `${plural(hits.length, 'file')} ${hits.length === 1 ? 'matches' : 'match'} ${pattern}:\n${shown.join('\n')}${more}`,
      display: { kind: 'files', paths: shown, note: plural(hits.length, 'match', 'matches') },
    };
  },
});
