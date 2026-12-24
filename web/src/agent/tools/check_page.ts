import { extname } from '../../engine';
import type { RunResult, RuntimeLog, WsPath } from '../../contracts';
import { str } from '../args';
import { defineTool } from './define';
import type { ReadWorkspace, ToolOutcome } from './types';
import { SCRIPT, WEB_PAGE, fail, messageOf, notFound, plural } from './util';

const MAX_LOGS = 80;
const MAX_LOG_CHARS = 600;

const cut = (text: string): string => (text.length <= MAX_LOG_CHARS ? text : `${text.slice(0, MAX_LOG_CHARS)} [cut]`);

/** Console lines with repeats folded, errors and warnings kept when the list is too long. */
export function consoleLines(logs: RuntimeLog[]): string[] {
  const folded: { level: string; text: string; times: number }[] = [];
  for (const log of logs) {
    const last = folded[folded.length - 1];
    if (last && last.level === log.level && last.text === log.text) last.times += 1;
    else folded.push({ level: log.level, text: log.text, times: 1 });
  }
  let shown = folded;
  let dropped = 0;
  if (folded.length > MAX_LOGS) {
    const loud = folded.filter((l) => l.level === 'error' || l.level === 'warn');
    shown = loud.length >= MAX_LOGS ? loud.slice(0, MAX_LOGS) : folded.filter((l, i) => l.level === 'error' || l.level === 'warn' || i < MAX_LOGS - loud.length);
    dropped = folded.length - shown.length;
  }
  const lines = shown.map((l) => `[${l.level}] ${cut(l.text)}${l.times > 1 ? ` (${l.times} times)` : ''}`);
  if (dropped > 0) lines.push(`[... ${plural(dropped, 'more console line')} not shown ...]`);
  return lines;
}

/** What a sandboxed run printed, in words a model can act on. Says so plainly when nothing was printed. */
export function describeRun(res: RunResult, what: { subject: string; verb: string; again: string }): ToolOutcome {
  const lines = consoleLines(res.logs);
  const errors = res.logs.filter((l) => l.level === 'error').length;
  const failed = !res.ok || res.error !== undefined || res.timedOut === true;
  const parts: string[] = [];

  if (res.timedOut) parts.push(`${what.subject} did not finish in time (stopped after ${res.ms} ms). It may be waiting for something, or stuck in a loop.`);
  else if (failed) parts.push(`${what.subject} ${what.verb} with an error.`);
  else if (errors > 0) parts.push(`${what.subject} ${what.verb}, but the console shows ${plural(errors, 'error')}.`);
  else parts.push(`${what.subject} ${what.verb} without errors (${res.ms} ms).`);

  if (res.error) parts.push(`Error: ${cut(res.error)}`);
  if (lines.length > 0) parts.push(`Console output:\n${lines.join('\n')}`);
  else parts.push('Nothing was printed to the console.');
  if (failed || errors > 0) parts.push(`Fix the cause in the code, then call ${what.again} again.`);

  const text = [res.error ? `error  ${res.error}` : '', ...lines].filter((l) => l !== '').join('\n');
  return {
    content: parts.join('\n'),
    ...(failed || errors > 0 ? { isError: true } : {}),
    display: { kind: 'text', text: text === '' ? 'No errors. Nothing was printed.' : text },
  };
}

/** The page to check when the model names none: index.html at the top, else the HTML file nearest the top. */
export async function findPage(ws: ReadWorkspace, signal: AbortSignal): Promise<WsPath | null> {
  const files = (await ws.tree({ signal })).map((f) => f.path).filter((p) => WEB_PAGE.has(extname(p)));
  if (files.length === 0) return null;
  const depth = (p: string): number => p.split('/').length;
  const isIndex = (p: string): number => (/(^|\/)index\.html?$/.test(p) ? 0 : 1);
  files.sort((a, b) => depth(a) - depth(b) || isIndex(a) - isIndex(b) || (a < b ? -1 : 1));
  return files[0] ?? null;
}

export const checkPage = defineTool({
  name: 'check_page',
  description:
    'Load an HTML page of the project in a sandbox and return what it printed to the console and any errors. Call it after you change a web page, and fix what it reports. Leave path out for the main page.',
  kind: 'read',
  params: [
    { name: 'path', type: 'string', role: 'path', description: 'The HTML file to load, like index.html. Leave out for the main page.', aliases: ['file_path', 'filepath', 'filename', 'file', 'page', 'entry', 'url', 'html'] },
  ],
  example: '{"path": "index.html"}',
  title: (args) => `Check ${str(args, 'path') || 'the page'}`,

  async run(args, ctx) {
    let entry = str(args, 'path');
    try {
      if (entry === '') {
        const found = await findPage(ctx.ws, ctx.signal);
        if (!found) return fail('There is no HTML page in this project, so there is nothing to check. Create one first, or give its path.');
        entry = found;
      } else {
        const stat = await ctx.ws.stat(entry);
        if (!stat) return fail(await notFound(ctx.ws, entry, ctx.signal));
        if (stat.kind === 'dir') {
          const inside = (await ctx.ws.list(entry)).find((e) => e.kind === 'file' && /(^|\/)index\.html?$/.test(e.path));
          if (!inside) return fail(`${entry} is a folder with no index.html in it. Give the path of an HTML file.`);
          entry = inside.path;
        }
      }
      if (!WEB_PAGE.has(extname(entry))) {
        const other = SCRIPT.has(extname(entry)) ? ' To run a script by itself, use run_script.' : '';
        return fail(`check_page loads HTML pages, and ${entry} is not one. Give the path of the .html file that uses it.${other}`);
      }
      const res = await ctx.checkPage(entry);
      return describeRun(res, { subject: entry, verb: 'loaded', again: 'check_page' });
    } catch (err) {
      return fail(`${entry || 'The page'} could not be checked: ${messageOf(err)}`);
    }
  },
});
