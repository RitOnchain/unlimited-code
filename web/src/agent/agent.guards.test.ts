import { afterEach, describe, expect, test } from 'vitest';
import { historyProblems, tracking } from './testing/harness';

const { make, problems } = tracking();
afterEach(() => expect(problems()).toEqual([]));

const FILES = { 'a.txt': 'one\ntwo\n', 'b.txt': 'bee\n' };
const read = (path: string) => ({ calls: [{ name: 'read_file', args: { path } }] });

describe('stop', () => {
  test('during streaming: what was read stays, the turn ends quietly, the history stays valid', async () => {
    const r = make({ steps: [{ text: 'I am in the middle of ', hold: true }, { text: 'A fresh answer.' }] });
    const streaming = r.until((e) => e.type === 'status' && e.status === 'streaming');
    const done = r.agent.send('tell me a long story');
    await streaming;
    await new Promise((resolve) => setTimeout(resolve, 10));
    r.agent.stop();
    await done;

    expect(r.of('turn_end').map((e) => e.reason)).toEqual(['stopped']);
    expect(r.notices()).toEqual([]);
    const said = r.rows('assistant');
    expect(said).toHaveLength(1);
    expect(said[0]!.text).toBe('I am in the middle of ');
    expect(said[0]!.streaming).toBe(false);
    expect(r.agent.data.messages).toEqual([
      { role: 'user', content: 'tell me a long story' },
      { role: 'assistant', content: 'I am in the middle of ' },
    ]);
    expect(r.hub.failures).toEqual([]);
    expect(r.agent.busy()).toBe(false);

    await r.agent.send('start over');
    expect(r.rows('assistant').at(-1)?.text).toBe('A fresh answer.');
  });

  test('before any text arrived: a line stands in for the answer', async () => {
    const r = make({ steps: [{ hold: true }] });
    const thinking = r.until((e) => e.type === 'status' && e.status === 'thinking');
    const done = r.agent.send('hello');
    await thinking;
    await new Promise((resolve) => setTimeout(resolve, 10));
    r.agent.stop();
    await done;
    expect(r.rows('assistant')).toHaveLength(0);
    expect(r.agent.data.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(r.agent.data.messages[1]!.content).toContain('stopped this turn');
  });

  test('during a tool: the tool row is marked stopped and every call still has a result', async () => {
    const r = make({
      mode: 'auto',
      files: { 'index.html': '<h1>x</h1>', ...FILES },
      steps: [
        {
          calls: [
            { id: 'c1', name: 'read_file', args: { path: 'a.txt' } },
            { id: 'c2', name: 'check_page', args: { path: 'index.html' } },
            { id: 'c3', name: 'read_file', args: { path: 'b.txt' } },
          ],
        },
      ],
    });
    r.runtime.hang = true;
    const running = r.until((e) => e.type === 'transcript' && e.items.some((t) => t.kind === 'tool' && t.call.name === 'check_page' && t.status === 'running'));
    const done = r.agent.send('go');
    await running;
    r.agent.stop();
    await done;

    expect(r.of('turn_end').map((e) => e.reason)).toEqual(['stopped']);
    expect(r.rows('tool').map((t) => `${t.call.id} ${t.status}`)).toEqual(['c1 done', 'c2 denied', 'c3 denied']);
    expect(r.rows('tool')[1]!.result?.content).toBe('Stopped by the user.');
    expect(r.results().map((m) => m.callId)).toEqual(['c1', 'c2', 'c3']);
    expect(r.results()[2]!.content).toBe('Stopped by the user.');
    expect(r.agent.data.messages.at(-1)).toEqual({ role: 'assistant', content: '(The user stopped this turn before it was finished.)' });
    expect(historyProblems(r.agent.data.messages)).toEqual([]);
  });

  test('while a permission question is open: the question closes and nothing changes', async () => {
    const r = make({ files: FILES, steps: [read('a.txt'), { calls: [{ name: 'edit_file', args: { path: 'a.txt', old_string: 'two', new_string: '2' } }] }] });
    const asked = r.until((e) => e.type === 'permission' && e.request !== null);
    const done = r.agent.send('go');
    await asked;
    r.agent.stop();
    await done;
    expect(r.of('permission').at(-1)?.request).toBeNull();
    expect(r.ws.text('a.txt')).toBe('one\ntwo\n');
    expect(r.tool('edit_file')[0]!.status).toBe('denied');
    expect(r.of('turn_end')[0]!.reason).toBe('stopped');
  });

  test('while a summary is being written: nothing is replaced, and the conversation stays whole', async () => {
    const talk = 'word '.repeat(700);
    const r = make({
      context: { cap: 6000, autoCompact: true, compactAt: 0.8 },
      steps: [{ text: `A. ${talk}` }, { text: `B. ${talk}` }, { text: 'Half a summ', hold: true }],
    });
    await r.agent.send(`one ${talk}`);
    await r.agent.send(`two ${talk}`);
    const before = structuredClone(r.agent.data.messages);
    const asked = new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (r.hub.requests.length < 3) return;
        clearInterval(timer);
        resolve();
      }, 2);
    });
    const done = r.agent.send('three');
    await asked;
    r.agent.stop();
    await done;

    expect(r.of('turn_end').at(-1)?.reason).toBe('stopped');
    expect(r.agent.data.compactions).toBe(0);
    expect(r.rows('summary')).toHaveLength(0);
    // The half summary is not shown as an answer, and the earlier messages are all still there.
    expect(r.rows('assistant').map((a) => a.text.slice(0, 2))).toEqual(['A.', 'B.']);
    expect(r.agent.data.messages.slice(0, before.length)).toEqual(before);
    expect(r.agent.data.messages.slice(before.length).map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  test('is safe at any time', () => {
    const r = make();
    r.agent.stop();
    r.agent.stop();
    expect(r.agent.busy()).toBe(false);
  });
});

describe('loop guards', () => {
  test('the same call three times in a row gets a note; after that it is not run again', async () => {
    const same = read('a.txt');
    const r = make({ files: FILES, steps: [same, same, same, same, { text: 'I already have the file.' }] });
    await r.agent.send('go');
    const [first, second, third, fourth] = r.results().map((m) => m.content);
    expect(first).not.toContain('Note from the app');
    expect(second).not.toContain('Note from the app');
    expect(third).toContain('you have made this exact call 3 times in a row');
    expect(third).toContain('change your approach');
    expect(fourth).toContain('Not run: this is the same call for the 4th time in a row');
    expect(r.tool('read_file').map((t) => t.status)).toEqual(['done', 'done', 'done', 'error']);
    expect(r.of('turn_end')[0]!.reason).toBe('done');
  });

  test('argument order and aliases do not hide a repeat', async () => {
    const r = make({
      files: FILES,
      steps: [
        { calls: [{ name: 'read_file', args: { path: 'a.txt', limit: 10 } }] },
        { calls: [{ name: 'read_file', args: { limit: '10', file_path: './a.txt' } }] },
        { calls: [{ name: 'Read', args: { filename: 'a.txt', lines: 10 } }] },
        { text: 'ok' },
      ],
    });
    await r.agent.send('go');
    expect(r.results()[2]!.content).toContain('3 times in a row');
  });

  test('a different call in between starts the count again', async () => {
    const r = make({ files: FILES, steps: [read('a.txt'), read('a.txt'), read('b.txt'), read('a.txt'), read('a.txt'), { text: 'ok' }] });
    await r.agent.send('go');
    expect(r.results().some((m) => m.content.includes('Note from the app'))).toBe(false);
  });

  test('a model that never stops repeating ends the turn', async () => {
    const same = read('a.txt');
    const r = make({ files: FILES, steps: [same, same, same, same, same, same] });
    await r.agent.send('go');
    expect(r.of('turn_end')[0]!.reason).toBe('error');
    expect(r.notices()).toEqual(['The model kept repeating the same step, so I stopped. Try saying it another way, or pick another model.']);
    expect(r.hub.requests).toHaveLength(6);
  });

  test('the same failing call, tried again after other steps, gets a note the third time', async () => {
    const bad = { calls: [{ name: 'edit_file', args: { path: 'a.txt', old_string: 'nope', new_string: 'x' } }] };
    const r = make({ mode: 'auto', files: FILES, steps: [read('a.txt'), bad, read('b.txt'), bad, read('b.txt'), bad, { text: 'I give up.' }] });
    await r.agent.send('go');
    const edits = r.results().filter((m) => m.name === 'edit_file').map((m) => m.content);
    expect(edits[1]).not.toContain('Note from the app');
    expect(edits[2]).toContain('this exact call has now failed 3 times');
  });
});

describe('the step limit', () => {
  test('stops after maxSteps model calls, and "continue" carries on', async () => {
    const r = make({
      maxSteps: 3,
      files: { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n', 'd.txt': 'd\n' },
      steps: [read('a.txt'), read('b.txt'), read('c.txt'), read('d.txt'), { text: 'All four read.' }],
    });
    await r.agent.send('read everything');
    expect(r.of('turn_end').map((e) => e.reason)).toEqual(['max_steps']);
    expect(r.hub.requests).toHaveLength(3);
    expect(r.notices()).toEqual(['I paused after 3 steps so you can check the work so far. Type "continue" and I will carry on.']);
    expect(r.agent.data.messages.at(-1)?.content).toContain('Paused here after many steps');

    await r.agent.send('continue');
    expect(r.of('turn_end').map((e) => e.reason)).toEqual(['max_steps', 'done']);
    expect(r.hub.requests).toHaveLength(5);
    expect(r.rows('assistant').at(-1)?.text).toBe('All four read.');
    // The model is told it paused, then asked to go on: nothing of the first part is lost.
    const fourth = r.hub.requests[3]!.messages;
    expect(fourth.at(-1)).toEqual({ role: 'user', content: 'continue' });
    expect(fourth.filter((m) => m.role === 'tool')).toHaveLength(3);
  });

  test('the default is 40 steps', async () => {
    const steps = Array.from({ length: 41 }, (_, i) => ({ calls: [{ name: 'glob', args: { pattern: `*.x${i}` } }] }));
    const r = make({ files: FILES, steps });
    await r.agent.send('go');
    expect(r.hub.requests).toHaveLength(40);
    expect(r.of('turn_end')[0]!.reason).toBe('max_steps');
    expect(r.hub.left).toBe(1);
  });
});

describe('calls that cannot be read', () => {
  test('arguments that are not JSON are shown back to the model so it can try again', async () => {
    const r = make({
      files: FILES,
      steps: [
        { text: 'Reading.', bad: [{ id: 'c1', name: 'read_file', raw: '{"path": a.txt' }] },
        read('a.txt'),
        { text: 'Got it.' },
      ],
    });
    await r.agent.send('go');
    const [assistant, result] = r.agent.data.messages.slice(1, 3);
    expect(assistant).toEqual({ role: 'assistant', content: 'Reading.', toolCalls: [{ id: 'c1', name: 'read_file', args: {} }] });
    expect(result).toMatchObject({ role: 'tool', callId: 'c1', name: 'read_file', isError: true });
    expect(result!.content).toContain('The call to read_file was not run. The arguments are not valid JSON.');
    expect(result!.content).toContain('What was received: {"path": a.txt');
    expect(result!.content).toContain('Example: {"path": "src/app.js"}');
    expect(r.tool('read_file').map((t) => t.status)).toEqual(['error', 'done']);
    expect(r.rows('assistant').at(-1)?.text).toBe('Got it.');
  });

  test('an unknown tool is answered with the names that exist', async () => {
    const r = make({ files: FILES, steps: [{ calls: [{ name: 'open_browser', args: { url: 'x' } }] }, { text: 'ok' }] });
    await r.agent.send('go');
    expect(r.results()[0]!.content).toBe(
      'There is no tool called "open_browser". The tools are: read_file, write_file, edit_file, list_dir, glob, grep, delete_file, move_file, todo_write, check_page, run_script. Call one of them by its exact name.',
    );
    expect(r.rows('tool')[0]!.status).toBe('error');
    expect(r.rows('tool')[0]!.title).toBe('Unknown tool open_browser');
  });

  test('names from other products find the right tool, and the history shows the real name', async () => {
    const r = make({
      mode: 'auto',
      files: FILES,
      steps: [
        { calls: [{ name: 'functions.readFile', args: { file_path: '/a.txt' } }] },
        { calls: [{ name: 'str_replace_editor', args: { file: 'a.txt', old_str: 'two', new_str: '2' } }] },
        { calls: [{ name: 'ls', args: {} }] },
        { text: 'ok' },
      ],
    });
    await r.agent.send('go');
    expect(r.rows('tool').map((t) => `${t.call.name} ${t.status}`)).toEqual(['read_file done', 'edit_file done', 'list_dir done']);
    expect(r.ws.text('a.txt')).toBe('one\n2\n');
    const calls = r.agent.data.messages.flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []) : []));
    expect(calls[0]).toEqual({ id: 'call_0', name: 'read_file', args: { path: 'a.txt' } });
    expect(calls[1]).toMatchObject({ name: 'edit_file', args: { path: 'a.txt', old_string: 'two', new_string: '2' } });
  });

  test('wrong arguments say which one is missing and show a correct call', async () => {
    const r = make({ files: FILES, steps: [{ calls: [{ name: 'read_file', args: { offset: 3 } }] }, { calls: [{ name: 'read_file', args: { path: '../secret.txt' } }] }, { text: 'ok' }] });
    await r.agent.send('go');
    expect(r.results()[0]!.content).toBe('read_file needs "path". Example: {"path": "src/app.js"}');
    expect(r.results()[1]!.content).toBe('"../secret.txt" is not a path in this project: the path leaves the project. Paths are relative to the project folder, like src/app.js.');
  });

  test('call ids that repeat from one reply to the next are made unique', async () => {
    const r = make({
      files: FILES,
      steps: [
        { calls: [{ id: 'call_t0', name: 'read_file', args: { path: 'a.txt' } }] },
        { calls: [{ id: 'call_t0', name: 'read_file', args: { path: 'b.txt' } }, { id: '', name: 'list_dir', args: {} }] },
        { text: 'ok' },
      ],
    });
    await r.agent.send('go');
    expect(r.results().map((m) => m.callId)).toEqual(['call_t0', 'call_t0_2', 'call']);
  });

  test('a tool that throws is reported as a failed call, not as a broken turn', async () => {
    const r = make({ mode: 'auto', files: FILES, steps: [{ calls: [{ name: 'write_file', args: { path: 'out.txt', content: 'x' } }] }, { text: 'It failed.' }] });
    r.ws.broken.add('out.txt');
    await r.agent.send('go');
    expect(r.results()[0]!.content).toContain('The file system reported a problem with out.txt: disk full');
    expect(r.of('turn_end')[0]!.reason).toBe('done');
  });
});
