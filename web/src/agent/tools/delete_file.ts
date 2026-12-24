import { isBinaryPath } from '../../engine';
import type { WsPath } from '../../contracts';
import { str } from '../args';
import { defineTool } from './define';
import type { Args, ToolContext, ToolOutcome } from './types';
import { diffDisplay, fail, fsProblem, linesOf, notFound, plural } from './util';

type Plan = { error: ToolOutcome } | { path: WsPath; folder: boolean; before: string | null };

async function plan(args: Args, ctx: ToolContext): Promise<Plan> {
  const path = str(args, 'path');
  if (path === '') return { error: fail('delete_file needs the path of a file. The project folder itself cannot be deleted.') };
  if (!ctx.ws.caps.write) return { error: fail(fsProblem({ code: 'read_only' }, path)) };
  try {
    const entry = await ctx.ws.stat(path);
    if (!entry) return { error: fail(await notFound(ctx.ws, path, ctx.signal)) };
    if (entry.kind === 'dir') {
      const inside = await ctx.ws.list(path);
      if (inside.length > 0) {
        return {
          error: fail(
            `${path} is a folder with ${plural(inside.length, 'entry', 'entries')} in it. delete_file removes one file at a time, or an empty folder. Delete the files you mean one by one.`,
          ),
        };
      }
      return { path, folder: true, before: null };
    }
    if (isBinaryPath(path)) return { path, folder: false, before: null };
    try {
      return { path, folder: false, before: await ctx.ws.readText(path) };
    } catch {
      // Not readable as text (binary or very large): it can still be deleted, there is just no text to show.
      return { path, folder: false, before: null };
    }
  } catch (err) {
    return { error: fail(fsProblem(err, path)) };
  }
}

export const deleteFile = defineTool({
  name: 'delete_file',
  description: 'Delete one file, or one empty folder.',
  kind: 'write',
  params: [
    { name: 'path', type: 'string', role: 'path', required: true, description: 'File path relative to the project folder, like src/old.js', aliases: ['file_path', 'filepath', 'filename', 'file', 'target_file'] },
  ],
  example: '{"path": "src/old.js"}',
  title: (args) => `Delete ${str(args, 'path') || 'a file'}`,
  available: (ws) => ws.caps.write,

  async preview(args, ctx) {
    const p = await plan(args, ctx);
    if ('error' in p) return undefined;
    return p.before === null ? { kind: 'text', text: `Delete ${p.path}` } : diffDisplay(p.path, p.before, '');
  },

  async run(args, ctx) {
    const p = await plan(args, ctx);
    if ('error' in p) return p.error;
    try {
      await ctx.files.remove(p.path);
    } catch (err) {
      return fail(fsProblem(err, p.path));
    }
    const what = p.folder ? `Deleted the empty folder ${p.path}.` : p.before === null ? `Deleted ${p.path}.` : `Deleted ${p.path} (${plural(linesOf(p.before).length, 'line')}).`;
    return {
      content: what,
      display: p.before === null ? { kind: 'text', text: what } : diffDisplay(p.path, p.before, ''),
      effect: { changed: [p.path] },
    };
  },
});
