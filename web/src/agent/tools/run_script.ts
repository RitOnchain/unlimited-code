import { extname } from '../../engine';
import { num, str } from '../args';
import { describeRun } from './check_page';
import { defineTool } from './define';
import { SCRIPT, WEB_PAGE, fail, messageOf, notFound } from './util';

export const runScript = defineTool({
  name: 'run_script',
  description:
    'Run one JavaScript or TypeScript file (.js, .mjs, .ts) in a sandbox and return what it printed. Use it to test a piece of logic.',
  kind: 'read',
  params: [
    { name: 'path', type: 'string', role: 'path', required: true, description: 'The script to run, like src/check.js', aliases: ['file_path', 'filepath', 'filename', 'file', 'script'] },
    { name: 'timeout_ms', type: 'number', description: 'Stop the script after this many milliseconds.', aliases: ['timeout'], hidden: true },
  ],
  example: '{"path": "src/check.js"}',
  title: (args) => `Run ${str(args, 'path') || 'a script'}`,

  async run(args, ctx) {
    const path = str(args, 'path');
    if (path === '') return fail('run_script needs the path of a .js, .mjs or .ts file.');
    const ext = extname(path);
    if (WEB_PAGE.has(ext)) return fail(`${path} is an HTML page. Use check_page to load it.`);
    if (!SCRIPT.has(ext)) {
      const shell = ctx.ws.caps.shell ? ' For anything else, use bash.' : ' There is no shell in this project, so other languages cannot be run here.';
      return fail(`run_script runs .js, .mjs and .ts files, and ${path} is not one.${shell}`);
    }
    try {
      const stat = await ctx.ws.stat(path);
      if (!stat) return fail(await notFound(ctx.ws, path, ctx.signal));
      if (stat.kind === 'dir') return fail(`${path} is a folder. Give the path of a script file.`);
      const timeout = num(args, 'timeout_ms');
      const res = await ctx.runScript(path, timeout !== undefined && timeout > 0 ? { timeoutMs: Math.min(timeout, 120_000) } : undefined);
      return describeRun(res, { subject: path, verb: 'ran', again: 'run_script' });
    } catch (err) {
      return fail(`${path} could not be run: ${messageOf(err)}`);
    }
  },
});
