import { afterEach, describe, expect, test } from 'vitest';
import { COMMANDS, contextText, helpText, parseCommand } from './commands';
import { route, tracking } from './testing/harness';

const { make, problems } = tracking();
afterEach(() => expect(problems()).toEqual([]));

const kilo = route({ provider: 'kilo', model: 'auto-free', providerName: 'Kilo AI Gateway', modelName: 'Auto Free', rank: 90 });
const groq = route({ provider: 'groq', model: 'gpt-oss-120b', providerName: 'Groq', modelName: 'GPT-OSS 120B', rank: 70 });
const locked = route({ provider: 'google', model: 'gemma', providerName: 'Google AI Studio', modelName: 'Gemma', rank: 60, ready: false });

describe('parseCommand', () => {
  test('a slash and one word is a command; a path is not', () => {
    expect(parseCommand('/help')).toEqual({ name: 'help', arg: '' });
    expect(parseCommand('  /Compact keep the API notes  ')).toEqual({ name: 'compact', arg: 'keep the API notes' });
    expect(parseCommand('/model\ngroq')).toEqual({ name: 'model', arg: 'groq' });
    expect(parseCommand('/src/app.js is broken')).toBeNull();
    expect(parseCommand('/ help')).toBeNull();
    expect(parseCommand('what does /help do?')).toBeNull();
    expect(parseCommand('/123')).toBeNull();
  });
});

describe('slash commands', () => {
  test('/help lists every command and makes no request', async () => {
    const r = make();
    await r.agent.send('/help');
    expect(r.notices()).toEqual([helpText()]);
    for (const c of COMMANDS) expect(r.notices()[0]).toContain(`/${c.name}`);
    expect(r.notices()[0]).toContain('@src/app.js');
    expect(r.hub.requests).toHaveLength(0);
    expect(r.rows('user')).toHaveLength(0);
    expect(r.agent.data.messages).toEqual([]);
    expect(r.agent.data.title).toBe('');
  });

  test('an unknown command answers with the list', async () => {
    const r = make();
    await r.agent.send('/frobnicate now');
    expect(r.notices()[0]).toBe(`There is no command /frobnicate.\n${helpText()}`);
    expect(r.rows('notice')[0]!.level).toBe('warn');
    expect(r.hub.requests).toHaveLength(0);
  });

  test('/clear forgets the conversation and keeps the pins and the changes', async () => {
    const r = make({
      mode: 'auto',
      files: { 'a.txt': 'one\n', 'p.txt': 'pinned\n' },
      steps: [
        { calls: [{ name: 'todo_write', args: { todos: [{ text: 'x', status: 'pending' }] } }] },
        { calls: [{ name: 'write_file', args: { path: 'new.txt', content: 'n\n' } }] },
        { text: 'done' },
        { text: 'fresh start' },
      ],
    });
    await r.agent.pin('p.txt');
    await r.agent.send('do things');
    await r.agent.send('/clear');

    expect(r.agent.data.messages).toEqual([]);
    expect(r.agent.data.transcript).toEqual([]);
    expect(r.agent.data.todos).toEqual([]);
    expect(r.agent.data.title).toBe('');
    expect(r.agent.data.pinnedFiles).toEqual(['p.txt']);
    expect(r.agent.changes().map((c) => c.path)).toEqual(['new.txt']);
    expect(r.ws.text('new.txt')).toBe('n\n');
    expect(r.of('todos').at(-1)?.todos).toEqual([]);
    expect(r.of('transcript').at(-1)?.items).toEqual([]);
    expect(r.agent.data.totals.input).toBeGreaterThan(0);

    await r.agent.send('hello again');
    expect(r.hub.requests.at(-1)!.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(r.hub.requests.at(-1)!.messages[0]!.content).toContain('<file path="p.txt">');
    expect(r.agent.data.title).toBe('hello again');
    await r.agent.revert('new.txt');
    expect(r.ws.has('new.txt')).toBe(false);
  });

  test('/clear stops a running turn', async () => {
    const r = make({ steps: [{ text: 'Working', hold: true }] });
    const streaming = r.until((e) => e.type === 'status' && e.status === 'streaming');
    const done = r.agent.send('go');
    await streaming;
    await r.agent.send('/clear');
    await done;
    expect(r.agent.data.transcript).toEqual([]);
    expect(r.agent.busy()).toBe(false);
  });

  test('/compact summarizes now, and passes on what to keep', async () => {
    const r = make({ steps: [{ text: 'Hello.' }, { text: 'A short summary.' }] });
    await r.agent.send('hello');
    await r.agent.send('/compact the names of the files');
    expect(r.hub.requests[1]!.messages[1]!.content).toContain('Keep in particular: the names of the files');
    expect(r.agent.data.compactions).toBe(1);
    expect(r.rows('summary').map((s) => s.text)).toEqual(['A short summary.']);
  });

  test('/context shows where the tokens go', async () => {
    const r = make({ files: { 'AGENTS.md': 'Be brief.\n' }, steps: [{ text: 'Hello.' }] });
    await r.agent.send('hello');
    await r.agent.send('/context');
    const report = r.agent.context();
    expect(r.notices().at(-1)).toBe(contextText(report));
    const text = r.notices().at(-1)!;
    expect(text).toMatch(/^Context: [\d,]+ of 60,000 tokens \(\d+%\)\. The model's window is 128,000\.$/m);
    expect(text).toContain(`Project notes: ${report.notes}`);
    expect(text).toContain(`Conversation: ${report.messages}`);
    expect(text).toContain('Tool definitions: ');
  });

  test('/init asks the model to explore the project and write AGENTS.md', async () => {
    const r = make({
      mode: 'auto',
      files: { 'package.json': '{"name":"demo"}\n' },
      steps: [{ calls: [{ name: 'list_dir', args: {} }] }, { calls: [{ name: 'write_file', args: { path: 'AGENTS.md', content: '# demo\n' } }] }, { text: 'AGENTS.md is written.' }],
    });
    await r.agent.send('/init');
    expect(r.rows('user').map((u) => u.text)).toEqual(['/init']);
    expect(r.hub.requests[0]!.messages[1]!.content).toContain('write an AGENTS.md file');
    expect(r.ws.text('AGENTS.md')).toBe('# demo\n');
    expect(r.agent.data.title).toBe('Write AGENTS.md');
  });

  test('/init waits its turn', async () => {
    const r = make({ steps: [{ text: 'Working', hold: true }] });
    const streaming = r.until((e) => e.type === 'status' && e.status === 'streaming');
    const done = r.agent.send('go');
    await streaming;
    await r.agent.send('/init');
    expect(r.notices()).toEqual(['Stop the current task first, then use /init.']);
    r.agent.stop();
    await done;
  });

  test('/model pins the first ready route whose provider or model name holds the text; alone it means Auto', async () => {
    const r = make({ routes: [kilo, groq, locked], steps: [{ text: 'from groq', on: groq.key }, { text: 'from kilo', on: kilo.key }] });
    await r.agent.send('/model GROQ');
    expect(r.agent.data.pinned).toBe(groq.key);
    expect(r.notices().at(-1)).toBe('Model: Groq: GPT-OSS 120B.');
    await r.agent.send('hi');

    await r.agent.send('/model oss-120');
    expect(r.agent.data.pinned).toBe(groq.key);
    await r.agent.send('/model gemma');
    expect(r.notices().at(-1)).toBe('Google AI Studio needs a key before Gemma can be used. Add one in Settings.');
    expect(r.agent.data.pinned).toBe(groq.key);
    await r.agent.send('/model nothing-like-this');
    expect(r.notices().at(-1)).toBe('No model matches "nothing-like-this". Some that are ready: Kilo AI Gateway: Auto Free; Groq: GPT-OSS 120B.');

    await r.agent.send('/model');
    expect(r.agent.data.pinned).toBeNull();
    expect(r.notices().at(-1)).toBe('Model: Auto. The best free model that is available answers.');
    await r.agent.send('hi again');
    expect(r.saves.at(-1)!.pinned).toBeNull();
  });

  test('/usage shows the requests per provider and the tokens of this conversation', async () => {
    const r = make({ routes: [kilo, groq], steps: [{ error: 'rate_short', retryAfterMs: 30_000 }, { text: 'Hello.', usage: { input: 1200, output: 34 } }] });
    await r.agent.send('/usage');
    expect(r.notices().at(-1)).toBe('This conversation: 0 tokens sent, 0 received.\nNo requests were made to any provider yet.');
    await r.agent.send('hello');
    await r.agent.send('/usage');
    const text = r.notices().at(-1)!;
    expect(text).toContain('This conversation: 1,200 tokens sent, 34 received.');
    expect(text).toMatch(/Kilo AI Gateway: 1 requests in the last minute, 1 in the last hour, 1 today; 0 tokens today\. Resting for (29|30) s\./);
    expect(text).toContain('Groq: 1 requests in the last minute, 1 in the last hour, 1 today; 1,234 tokens today.');
  });

  test('/plan, /ask and /auto set the mode', async () => {
    const r = make({ files: { 'a.txt': 'a\n' }, steps: [{ text: 'a plan' }] });
    await r.agent.send('/plan');
    expect(r.agent.data.mode).toBe('plan');
    expect(r.notices().at(-1)).toContain('Plan mode is on.');
    await r.agent.send('what would you do?');
    expect(r.hub.requests[0]!.tools.map((t) => t.name)).not.toContain('write_file');
    await r.agent.send('/auto');
    expect(r.agent.data.mode).toBe('auto');
    expect(r.notices().at(-1)).toContain('Auto mode is on.');
    await r.agent.send('/ask');
    expect(r.agent.data.mode).toBe('ask');
    expect(r.saves.at(-1)!.mode).toBe('ask');
  });

  test('/undo takes back the last turn and its files', async () => {
    const r = make({
      mode: 'auto',
      files: { 'a.txt': 'one\n' },
      steps: [{ text: 'first' }, { calls: [{ name: 'write_file', args: { path: 'b.txt', content: 'b\n' } }] }, { text: 'second' }],
    });
    await r.agent.send('/undo');
    expect(r.notices()).toEqual(['There is nothing to undo.']);
    await r.agent.send('one');
    await r.agent.send('two');
    await r.agent.send('/undo');
    expect(r.ws.has('b.txt')).toBe(false);
    expect(r.rows('user').map((u) => u.text)).toEqual(['one']);
    expect(r.notices().at(-1)).toBe('The last turn was taken back, and 1 file was put back.');
    await r.agent.send('/undo');
    expect(r.notices().at(-1)).toBe('The last turn was taken back.');
    expect(r.agent.data.messages).toEqual([]);
  });
});
