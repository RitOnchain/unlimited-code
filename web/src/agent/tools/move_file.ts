import type { ToolDisplay, WsPath } from '../../contracts';
import { str } from '../args';
import { defineTool } from './define';
import type { Args, ToolContext, ToolOutcome } from './types';
import { fail, fsProblem, notFound } from './util';

type Plan = { error: ToolOutcome } | { from: WsPath; to: WsPath };

async function plan(args: Args, ctx: ToolContext): Promise<Plan> {
  const from = str(args, 'from');
  const to = str(args, 'to');
  if (from === '' || to === '') return { error: fail('move_file needs "from" (the file to move) and "to" (its new path).') };
  if (from === to) return { error: fail(`"from" and "to" are both ${from}. Nothing to move.`) };
  if (!ctx.ws.caps.write) return { error: fail(fsProblem({ code: 'read_only' }, from)) };
  try {
    const source = await ctx.ws.stat(from);
    if (!source) return { error: fail(await notFound(ctx.ws, from, ctx.signal)) };
    if (source.kind === 'dir') {
      return { error: fail(`${from} is a folder. move_file moves one file at a time: move the files inside it one by one.`) };
    }
    const target = await ctx.ws.stat(to);
    if (target?.kind === 'dir') return { error: fail(`${to} is a folder. Give the full new path of the file, like ${to}/${from.split('/').pop() ?? 'file'}.`) };
    if (target) return { error: fail(`${to} already exists. Choose another name, or delete it first with delete_file.`) };
  } catch (err) {
    return { error: fail(fsProblem(err, from)) };
  }
  return { from, to };
}

const shown = (p: { from: WsPath; to: WsPath }): ToolDisplay => ({ kind: 'files', paths: [p.from, p.to], note: `Moved ${p.from} to ${p.to}` });

export const moveFile = defineTool({
  name: 'move_file',
  description: 'Move or rename one file. Fails if the new path already exists.',
  kind: 'write',
  params: [
    { name: 'from', type: 'string', role: 'path', required: true, description: 'Current path of the file', aliases: ['source', 'src', 'old_path', 'path', 'source_path', 'file_path', 'old_name'] },
    { name: 'to', type: 'string', role: 'path', required: true, description: 'New path of the file', aliases: ['destination', 'dest', 'dst', 'new_path', 'target', 'destination_path', 'target_path', 'new_name'] },
  ],
  example: '{"from": "src/util.js", "to": "src/lib/util.js"}',
  title: (args) => `Move ${str(args, 'from') || 'a file'} to ${str(args, 'to') || 'a new path'}`,
  available: (ws) => ws.caps.write,

  async preview(args, ctx) {
    const p = await plan(args, ctx);
    return 'error' in p ? undefined : { kind: 'files', paths: [p.from, p.to], note: `Move ${p.from} to ${p.to}` };
  },

  async run(args, ctx) {
    const p = await plan(args, ctx);
    if ('error' in p) return p.error;
    try {
      await ctx.files.rename(p.from, p.to);
    } catch (err) {
      return fail(fsProblem(err, p.from));
    }
    return {
      content: `Moved ${p.from} to ${p.to}. Other files that import or link to the old path may need the new one: use grep to find them.`,
      display: shown(p),
      effect: { changed: [p.from, p.to] },
    };
  },
});
