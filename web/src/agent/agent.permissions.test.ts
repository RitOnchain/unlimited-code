import { afterEach, describe, expect, test } from 'vitest';
import { tracking } from './testing/harness';

const { make, problems } = tracking();
afterEach(() => expect(problems()).toEqual([]));

const FILES = { 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'bee\n' };
const readA = { calls: [{ name: 'read_file', args: { path: 'a.txt' } }] };
const editA = (to: string) => ({ calls: [{ name: 'edit_file', args: { path: 'a.txt', old_string: 'two', new_string: to } }] });

describe('ask mode', () => {
  test('asks before a change, with a diff worked out without changing anything', async () => {
    const r = make({ files: FILES, steps: [readA, editA('2'), { text: 'Changed.' }] });
    let fileWhenAsked: string | undefined;
    const asked = r.answer((request) => {
      fileWhenAsked = r.ws.text('a.txt');
      expect(request.kind).toBe('write');
      return 'allow';
    });
    await r.agent.send('change two to 2');

    expect(asked).toHaveLength(1);
    expect(asked[0]!.title).toBe('Edit a.txt');
    expect(asked[0]!.call.name).toBe('edit_file');
    expect(asked[0]!.preview).toEqual({ kind: 'diff', path: 'a.txt', before: 'one\ntwo\nthree\n', after: 'one\n2\nthree\n' });
    expect(fileWhenAsked).toBe('one\ntwo\nthree\n');
    expect(r.ws.text('a.txt')).toBe('one\n2\nthree\n');
    // Reading never asks.
    expect(r.of('permission').map((e) => e.request?.call.name ?? null)).toEqual(['edit_file', null]);
    expect(r.of('status').map((e) => e.status)).toContain('asking');
  });

  test('"allow" covers one call only', async () => {
    const r = make({
      files: FILES,
      steps: [readA, editA('2'), { calls: [{ name: 'edit_file', args: { path: 'a.txt', old_string: 'three', new_string: '3' } }] }, { text: 'ok' }],
    });
    const asked = r.answer('allow');
    await r.agent.send('go');
    expect(asked.map((a) => a.title)).toEqual(['Edit a.txt', 'Edit a.txt']);
    expect(asked[1]!.preview).toMatchObject({ before: 'one\n2\nthree\n', after: 'one\n2\n3\n' });
    expect(r.ws.text('a.txt')).toBe('one\n2\n3\n');
  });

  test('"allow for this session" stops the questions for file changes, not for commands', async () => {
    const r = make({
      files: FILES,
      shell: () => [{ kind: 'out', data: 'ok\n' }, { kind: 'exit', code: 0 }],
      steps: [
        readA,
        editA('2'),
        { calls: [{ name: 'write_file', args: { path: 'new.txt', content: 'x\n' } }] },
        { calls: [{ name: 'delete_file', args: { path: 'b.txt' } }] },
        { calls: [{ name: 'bash', args: { command: 'npm test' } }] },
        { text: 'ok' },
      ],
    });
    const asked = r.answer('allow_session');
    await r.agent.send('go');
    expect(asked.map((a) => a.title)).toEqual(['Edit a.txt', 'Run npm test']);
    expect(r.ws.text('new.txt')).toBe('x\n');
    expect(r.ws.has('b.txt')).toBe(false);
  });

  test('"deny" tells the model the user said no, changes nothing and skips the rest of that reply', async () => {
    const r = make({
      files: FILES,
      steps: [
        readA,
        { calls: [{ id: 'c1', name: 'edit_file', args: { path: 'a.txt', old_string: 'two', new_string: '2' } }, { id: 'c2', name: 'write_file', args: { path: 'new.txt', content: 'x' } }] },
        { text: 'What would you like me to do instead?' },
      ],
    });
    const asked = r.answer('deny');
    await r.agent.send('go');

    expect(asked).toHaveLength(1);
    expect(r.ws.text('a.txt')).toBe('one\ntwo\nthree\n');
    expect(r.ws.has('new.txt')).toBe(false);
    const [, denied, skipped] = r.results();
    expect(denied!.content).toContain('The user said no to this.');
    expect(denied!.content).toContain('Ask the user what they would like instead');
    expect(denied!.isError).toBe(true);
    expect(skipped!.content).toContain('the user said no to an earlier step');
    expect(r.tool('edit_file')[0]!.status).toBe('denied');
    expect(r.tool('write_file')[0]!.status).toBe('denied');
    expect(r.agent.changes()).toEqual([]);
    expect(r.rows('assistant').at(-1)?.text).toBe('What would you like me to do instead?');
  });

  test('a change that cannot work is refused without bothering the user', async () => {
    const r = make({
      files: FILES,
      steps: [{ calls: [{ name: 'edit_file', args: { path: 'a.txt', old_string: 'two', new_string: '2' } }] }, { text: 'ok' }],
    });
    const asked = r.answer('allow');
    await r.agent.send('go');
    expect(asked).toHaveLength(0);
    expect(r.results()[0]!.content).toContain('You have not read a.txt in this conversation.');
    expect(r.ws.text('a.txt')).toBe('one\ntwo\nthree\n');
  });

  test('an answer for a question that is no longer open is ignored', async () => {
    const r = make({ files: FILES, steps: [readA, editA('2'), { text: 'ok' }] });
    const asked = r.until((e) => e.type === 'permission' && e.request !== null);
    const done = r.agent.send('go');
    const e = await asked;
    const id = e.type === 'permission' && e.request ? e.request.id : '';
    r.agent.resolvePermission('nope', 'allow');
    expect(r.ws.text('a.txt')).toBe('one\ntwo\nthree\n');
    r.agent.resolvePermission(id, 'allow');
    r.agent.resolvePermission(id, 'deny');
    await done;
    expect(r.ws.text('a.txt')).toBe('one\n2\nthree\n');
  });
});

describe('auto mode', () => {
  test('changes files without asking', async () => {
    const r = make({ mode: 'auto', files: FILES, steps: [readA, editA('2'), { text: 'ok' }] });
    const asked = r.answer('deny');
    await r.agent.send('go');
    expect(asked).toHaveLength(0);
    expect(r.ws.text('a.txt')).toBe('one\n2\nthree\n');
  });

  test('still asks before a command, and remembers the program for the session', async () => {
    const ran: string[] = [];
    const r = make({
      mode: 'auto',
      files: FILES,
      shell: (command) => {
        ran.push(command);
        return [{ kind: 'out', data: 'fine\n' }, { kind: 'exit', code: 0 }];
      },
      steps: [
        { calls: [{ name: 'bash', args: { command: 'npm test' } }] },
        { calls: [{ name: 'bash', args: { command: 'npm run build' } }] },
        { calls: [{ name: 'bash', args: { command: 'npm test && rm -rf build' } }] },
        { calls: [{ name: 'bash', args: { command: 'npm test > out.txt' } }] },
        { text: 'ok' },
      ],
    });
    const asked = r.answer((request) => (request.call.args.command === 'npm test' ? 'allow_session' : 'deny'));
    await r.agent.send('go');
    // "npm" was allowed. A second program in the line, or a redirect, is asked about again.
    expect(asked.map((a) => a.call.args.command)).toEqual(['npm test', 'npm test && rm -rf build', 'npm test > out.txt']);
    expect(asked[0]!.preview).toEqual({ kind: 'output', command: 'npm test', output: '', exitCode: null });
    expect(asked[0]!.kind).toBe('exec');
    expect(ran).toEqual(['npm test', 'npm run build']);
  });
});

describe('plan mode', () => {
  test('offers only tools that change nothing, and says so in the system prompt', async () => {
    const r = make({ mode: 'plan', files: FILES, shell: () => [{ kind: 'exit', code: 0 }], steps: [{ text: '1. Edit a.txt' }] });
    await r.agent.send('plan it');
    const req = r.hub.requests[0]!;
    expect(req.tools.map((t) => t.name)).toEqual(['read_file', 'list_dir', 'glob', 'grep', 'todo_write', 'check_page', 'run_script']);
    const sys = req.messages[0]!.content;
    expect(sys).toContain('# Plan mode');
    expect(sys).toContain('Do not change anything');
    expect(sys).toContain('numbered plan');
  });

  test('refuses a change the model tries anyway', async () => {
    const r = make({
      mode: 'plan',
      files: FILES,
      steps: [readA, editA('2'), { calls: [{ name: 'write_file', args: { path: 'x.txt', content: 'x' } }] }, { text: '1. Change two to 2 in a.txt' }],
    });
    const asked = r.answer('allow');
    await r.agent.send('plan it');
    expect(asked).toHaveLength(0);
    expect(r.ws.text('a.txt')).toBe('one\ntwo\nthree\n');
    expect(r.ws.has('x.txt')).toBe(false);
    expect(r.results()[1]!.content).toContain('Plan mode is on, so edit_file was not run');
    expect(r.results()[2]!.content).toContain('Describe this change as a step in your numbered plan');
  });

  test('leaving plan mode brings the other tools back on the next request', async () => {
    const r = make({ mode: 'plan', files: FILES, steps: [{ text: 'plan' }, { text: 'done' }] });
    await r.agent.send('plan it');
    r.agent.setMode('auto');
    await r.agent.send('do it');
    expect(r.hub.requests[1]!.tools.map((t) => t.name)).toContain('edit_file');
    expect(r.hub.requests[1]!.messages[0]!.content).not.toContain('# Plan mode');
  });
});

describe('what a project cannot do', () => {
  test('a project without a shell is not offered bash, and a call to it is explained', async () => {
    const r = make({ mode: 'auto', files: FILES, steps: [{ calls: [{ name: 'bash', args: { command: 'ls' } }] }, { text: 'ok' }] });
    await r.agent.send('go');
    expect(r.hub.requests[0]!.tools.map((t) => t.name)).not.toContain('bash');
    expect(r.hub.requests[0]!.messages[0]!.content).toContain('There is no shell');
    expect(r.results()[0]!.content).toContain('There is no shell in this project');
    expect(r.results()[0]!.content).toContain('check_page');
  });
});

describe('the time on a tool row', () => {
  test('is the time the tool ran, not the time spent waiting for the user', async () => {
    let clock = 1_000_000;
    const r = make({
      now: () => clock,
      files: { ...FILES, 'index.html': '<p>x</p>' },
      steps: [
        { calls: [{ name: 'write_file', args: { path: 'new.txt', content: 'x\n' } }] },
        { calls: [{ name: 'check_page', args: {} }] },
        { calls: [{ name: 'delete_file', args: { path: 'b.txt' } }] },
        { text: 'ok' },
      ],
    });
    // The user takes two and a half seconds to answer: yes to the write, no to the delete.
    r.agent.on((e) => {
      if (e.type !== 'permission' || e.request === null) return;
      const request = e.request;
      clock += 2500;
      queueMicrotask(() => r.agent.resolvePermission(request.id, request.call.name === 'delete_file' ? 'deny' : 'allow'));
    });
    r.runtime.answers.set('index.html', () => {
      clock += 40;
      return { ok: true, logs: [], ms: 40 };
    });
    await r.agent.send('go');

    expect(r.tool('write_file')[0]).toMatchObject({ status: 'done', ms: 0 });
    expect(r.tool('check_page')[0]).toMatchObject({ status: 'done', ms: 40 });
    // A call that never ran has no time at all.
    expect(r.tool('delete_file')[0]!.status).toBe('denied');
    expect(r.tool('delete_file')[0]!.ms).toBeUndefined();
    expect(clock).toBe(1_000_000 + 2500 + 40 + 2500);
  });

  test('a call refused before it ran has no time', async () => {
    const r = make({ files: FILES, steps: [{ calls: [{ name: 'read_file', args: {} }, { name: 'nope', args: {} }] }, { text: 'ok' }] });
    await r.agent.send('go');
    expect(r.rows('tool').map((t) => `${t.status} ${t.ms}`)).toEqual(['error undefined', 'error undefined']);
  });
});
