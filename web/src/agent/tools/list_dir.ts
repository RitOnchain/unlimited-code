import type { FileEntry } from '../../contracts';
import { str } from '../args';
import { defineTool } from './define';
import { fail, fsProblem, plural } from './util';

const MAX_ENTRIES = 200;

function size(bytes: number | undefined): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return ` (${bytes} B)`;
  if (bytes < 1024 * 1024) return ` (${(bytes / 1024).toFixed(1)} kB)`;
  return ` (${(bytes / 1024 / 1024).toFixed(1)} MB)`;
}

export const listDir = defineTool({
  name: 'list_dir',
  description: 'List the files and folders directly inside a folder. Leave path out for the project folder itself.',
  kind: 'read',
  params: [
    { name: 'path', type: 'string', role: 'path', description: 'Folder path relative to the project folder, like src. Leave out for the project folder.', aliases: ['dir', 'directory', 'folder', 'dir_path', 'directory_path', 'relative_path'] },
  ],
  example: '{"path": "src"}',
  title: (args) => (str(args, 'path') === '' ? 'List the project folder' : `List ${str(args, 'path')}`),

  async run(args, ctx) {
    const dir = str(args, 'path');
    let entries: FileEntry[];
    try {
      entries = await ctx.ws.list(dir);
    } catch (err) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : '';
      if (code === 'not_found') return fail(`There is no folder at ${dir}. Call list_dir without a path to see the project folder.`);
      return fail(fsProblem(err, dir));
    }
    const shownName = dir === '' ? 'The project folder' : dir;
    if (entries.length === 0) return { content: `${shownName} is empty.`, display: { kind: 'files', paths: [], note: 'Empty folder' } };

    const shown = entries.slice(0, MAX_ENTRIES);
    const lines = shown.map((e) => (e.kind === 'dir' ? `${e.path}/` : `${e.path}${size(e.size)}`));
    if (entries.length > shown.length) lines.push(`[... ${plural(entries.length - shown.length, 'more entry', 'more entries')} not shown. Use glob with a pattern to find a file.]`);
    return {
      content: `${shownName} holds ${plural(entries.length, 'entry', 'entries')} (folders end with /):\n${lines.join('\n')}`,
      display: { kind: 'files', paths: shown.map((e) => (e.kind === 'dir' ? `${e.path}/` : e.path)), note: plural(entries.length, 'entry', 'entries') },
    };
  },
});
