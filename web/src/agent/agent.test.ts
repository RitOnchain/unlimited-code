import { afterEach, describe, expect, test } from 'vitest';
import type { ChatMessage } from '../contracts';
import { ran, tracking, type Rig } from './testing/harness';

const PAGE = '<!doctype html>\n<html>\n  <body>\n    <h1>Hello</h1>\n    <script src="app.js"></script>\n  </body>\n</html>\n';
const APP = "const title = document.querySelector('h1');\ntitle.textContent = 'Hello';\n";

const { make, problems } = tracking();
afterEach(() => expect(problems()).toEqual([]));

const system = (r: Rig, n: number): string => {
  const first = r.hub.requests[n]!.messages[0]!;
  return first.role === 'system' ? first.content : '';
};
const lastOf = (messages: ChatMessage[]): ChatMessage => messages[messages.length - 1]!;

describe('a whole turn', () => {
  test('reads, edits, writes and checks a page, and ends with the right files', async () => {
    const r = make({
      mode: 'auto',
      files: { 'index.html': PAGE, 'app.js': APP },
      steps: [
        { text: 'I will look at the script first.', calls: [{ name: 'read_file', args: { path: 'app.js' } }] },
        { calls: [{ name: 'edit_file', args: { path: 'app.js', old_string: "title.textContent = 'Hello';", new_string: "title.textContent = 'Hello, world';" } }] },
        { calls: [{ name: 'write_file', args: { path: 'styles.css', content: 'h1 { color: teal; }\n' } }] },
        { calls: [{ name: 'check_page', args: { path: 'index.html' } }] },
        { text: 'Done. app.js now says "Hello, world" and styles.css is new.' },
      ],
    });
    await r.agent.send('Make the heading say Hello, world and add a stylesheet');

    expect(r.ws.text('app.js')).toBe("const title = document.querySelector('h1');\ntitle.textContent = 'Hello, world';\n");
    expect(r.ws.text('styles.css')).toBe('h1 { color: teal; }\n');
    expect(r.runtime.checked).toEqual(['index.html']);
    expect(r.hub.left).toBe(0);
    expect(r.hub.requests).toHaveLength(5);

    const rows = r.agent.data.transcript.map((t) => (t.kind === 'tool' ? `${t.title}: ${t.status}` : t.kind));
    expect(rows).toEqual(['user', 'assistant', 'Read app.js: done', 'Edit app.js: done', 'Write styles.css: done', 'Check index.html: done', 'assistant']);
    expect(r.of('turn_end').map((e) => e.reason)).toEqual(['done']);
    expect(r.of('status').at(-1)?.status).toBe('idle');
    expect(r.agent.data.title).toBe('Make the heading say Hello, world and add a stylesheet');

    // The model sees each result, and the edit result shows the changed lines so it need not read again.
    const results = r.results().map((m) => m.content);
    expect(results[0]).toContain("    2\ttitle.textContent = 'Hello';");
    expect(results[1]).toContain('Edited app.js: 1 replacement at line 2.');
    expect(results[1]).toContain("    2\ttitle.textContent = 'Hello, world';");
    expect(results[2]).toBe('Created styles.css (1 line).');
    expect(results[3]).toContain('index.html loaded without errors');
    expect(results[3]).toContain('Nothing was printed to the console.');

    expect(r.agent.changes().map((c) => `${c.path} ${c.status} +${c.added} -${c.removed}`)).toEqual(['app.js modified +1 -1', 'styles.css added +1 -0']);
    expect(r.of('files_changed').map((e) => e.paths)).toEqual([['app.js'], ['styles.css']]);
    expect(r.agent.data.totals).toEqual({ input: 500, output: 100 });
    expect(r.of('usage')).toHaveLength(5);
    expect(r.hub.successes).toHaveLength(5);
  });

  test('a page with an error is reported so the model can fix it', async () => {
    const r = make({
      mode: 'auto',
      files: { 'index.html': PAGE, 'app.js': APP },
      steps: [{ calls: [{ name: 'check_page', args: {} }] }, { text: 'The page has an error in app.js.' }],
    });
    r.runtime.answers.set('index.html', ran([['error', 'Uncaught ReferenceError: tittle is not defined']], { ok: false, error: 'ReferenceError: tittle is not defined' }));
    await r.agent.send('check it');
    const row = r.tool('check_page')[0]!;
    expect(row.status).toBe('error');
    expect(row.title).toBe('Check the page');
    expect(row.result?.content).toContain('index.html loaded with an error.');
    expect(row.result?.content).toContain('[error] Uncaught ReferenceError: tittle is not defined');
    expect(row.result?.content).toContain('then call check_page again');
    expect(r.runtime.checked).toEqual(['index.html']);
  });

  test('the request carries the system prompt, the tools and a history that only grows', async () => {
    const r = make({
      mode: 'auto',
      files: { 'a.txt': 'one\n' },
      steps: [{ calls: [{ name: 'read_file', args: { path: 'a.txt' } }] }, { calls: [{ name: 'list_dir', args: {} }] }, { text: 'ok' }],
    });
    await r.agent.send('look around');
    const [first, second, third] = r.hub.requests;
    expect(first!.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(second!.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(third!.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'tool']);
    // Nothing that was already sent is rewritten, so a provider can reuse what it cached.
    expect(system(r, 1)).toBe(system(r, 0));
    expect(system(r, 2)).toBe(system(r, 0));
    expect(second!.messages.slice(0, 2)).toEqual(first!.messages);
    expect(third!.messages.slice(0, 4)).toEqual(second!.messages);
    expect(first!.tools.map((t) => t.name)).toEqual(['read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep', 'delete_file', 'move_file', 'todo_write', 'check_page', 'run_script']);
    expect(first!.toolMode).toBe('native');
    expect(lastOf(r.agent.data.messages)).toEqual({ role: 'assistant', content: 'ok' });
  });
});


describe('saving', () => {
  test('the conversation is saved after every step', async () => {
    const r = make({ mode: 'auto', files: { 'a.txt': 'one\n' }, steps: [{ text: 'Reading.', calls: [{ name: 'read_file', args: { path: 'a.txt' } }] }, { text: 'Done.' }] });
    await r.agent.send('go');
    // After the user message, after each reply, after each tool result, and at the end of the turn.
    const shapes = r.saves.map((s) => s.messages.map((m) => m.role[0]).join(''));
    // (The first save is the one made when the mode was set, before anything was said.)
    expect(shapes).toEqual(['', 'u', 'ua', 'uat', 'uat', 'uata', 'uata']);
    expect(r.saves.every((s) => s.id === r.agent.data.id)).toBe(true);
    expect(r.saves.at(-1)).toEqual(structuredClone(r.agent.data));
    expect(r.saves.at(-1)!.updated).toBeGreaterThanOrEqual(r.saves[0]!.created);
  });

  test('a save that fails does not break the turn, and is reported once', async () => {
    let calls = 0;
    const r = make({
      files: { 'a.txt': 'one\n' },
      steps: [{ calls: [{ name: 'read_file', args: { path: 'a.txt' } }] }, { text: 'Done.' }],
      save: async () => {
        calls += 1;
        throw new Error('QuotaExceededError');
      },
    });
    await r.agent.send('go');
    expect(calls).toBeGreaterThan(3);
    expect(r.of('turn_end')[0]!.reason).toBe('done');
    expect(r.rows('assistant').at(-1)?.text).toBe('Done.');
    expect(r.notices().filter((n) => n.includes('could not be saved'))).toHaveLength(1);
  });

  test('the first message names the conversation: its first line, at most 60 characters', async () => {
    const r = make({ steps: [{ text: 'ok' }, { text: 'ok' }] });
    await r.agent.send('Fix the login form so that the error message shows under the field\nand keep the styles');
    expect(r.agent.data.title).toBe('Fix the login form so that the error message shows under th…');
    expect(r.agent.data.title.length).toBeLessThanOrEqual(60);
    await r.agent.send('thanks');
    expect(r.agent.data.title).toBe('Fix the login form so that the error message shows under th…');
  });
});

describe('a restored conversation', () => {
  test('carries on from what was saved', async () => {
    const a = make({
      mode: 'auto',
      files: { 'a.txt': 'one\ntwo\n' },
      steps: [{ calls: [{ name: 'read_file', args: { path: 'a.txt' } }] }, { calls: [{ name: 'todo_write', args: { todos: [{ text: 'change two', status: 'in_progress' }] } }] }, { text: 'I read it.' }],
    });
    await a.agent.pin('a.txt');
    await a.agent.send('read a.txt');
    const saved = structuredClone(a.saves.at(-1)!);

    const b = make({
      ws: a.ws,
      saved,
      steps: [{ calls: [{ name: 'edit_file', args: { path: 'a.txt', old_string: 'two', new_string: '2' } }] }, { text: 'Changed.' }],
    });
    expect(b.agent.data).toBe(saved);
    expect(b.agent.data.mode).toBe('auto');
    expect(b.agent.data.todos).toEqual([{ text: 'change two', status: 'in_progress' }]);
    await b.agent.send('now change two to 2');

    // The model gets the whole earlier conversation, and the edit goes through: the read of the first run still counts.
    const request = b.hub.requests[0]!.messages;
    expect(request.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'user']);
    expect(request[0]!.content).toContain('[>] change two');
    expect(request[0]!.content).toContain('<file path="a.txt">');
    expect(b.ws.text('a.txt')).toBe('one\n2\n');
    expect(b.rows('user').map((u) => u.id)).toEqual(['u1', 'u5']);
    expect(new Set(b.agent.data.transcript.map((t) => t.id)).size).toBe(b.agent.data.transcript.length);
    expect(b.agent.data.totals).toEqual({ input: 500, output: 100 });
    expect(b.agent.changes().map((c) => c.path)).toEqual(['a.txt']);
  });

  test('a conversation saved in the middle of a turn is made whole again', async () => {
    const a = make({ mode: 'auto', files: { 'a.txt': 'one\n', 'index.html': '<p>x</p>' }, steps: [{ text: 'Checking.', calls: [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' } }, { id: 'c2', name: 'check_page', args: {} }] }] });
    a.runtime.hang = true;
    const running = a.until((e) => e.type === 'transcript' && e.items.some((t) => t.kind === 'tool' && t.call.id === 'c2' && t.status === 'running'));
    const done = a.agent.send('go');
    await running;
    // The page is closed here: this is what the store last wrote.
    const saved = structuredClone(a.saves.at(-1)!);
    saved.transcript = structuredClone(a.agent.data.transcript);
    a.agent.stop();
    await done;
    expect(saved.messages.at(-1)?.role).toBe('tool');
    expect(saved.transcript.some((t) => t.kind === 'tool' && t.status === 'running')).toBe(true);

    const b = make({ ws: a.ws, saved, steps: [{ text: 'Hello again.' }] });
    expect(b.rows('tool').map((t) => t.status)).toEqual(['done', 'denied']);
    expect(b.agent.data.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant']);
    expect(b.agent.data.messages[3]).toEqual({ role: 'tool', callId: 'c2', name: 'check_page', content: 'Stopped by the user.', isError: true });
    await b.agent.send('are you there?');
    expect(b.rows('assistant').at(-1)?.text).toBe('Hello again.');
  });

  test('saved data without the extra field still loads', async () => {
    const a = make({ mode: 'auto', files: { 'a.txt': 'one\n' }, steps: [{ calls: [{ name: 'write_file', args: { path: 'b.txt', content: 'b\n' } }] }, { text: 'ok' }] });
    await a.agent.send('go');
    const saved = structuredClone(a.saves.at(-1)!) as unknown as Record<string, unknown>;
    delete saved.extra;
    const b = make({ ws: a.ws, saved: saved as never, steps: [{ text: 'still here' }] });
    expect(b.agent.changes()).toEqual([]);
    await b.agent.send('hello');
    expect(b.rows('assistant').at(-1)?.text).toBe('still here');
    // Rewinding a turn from before the reload takes back the conversation, and says the files could not follow.
    await b.agent.rewind(b.rows('user')[0]!.id);
    expect(b.agent.data.messages).toEqual([]);
    expect(b.ws.text('b.txt')).toBe('b\n');
    expect(b.notices()).toEqual(['The conversation was rewound, but the file changes made after that point could not be undone: no checkpoint was kept for them.']);
  });
});

describe('messages sent while a turn is running', () => {
  test('are queued and sent in order when the turn is done', async () => {
    const r = make({ steps: [{ text: 'First answer.' }, { text: 'Second answer.' }, { text: 'Third answer.' }] });
    const first = r.agent.send('one');
    expect(r.agent.busy()).toBe(true);
    await r.agent.send('two');
    await r.agent.send('three');
    await first;
    expect(r.rows('user').map((u) => u.text)).toEqual(['one', 'two', 'three']);
    expect(r.rows('assistant').map((a) => a.text)).toEqual(['First answer.', 'Second answer.', 'Third answer.']);
    expect(r.of('turn_end')).toHaveLength(3);
    expect(r.notices()[0]).toBe('Queued: "two" will be sent when the current task is finished.');
    expect(r.agent.busy()).toBe(false);
  });

  test('stop drops what was queued', async () => {
    const r = make({ steps: [{ text: 'Working on', hold: true }] });
    const streaming = r.until((e) => e.type === 'status' && e.status === 'streaming');
    const first = r.agent.send('one');
    await streaming;
    await r.agent.send('two');
    r.agent.stop();
    await first;
    expect(r.rows('user').map((u) => u.text)).toEqual(['one']);
    expect(r.hub.requests).toHaveLength(1);
  });

  test('an empty message does nothing', async () => {
    const r = make();
    await r.agent.send('   \n ');
    expect(r.agent.data.transcript).toEqual([]);
    expect(r.saves).toEqual([]);
  });
});

describe('what the listeners get', () => {
  test('streaming text arrives in the assistant row, which ends not streaming', async () => {
    const r = make({ steps: [{ reasoning: 'Let me think about it.', text: 'One two three four five six seven eight nine ten.', pace: 20 }] });
    const seen: { text: string; streaming: boolean }[] = [];
    r.agent.on((e) => {
      if (e.type !== 'transcript') return;
      const row = e.items.find((t) => t.kind === 'assistant');
      if (row && row.kind === 'assistant') seen.push({ text: row.text, streaming: row.streaming });
    });
    await r.agent.send('count');
    // 15 pieces arrived over about 300 ms. The row is sent at most every 50 ms, and once more at the end.
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.length).toBeLessThanOrEqual(10);
    expect(seen[0]!.streaming).toBe(true);
    expect(seen.filter((s) => s.streaming).length).toBeGreaterThanOrEqual(2);
    expect(seen.every((s, i) => i === 0 || s.text.startsWith(seen[i - 1]!.text))).toBe(true);
    expect(seen.at(-1)).toEqual({ text: 'One two three four five six seven eight nine ten.', streaming: false });
    expect(r.rows('assistant')[0]!.reasoning).toBe('Let me think about it.');
    // Each emit is a list of its own: the store can tell that something changed.
    const lists = r.of('transcript').map((e) => e.items);
    expect(new Set(lists).size).toBe(lists.length);
    expect(r.of('status').map((e) => e.status)).toEqual(['thinking', 'streaming', 'idle']);
  });

  test('a listener that throws does not break the turn, and can be removed', async () => {
    const r = make({ steps: [{ text: 'ok' }, { text: 'ok' }] });
    let calls = 0;
    const off = r.agent.on(() => {
      calls += 1;
      throw new Error('listener bug');
    });
    await r.agent.send('hello');
    expect(r.rows('assistant')).toHaveLength(1);
    const before = calls;
    off();
    await r.agent.send('again');
    expect(calls).toBe(before);
  });

  test('todo_write replaces the list and tells the listeners', async () => {
    const r = make({
      steps: [
        { calls: [{ name: 'todo_write', args: { todos: [{ text: 'Read', status: 'done' }, { text: 'Fix', status: 'in_progress' }, 'Test'] } }] },
        { calls: [{ name: 'todo_write', args: { todos: [{ content: 'Fix', status: 'completed' }] } }] },
        { text: 'ok' },
      ],
    });
    await r.agent.send('go');
    expect(r.of('todos').map((e) => e.todos.length)).toEqual([3, 1]);
    expect(r.agent.data.todos).toEqual([{ text: 'Fix', status: 'done' }]);
    expect(r.results()[0]!.content).toBe('Todo list saved: 1 done, 1 in progress, 1 pending.');
    // The list is in the system prompt of the next request, so the model does not lose it when old results go.
    expect(r.hub.requests[1]!.messages[0]!.content).toContain('# Todo list');
    expect(r.hub.requests[1]!.messages[0]!.content).toContain('[x] Read\n[>] Fix\n[ ] Test');
    expect(r.tool('todo_write')[0]!.result?.display).toEqual({ kind: 'todos', todos: [{ text: 'Read', status: 'done' }, { text: 'Fix', status: 'in_progress' }, { text: 'Test', status: 'pending' }] });
  });
});
