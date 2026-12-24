import { afterEach, describe, expect, test } from 'vitest';
import { rig, tracking } from './testing/harness';

const { make, problems } = tracking();
afterEach(() => expect(problems()).toEqual([]));

const FILES = { 'a.txt': 'one\ntwo\n', 'b.txt': 'bee\n', 'keep.txt': 'keep\n' };
const read = (path: string) => ({ calls: [{ name: 'read_file', args: { path } }] });
const edit = (path: string, from: string, to: string) => ({ calls: [{ name: 'edit_file', args: { path, old_string: from, new_string: to } }] });
const write = (path: string, content: string) => ({ calls: [{ name: 'write_file', args: { path, content } }] });

describe('the list of changes', () => {
  test('holds each changed file with its first content and line counts', async () => {
    const r = make({
      mode: 'auto',
      files: FILES,
      steps: [read('a.txt'), edit('a.txt', 'two', '2\n3'), write('new.txt', 'x\ny\n'), { calls: [{ name: 'delete_file', args: { path: 'b.txt' } }] }, { text: 'ok' }],
    });
    await r.agent.send('go');
    expect(r.agent.changes()).toEqual([
      { path: 'a.txt', status: 'modified', added: 2, removed: 1, before: 'one\ntwo\n' },
      { path: 'b.txt', status: 'deleted', added: 0, removed: 1, before: 'bee\n' },
      { path: 'new.txt', status: 'added', added: 2, removed: 0, before: null },
    ]);
  });

  test('a second change to a file keeps the content from before the first', async () => {
    const r = make({ mode: 'auto', files: FILES, steps: [read('a.txt'), edit('a.txt', 'one', '1'), edit('a.txt', 'two', '2'), { text: 'ok' }] });
    await r.agent.send('go');
    expect(r.agent.changes()).toEqual([{ path: 'a.txt', status: 'modified', added: 2, removed: 2, before: 'one\ntwo\n' }]);
  });

  test('a file changed back to what it was is not listed', async () => {
    const r = make({ mode: 'auto', files: FILES, steps: [read('a.txt'), edit('a.txt', 'two', '2'), edit('a.txt', '2', 'two'), { text: 'ok' }] });
    await r.agent.send('go');
    expect(r.agent.changes()).toEqual([]);
  });

  test('moving a file lists the old path as deleted and the new one as added', async () => {
    const r = make({ mode: 'auto', files: FILES, steps: [{ calls: [{ name: 'move_file', args: { from: 'a.txt', to: 'lib/a.txt' } }] }, { text: 'ok' }] });
    await r.agent.send('go');
    expect(r.agent.changes().map((c) => `${c.path} ${c.status}`)).toEqual(['a.txt deleted', 'lib/a.txt added']);
    expect(r.of('files_changed')[0]!.paths).toEqual(['a.txt', 'lib/a.txt']);
  });
});

describe('revert', () => {
  test('puts one file back and leaves the others', async () => {
    const r = make({ mode: 'auto', files: FILES, steps: [read('a.txt'), edit('a.txt', 'two', '2'), write('new.txt', 'x\n'), { text: 'ok' }, { text: 'ok again' }] });
    await r.agent.send('go');
    await r.agent.revert('a.txt');
    expect(r.ws.text('a.txt')).toBe('one\ntwo\n');
    expect(r.ws.text('new.txt')).toBe('x\n');
    expect(r.agent.changes().map((c) => c.path)).toEqual(['new.txt']);
    expect(r.of('files_changed').at(-1)?.paths).toEqual(['a.txt']);

    await r.agent.revert('new.txt');
    expect(r.ws.has('new.txt')).toBe(false);
    expect(r.agent.changes()).toEqual([]);
    await r.agent.revert('never-changed.txt');

    // The model is told, and its old copy of the file is no longer sent as if it were current.
    await r.agent.send('carry on');
    const sent = r.hub.requests.at(-1)!.messages;
    expect(sent.at(-1)?.content).toContain('[Note from the app: The user put a.txt back to how it was before your changes.');
    expect(sent.at(-1)?.content).toContain('carry on');
    expect(sent.find((m) => m.role === 'tool' && m.name === 'read_file')?.content).toBe('[older copy of a.txt removed: it was read again or changed later]');
  });

  test('after a revert the model has to read the file again before it writes it', async () => {
    const r = make({ mode: 'auto', files: FILES, steps: [read('a.txt'), edit('a.txt', 'two', '2'), { text: 'ok' }, write('a.txt', 'all new\n'), { text: 'ok' }] });
    await r.agent.send('go');
    await r.agent.revert('a.txt');
    await r.agent.send('rewrite it');
    expect(r.results().at(-1)?.content).toContain('a.txt already exists and you have not read it in this conversation');
    expect(r.ws.text('a.txt')).toBe('one\ntwo\n');
  });
});

describe('rewind', () => {
  test('takes back a turn: its messages, its rows and its file changes', async () => {
    const r = make({
      mode: 'auto',
      files: FILES,
      steps: [
        read('a.txt'),
        edit('a.txt', 'two', '2'),
        { text: 'First turn done.' },
        edit('a.txt', 'one', '1'),
        write('new.txt', 'x\n'),
        { calls: [{ name: 'delete_file', args: { path: 'b.txt' } }] },
        { calls: [{ name: 'todo_write', args: { todos: [{ text: 'second', status: 'pending' }] } }] },
        { text: 'Second turn done.' },
      ],
    });
    await r.agent.send('first');
    const afterFirst = structuredClone(r.agent.data.messages);
    await r.agent.send('second');
    expect(r.ws.text('a.txt')).toBe('1\n2\n');
    const second = r.rows('user')[1]!;

    await r.agent.rewind(second.id);

    expect(r.ws.text('a.txt')).toBe('one\n2\n');
    expect(r.ws.has('new.txt')).toBe(false);
    expect(r.ws.text('b.txt')).toBe('bee\n');
    expect(r.agent.data.messages).toEqual(afterFirst);
    expect(r.rows('user').map((u) => u.text)).toEqual(['first']);
    expect(r.rows('assistant').map((a) => a.text)).toEqual(['First turn done.']);
    expect(r.agent.data.todos).toEqual([]);
    expect(r.agent.changes().map((c) => `${c.path} ${c.status}`)).toEqual(['a.txt modified']);
    expect(r.of('files_changed').at(-1)?.paths.sort()).toEqual(['a.txt', 'b.txt', 'new.txt']);
    expect(r.of('todos').at(-1)?.todos).toEqual([]);
  });

  test('rewinding the first of two turns puts every file back to the start', async () => {
    const r = make({
      mode: 'auto',
      files: FILES,
      steps: [read('a.txt'), edit('a.txt', 'two', '2'), { text: 'one' }, edit('a.txt', 'one', '1'), write('new.txt', 'x\n'), { text: 'two' }, { text: 'fresh' }],
    });
    await r.agent.send('first');
    await r.agent.send('second');
    await r.agent.rewind(r.rows('user')[0]!.id);

    expect(r.ws.text('a.txt')).toBe('one\ntwo\n');
    expect(r.ws.has('new.txt')).toBe(false);
    expect(r.agent.data.messages).toEqual([]);
    expect(r.agent.data.transcript).toEqual([]);
    expect(r.agent.changes()).toEqual([]);

    // The model has to read again: what it knew of the file belonged to the turns that are gone.
    await r.agent.send('again');
    expect(r.hub.requests.at(-1)!.messages.map((m) => m.role)).toEqual(['system', 'user']);
  });

  test('stops a running turn first', async () => {
    const r = make({ mode: 'auto', files: FILES, steps: [read('a.txt'), edit('a.txt', 'two', '2'), { text: 'thinking about', hold: true }] });
    const streaming = r.until((e) => e.type === 'status' && e.status === 'streaming');
    const done = r.agent.send('go');
    await streaming;
    await r.agent.rewind(r.rows('user')[0]!.id);
    await done;
    expect(r.agent.busy()).toBe(false);
    expect(r.ws.text('a.txt')).toBe('one\ntwo\n');
    expect(r.agent.data.messages).toEqual([]);
  });

  test('an id that is not a user row changes nothing', async () => {
    const r = make({ files: FILES, steps: [{ text: 'hi' }] });
    await r.agent.send('hello');
    await r.agent.rewind('nope');
    await r.agent.rewind(r.rows('assistant')[0]!.id);
    expect(r.agent.data.transcript).toHaveLength(2);
  });

  test('works after a reload, from what was saved', async () => {
    const a = make({ mode: 'auto', files: FILES, steps: [read('a.txt'), edit('a.txt', 'two', '2'), { text: 'one' }, write('new.txt', 'x\n'), { text: 'two' }] });
    await a.agent.send('first');
    await a.agent.send('second');
    const saved = structuredClone(a.saves.at(-1)!);

    const b = rig({ ws: a.ws, saved });
    expect(b.agent.changes().map((c) => c.path)).toEqual(['a.txt', 'new.txt']);
    await b.agent.rewind(b.rows('user')[1]!.id);
    expect(b.ws.has('new.txt')).toBe(false);
    expect(b.ws.text('a.txt')).toBe('one\n2\n');
    await b.agent.revert('a.txt');
    expect(b.ws.text('a.txt')).toBe('one\ntwo\n');
  });
});

describe('files that cannot be kept', () => {
  test('a file over 1 MB is still changed, and a notice says it cannot be undone', async () => {
    const big = `${'x'.repeat(1024 * 1024 + 10)}\nend\n`;
    const r = make({ mode: 'auto', files: { 'big.txt': big, 'a.txt': 'a\n' }, steps: [{ calls: [{ name: 'delete_file', args: { path: 'big.txt' } }] }, { text: 'ok' }] });
    await r.agent.send('go');
    expect(r.ws.has('big.txt')).toBe(false);
    expect(r.notices()).toEqual(['big.txt is too large to checkpoint, or is not a text file. The change to it cannot be undone from here.']);
    expect(r.agent.changes()).toEqual([]);
  });

  test('a moved image is not deleted by a rewind', async () => {
    const r = make({
      mode: 'auto',
      files: { 'logo.png': new Uint8Array([137, 80, 78, 71, 0, 1, 2]), 'a.txt': 'a\n' },
      steps: [{ calls: [{ name: 'move_file', args: { from: 'logo.png', to: 'assets/logo.png' } }] }, { text: 'ok' }],
    });
    await r.agent.send('go');
    expect(r.ws.has('assets/logo.png')).toBe(true);
    await r.agent.rewind(r.rows('user')[0]!.id);
    expect(r.ws.has('assets/logo.png')).toBe(true);
    expect(r.notices()).toEqual([]);
  });
});

describe('rewind past a summary', () => {
  test('builds the messages again from the transcript and still puts the files back', async () => {
    const talk = 'word '.repeat(700);
    const r = make({
      mode: 'auto',
      context: { cap: 6000, autoCompact: true, compactAt: 0.8 },
      files: FILES,
      steps: [
        read('a.txt'),
        edit('a.txt', 'two', '2'),
        { text: `First done. ${talk}` },
        write('new.txt', 'x\n'),
        { text: `Second done. ${talk}` },
        { text: 'A summary of turns one and two.' },
        { text: 'Third done.' },
        { text: 'After the rewind.' },
      ],
    });
    await r.agent.send(`first ${talk}`);
    await r.agent.send(`second ${talk}`);
    await r.agent.send('third');
    expect(r.agent.data.compactions).toBe(1);
    // The messages of turn two are inside the summary now.
    expect(r.agent.data.messages[0]!.content).toContain('[Summary of the earlier conversation]');
    expect(r.agent.data.messages.some((m) => m.content.startsWith('second word'))).toBe(false);

    await r.agent.rewind(r.rows('user')[1]!.id);

    // Files: back to how they were before turn two.
    expect(r.ws.has('new.txt')).toBe(false);
    expect(r.ws.text('a.txt')).toBe('one\n2\n');
    // Conversation: turn one, word for word, with its tool calls and results.
    expect(r.rows('user').map((u) => u.text.slice(0, 5))).toEqual(['first']);
    expect(r.rows('summary')).toHaveLength(0);
    expect(r.agent.data.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
    expect(r.agent.data.messages[0]!.content).toBe(`first ${talk}`);
    expect(r.agent.data.messages[2]!.content).toContain('    2\ttwo');
    expect(r.agent.data.messages.at(-1)!.content).toBe(`First done. ${talk}`);

    // It carries on from there, and the first turn can still be rewound to the very start.
    await r.agent.send('carry on');
    expect(r.rows('assistant').at(-1)?.text).toBe('After the rewind.');
    await r.agent.rewind(r.rows('user')[0]!.id);
    expect(r.ws.text('a.txt')).toBe('one\ntwo\n');
    expect(r.agent.data.messages).toEqual([]);
  });
});
