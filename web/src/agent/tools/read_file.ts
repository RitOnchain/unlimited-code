import { isBinaryPath } from '../../engine';
import { num, str } from '../args';
import { defineTool } from './define';
import { fail, fsProblem, linesOf, notFound, numbered, plural, showLine, takeLines } from './util';

/** lines returned when the model gives no limit */
export const READ_LINES = 600;
/** lines of the file kept in the row the UI draws; the model's copy is not cut by this */
const SHOWN_LINES = 60;

export const readFile = defineTool({
  name: 'read_file',
  description:
    'Read a text file. Returns numbered lines, up to 600 at a time. For a longer file, call again with offset set to the next line number.',
  kind: 'read',
  params: [
    { name: 'path', type: 'string', role: 'path', required: true, description: 'File path relative to the project folder, like src/app.js', aliases: ['file_path', 'filepath', 'filename', 'file', 'target_file'] },
    { name: 'offset', type: 'number', description: 'Line number to start from. Default 1.', aliases: ['start', 'start_line', 'line', 'from'] },
    { name: 'limit', type: 'number', description: 'Most lines to return. Default 600.', aliases: ['lines', 'max_lines', 'num_lines', 'count'] },
    { name: 'end', type: 'number', description: 'Last line to return.', aliases: ['end_line', 'to'], hidden: true },
  ],
  example: '{"path": "src/app.js"}',
  title: (args) => `Read ${str(args, 'path') || 'a file'}`,

  async run(args, ctx) {
    const path = str(args, 'path');
    if (path === '') return fail('read_file needs the path of a file, not the project folder. Use list_dir to see the files.');
    if (isBinaryPath(path)) {
      return fail(`${path} is a binary file (an image, archive, font or similar), so it cannot be read as text. Do not try to read it again.`);
    }
    let text: string;
    try {
      text = await ctx.ws.readText(path);
    } catch (err) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : '';
      return fail(code === 'not_found' ? await notFound(ctx.ws, path, ctx.signal) : fsProblem(err, path));
    }
    ctx.files.markSeen(path, text);

    const lines = linesOf(text);
    const total = lines.length;
    if (total === 0) {
      return { content: `[${path} is empty: it has no lines]`, display: { kind: 'text', text: '(empty file)' }, effect: { read: { path, from: 1, to: 1 } } };
    }

    const from = Math.max(1, num(args, 'offset') ?? 1);
    if (from > total) {
      return fail(`${path} has only ${plural(total, 'line')}, so there is nothing at line ${from}. Call read_file with an offset from 1 to ${total}.`);
    }
    const end = num(args, 'end');
    const asked = num(args, 'limit') ?? (end !== undefined && end >= from ? end - from + 1 : READ_LINES);
    const want = Math.min(Math.max(1, asked), total - from + 1);

    const shown: string[] = [];
    for (let i = 0; i < want; i++) shown.push(numbered(from + i, showLine(lines[from - 1 + i]!)));
    // Room for the header and the "how to read more" line.
    const fit = takeLines(shown, Math.max(200, ctx.budget - 80));
    const to = from + fit - 1;

    const whole = from === 1 && to === total;
    const header = whole ? `[${path}: ${plural(total, 'line')}]` : `[${path}: lines ${from} to ${to} of ${total}]`;
    const parts = [header, shown.slice(0, fit).join('\n')];
    if (to < total) {
      const why = fit < want ? 'The rest did not fit in one result. ' : '';
      parts.push(`[${why}${plural(total - to, 'more line')} below. To go on, call read_file with path "${path}" and offset ${to + 1}.]`);
    }

    const preview = lines.slice(from - 1, Math.min(to, from - 1 + SHOWN_LINES)).map(showLine);
    if (fit > SHOWN_LINES) preview.push(`… ${plural(fit - SHOWN_LINES, 'more line')}`);
    return {
      content: parts.join('\n'),
      display: { kind: 'text', text: preview.join('\n') },
      effect: { read: { path, from, to } },
    };
  },
});
