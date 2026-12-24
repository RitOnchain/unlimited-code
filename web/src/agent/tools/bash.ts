import { truncateMiddle } from '../../engine';
import { clip, num, str } from '../args';
import { defineTool } from './define';
import { fail, messageOf } from './util';

const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;
/** output kept in memory while a command runs; the result is cut to the tool budget afterwards */
const MAX_CAPTURE = 2_000_000;
/** output kept in the row the UI draws, so one noisy command does not bloat the saved conversation */
const SHOWN_TOKENS = 12_000;

export const bash = defineTool({
  name: 'bash',
  description:
    'Run a shell command in the project folder and return its output and exit code. Use it for tests, builds and installs. Do not use it to read or edit files: use read_file and edit_file.',
  kind: 'exec',
  params: [
    { name: 'command', type: 'string', required: true, description: 'The command to run, like npm test', aliases: ['cmd', 'script', 'shell_command', 'code'] },
    { name: 'timeout_ms', type: 'number', description: 'Stop the command after this many milliseconds. Default 120000.', aliases: ['timeout', 'timeout_millis'] },
  ],
  example: '{"command": "npm test"}',
  title: (args) => `Run ${clip((str(args, 'command').split('\n')[0] ?? '').trim(), 80) || 'a command'}`,
  available: (ws) => ws.caps.shell && typeof ws.exec === 'function',

  async preview(args) {
    const command = str(args, 'command').trim();
    return command === '' ? undefined : { kind: 'output', command, output: '', exitCode: null };
  },

  async run(args, ctx) {
    const command = str(args, 'command').trim();
    if (command === '') return fail('bash needs a "command" to run, like npm test.');
    if (!ctx.ws.caps.shell) {
      return fail('There is no shell in this project, so commands cannot be run. Use check_page to test a web page and run_script to run a JavaScript file.');
    }
    const asked = num(args, 'timeout_ms');
    const timeoutMs = Math.min(Math.max(asked !== undefined && asked > 0 ? asked : DEFAULT_TIMEOUT, 1000), MAX_TIMEOUT);

    let output = '';
    let dropped = 0;
    let exitCode: number | null | undefined;
    try {
      for await (const chunk of ctx.exec(command, { timeoutMs })) {
        if (chunk.kind === 'exit') {
          exitCode = chunk.code ?? null;
          continue;
        }
        const data = chunk.data ?? '';
        if (output.length + data.length > MAX_CAPTURE) dropped += data.length;
        else output += data;
        ctx.progress({ kind: 'output', command, output: truncateMiddle(output, SHOWN_TOKENS), exitCode: null });
      }
    } catch (err) {
      if (ctx.signal.aborted) return fail(`The command was stopped.${output ? `\nOutput so far:\n${truncateMiddle(output, ctx.budget)}` : ''}`);
      return fail(`The command could not be run: ${messageOf(err)}`);
    }

    const body = truncateMiddle(output.replace(/\s+$/, ''), Math.max(200, ctx.budget - 60));
    const parts: string[] = [];
    if (body === '') parts.push('The command printed nothing.');
    else parts.push(body);
    if (dropped > 0) parts.push(`[The output was very long: ${dropped.toLocaleString('en-US')} characters at the end were not kept.]`);
    if (exitCode === undefined || exitCode === null) parts.push(`[The command did not finish: it was stopped, or ran longer than ${Math.round(timeoutMs / 1000)} s.]`);
    else parts.push(`[exit code ${exitCode}]`);
    const failed = exitCode !== 0;
    return {
      content: parts.join('\n'),
      ...(failed ? { isError: true } : {}),
      display: { kind: 'output', command, output: truncateMiddle(output, SHOWN_TOKENS), exitCode: exitCode ?? null },
    };
  },
});
