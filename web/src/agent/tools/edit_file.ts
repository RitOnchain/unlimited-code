import { applyEdit, extname, isBinaryPath, toLf } from '../../engine';
import type { WsPath } from '../../contracts';
import { bool, str } from '../args';
import { defineTool } from './define';
import type { Args, ToolContext, ToolOutcome } from './types';
import { WEB_PAGE, diffDisplay, excerpt, fail, fsProblem, linesOf, notFound, plural } from './util';

const NUMBER_PREFIX = /^ {0,6}\d+\t/;

/** Removes read_file's line-number prefixes when every line of the text carries one. */
export function stripLineNumbers(text: string): string | null {
  const lines = toLf(text).split('\n');
  const filled = lines.filter((l) => l.trim() !== '');
  if (filled.length === 0 || !filled.every((l) => NUMBER_PREFIX.test(l))) return null;
  return lines.map((l) => l.replace(NUMBER_PREFIX, '')).join('\n');
}

type Plan =
  | { error: ToolOutcome }
  | { path: WsPath; before: string | null; after: string; count: number; firstLine: number; lines: number; loose: string };

async function plan(args: Args, ctx: ToolContext): Promise<Plan> {
  const path = str(args, 'path');
  if (path === '') return { error: fail('edit_file needs the path of a file, like src/app.js.') };
  if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
    return { error: fail('edit_file needs "old_string" (the exact text to replace) and "new_string" (the text to put there).') };
  }
  if (!ctx.ws.caps.write) return { error: fail(fsProblem({ code: 'read_only' }, path)) };
  if (isBinaryPath(path)) return { error: fail(`${path} is a binary file, so it cannot be edited as text.`) };

  let before: string;
  try {
    const entry = await ctx.ws.stat(path);
    if (!entry) {
      // Some models create files with an edit whose old_string is empty. That is clear enough to do.
      if (args.old_string === '') return { path, before: null, after: args.new_string, count: 1, firstLine: 1, lines: linesOf(args.new_string).length, loose: '' };
      return { error: fail(`${await notFound(ctx.ws, path, ctx.signal)} To create a new file, use write_file.`) };
    }
    if (entry.kind === 'dir') return { error: fail(`${path} is a folder, not a file.`) };
    before = await ctx.ws.readText(path);
  } catch (err) {
    return { error: fail(fsProblem(err, path)) };
  }

  if (!ctx.files.seen(path)) {
    return { error: fail(`You have not read ${path} in this conversation. Call read_file on it first, then send the edit again with text copied from what you read.`) };
  }

  let oldStr = args.old_string;
  let newStr = args.new_string;
  let res = applyEdit(before, oldStr, newStr, bool(args, 'replace_all'));
  if (!res.ok && res.code === 'not_found') {
    // The most common slip: old_string copied together with read_file's line numbers.
    const bare = stripLineNumbers(oldStr);
    if (bare !== null) {
      oldStr = bare;
      newStr = stripLineNumbers(newStr) ?? newStr;
      res = applyEdit(before, oldStr, newStr, bool(args, 'replace_all'));
    }
  }
  if (!res.ok) {
    // The engine's sentence already says what to do next; add only what it cannot know.
    const parts = [`${path} was not changed. ${res.message}`];
    if (res.hint) parts.push(`The closest line in the file is line ${res.hint.line}: ${res.hint.text}`);
    if (res.code === 'not_found') parts.push('Leave out the line numbers that read_file puts in front of each line.');
    return { error: fail(parts.join('\n')) };
  }
  const loose =
    res.mode === 'indent'
      ? ' The text matched after ignoring a difference in indentation; the new text was indented to fit the file.'
      : res.mode === 'trailing_ws'
        ? ' The text matched after ignoring spaces at the ends of lines.'
        : '';
  return { path, before, after: res.text, count: res.count, firstLine: res.firstLine, lines: Math.max(1, linesOf(newStr).length), loose };
}

export const editFile = defineTool({
  name: 'edit_file',
  description:
    'Change part of a file by replacing old_string with new_string. old_string must be copied exactly from read_file output, without the line numbers, and must match one place only. Read the file first.',
  kind: 'write',
  params: [
    { name: 'path', type: 'string', role: 'path', required: true, description: 'File path relative to the project folder, like src/app.js', aliases: ['file_path', 'filepath', 'filename', 'file', 'target_file'] },
    { name: 'old_string', type: 'string', role: 'body', required: true, description: 'The exact text to replace, copied from the file. Include a few lines around it if it is short.', aliases: ['old_str', 'old_text', 'search', 'old', 'find', 'original'] },
    { name: 'new_string', type: 'string', role: 'body', required: true, description: 'The text to put in its place. Empty to delete.', aliases: ['new_str', 'new_text', 'replace', 'new', 'replacement', 'updated'] },
    { name: 'replace_all', type: 'boolean', description: 'Replace every match, not only one. Default false.', aliases: ['all', 'global'] },
  ],
  example: '{"path": "src/app.js", "old_string": "const port = 3000;", "new_string": "const port = 8080;"}',
  title: (args) => `Edit ${str(args, 'path') || 'a file'}`,
  available: (ws) => ws.caps.write,

  async preview(args, ctx) {
    const p = await plan(args, ctx);
    return 'error' in p ? undefined : diffDisplay(p.path, p.before ?? '', p.after, p.before === null);
  },

  async run(args, ctx) {
    const p = await plan(args, ctx);
    if ('error' in p) return p.error;
    try {
      await ctx.files.write(p.path, p.after);
    } catch (err) {
      return fail(fsProblem(err, p.path));
    }
    const where =
      p.before === null
        ? `Created ${p.path}.`
        : p.count === 1
          ? `Edited ${p.path}: 1 replacement at line ${p.firstLine}.`
          : `Edited ${p.path}: ${plural(p.count, 'replacement')}, the first at line ${p.firstLine}.`;
    const next = WEB_PAGE.has(extname(p.path)) ? '\nCall check_page to make sure the page loads without errors.' : '';
    return {
      content: `${where}${p.loose}\nThe file now reads, around the change:\n${excerpt(p.after, p.firstLine, p.lines)}${next}`,
      display: diffDisplay(p.path, p.before ?? '', p.after, p.before === null),
      effect: { changed: [p.path] },
    };
  },
});
