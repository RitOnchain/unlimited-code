import { describe, expect, test } from 'vitest';
import type { ChatMessage, TranscriptItem } from '../contracts';
import { emptyExtra, fingerprint, newSession, readExtra, rebuildMessages, repairMessages, repairSession, sessionTitle } from './session';
import { historyProblems } from './testing/harness';

const call = (id: string, name = 'read_file') => ({ id, name, args: {} });
const result = (callId: string, name = 'read_file', content = 'ok'): ChatMessage => ({ role: 'tool', callId, name, content });

describe('repairMessages', () => {
  test('leaves a whole history alone', () => {
    const whole: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '', toolCalls: [call('a'), call('b')] },
      result('a'),
      result('b'),
      { role: 'assistant', content: 'done' },
    ];
    expect(repairMessages(whole)).toEqual(whole);
  });

  test('gives a call without a result one, in the order of the calls', () => {
    const fixed = repairMessages([{ role: 'user', content: 'hi' }, { role: 'assistant', content: '', toolCalls: [call('a'), call('b'), call('c')] }, result('c'), result('a')]);
    expect(fixed.map((m) => (m.role === 'tool' ? `${m.callId}:${m.content}` : m.role))).toEqual(['user', 'assistant', 'a:ok', 'b:Stopped by the user.', 'c:ok', 'assistant']);
    expect(historyProblems(fixed)).toEqual([]);
  });

  test('drops results that answer nothing, and system messages', () => {
    const fixed = repairMessages([{ role: 'system', content: 'old' }, { role: 'user', content: 'hi' }, result('zzz'), { role: 'assistant', content: 'done' }, result('yyy')]);
    expect(fixed).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'done' },
    ]);
  });

  test('never ends in the middle of a turn', () => {
    expect(repairMessages([{ role: 'user', content: 'hi' }]).at(-1)).toEqual({ role: 'assistant', content: '(This turn was interrupted before it was finished.)' });
    expect(repairMessages([])).toEqual([]);
  });
});

describe('repairSession', () => {
  test('closes rows that were still open when the page went away', () => {
    const data = newSession('ws', 1);
    data.transcript = [
      { kind: 'assistant', id: 'a1', text: 'half', reasoning: '', streaming: true, time: 1 },
      { kind: 'tool', id: 't2', call: call('a'), toolKind: 'read', title: 'Read x', status: 'running' },
      { kind: 'tool', id: 't3', call: call('b'), toolKind: 'read', title: 'Read y', status: 'done', result: { content: 'ok' } },
    ];
    repairSession(data);
    expect(data.transcript.map((t) => (t.kind === 'tool' ? t.status : t.kind === 'assistant' ? t.streaming : null))).toEqual([false, 'denied', 'done']);
    expect(data.transcript[1]).toMatchObject({ result: { content: 'Stopped by the user.', isError: true } });
  });
});

describe('rebuildMessages', () => {
  const rows: TranscriptItem[] = [
    { kind: 'user', id: 'u1', text: 'first', time: 1 },
    { kind: 'assistant', id: 'a2', text: 'Looking.', reasoning: 'hm', streaming: false, time: 2 },
    { kind: 'tool', id: 't3', call: call('c1'), toolKind: 'read', title: 'Read', status: 'done', result: { content: 'file text' } },
    { kind: 'tool', id: 't4', call: call('c2', 'edit_file'), toolKind: 'write', title: 'Edit', status: 'error', result: { content: 'not found', isError: true } },
    { kind: 'notice', id: 'n5', level: 'warn', text: 'Kilo is busy.' },
    { kind: 'tool', id: 't6', call: call('c3', 'glob'), toolKind: 'read', title: 'Find', status: 'denied' },
    { kind: 'assistant', id: 'a7', text: 'Done.', reasoning: '', streaming: false, time: 3 },
    { kind: 'summary', id: 's8', text: 'a summary' },
    { kind: 'user', id: 'u9', text: '/init', time: 4 },
    { kind: 'assistant', id: 'a10', text: '', reasoning: 'only thinking', streaming: false, time: 5 },
    { kind: 'tool', id: 't11', call: call('c4', 'list_dir'), toolKind: 'read', title: 'List', status: 'done', result: { content: 'a.txt' } },
    { kind: 'user', id: 'u12', text: 'third', time: 6 },
  ];

  test('builds a valid history from the rows, and says where each user message is', () => {
    const { messages, places } = rebuildMessages(rows, (t) => (t === '/init' ? 'the long init prompt' : t));
    expect(messages).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'Looking.', toolCalls: [call('c1'), call('c2', 'edit_file'), call('c3', 'glob')] },
      { role: 'tool', callId: 'c1', name: 'read_file', content: 'file text' },
      { role: 'tool', callId: 'c2', name: 'edit_file', content: 'not found', isError: true },
      { role: 'tool', callId: 'c3', name: 'glob', content: 'Stopped by the user.', isError: true },
      { role: 'assistant', content: 'Done.' },
      { role: 'user', content: 'the long init prompt' },
      { role: 'assistant', content: '', toolCalls: [call('c4', 'list_dir')] },
      { role: 'tool', callId: 'c4', name: 'list_dir', content: 'a.txt' },
      { role: 'assistant', content: '(This turn was interrupted before it was finished.)' },
      { role: 'user', content: 'third' },
      { role: 'assistant', content: '(This turn was interrupted before it was finished.)' },
    ]);
    expect([...places]).toEqual([['u1', 0], ['u9', 6], ['u12', 10]]);
    expect(historyProblems(messages)).toEqual([]);
  });

  test('with the reply starts on record, two replies in a row stay two', () => {
    const two: TranscriptItem[] = [rows[0]!, rows[2]!, rows[3]!];
    expect(rebuildMessages(two).messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant']);
    const exact = rebuildMessages(two, (t) => t, new Set(['t3', 't4'])).messages;
    expect(exact.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
    expect(historyProblems(exact)).toEqual([]);
  });

  test('nothing gives nothing', () => {
    expect(rebuildMessages([])).toEqual({ messages: [], places: new Map() });
  });
});

describe('readExtra', () => {
  test('keeps what is well formed and drops the rest', () => {
    const extra = readExtra({
      v: 1,
      base: [['a.txt', 'one'], ['gone.txt', null], ['bad', 5], 'nope', ['only-one']],
      stats: [['a.txt', { status: 'modified', added: 1, removed: 1 }], ['x', { status: 'weird', added: 1, removed: 1 }]],
      turns: [{ item: 'u1', at: 3, files: [['a.txt', 'one']], todos: [{ text: 't', status: 'done' }, { text: 5 }], seen: [['a.txt', 'm']] }, { at: 1 }, { item: 'u2', at: -4 }],
      calls: [['c1', { read: { path: 'a.txt', from: 1, to: 9 } }], ['c2', { changed: ['a.txt'], stub: true }], ['c3', { read: { path: 5 } }], ['c4', { stub: 'yes' }]],
      seen: [['a.txt', 'mark'], ['b', 7]],
      lost: ['big.bin', 9],
    });
    expect(extra).toEqual({
      v: 1,
      base: [['a.txt', 'one'], ['gone.txt', null]],
      stats: [['a.txt', { status: 'modified', added: 1, removed: 1 }]],
      turns: [
        { item: 'u1', at: 3, files: [['a.txt', 'one']], todos: [{ text: 't', status: 'done' }], seen: [['a.txt', 'm']] },
        { item: 'u2', at: null, files: [], todos: [], seen: [] },
      ],
      calls: [['c1', { read: { path: 'a.txt', from: 1, to: 9 } }], ['c2', { changed: ['a.txt'], stub: true }]],
      seen: [['a.txt', 'mark']],
      lost: ['big.bin'],
      starts: [],
    });
  });

  test('anything else is an empty record', () => {
    for (const bad of [undefined, null, 'text', 7, [], { v: 2 }, {}]) expect(readExtra(bad)).toEqual(emptyExtra());
  });
});

describe('small helpers', () => {
  test('sessionTitle is the first line, at most 60 characters', () => {
    expect(sessionTitle('  Fix the header\nand the footer')).toBe('Fix the header');
    const long = sessionTitle('x'.repeat(100));
    expect(long).toHaveLength(60);
    expect(long.endsWith('…')).toBe(true);
    expect(sessionTitle('y'.repeat(60))).toBe('y'.repeat(60));
    expect(sessionTitle('')).toBe('');
  });

  test('fingerprint notices any change', () => {
    expect(fingerprint('abc')).toBe(fingerprint('abc'));
    expect(fingerprint('abc')).not.toBe(fingerprint('abd'));
    expect(fingerprint('abc')).not.toBe(fingerprint('abc '));
    expect(fingerprint('a\nb')).not.toBe(fingerprint('a\r\nb'));
    expect(fingerprint('')).toBe('0:811c9dc5'.replace('811c9dc5', (0x811c9dc5).toString(36)));
  });

  test('a new session is empty and asks before changes', () => {
    const s = newSession('ws-1', 1234);
    expect(s).toMatchObject({ workspaceId: 'ws-1', title: '', created: 1234, updated: 1234, messages: [], transcript: [], todos: [], mode: 'ask', pinned: null, pinnedFiles: [], compactions: 0, totals: { input: 0, output: 0 } });
    expect(s.id).not.toBe(newSession('ws-1', 1234).id);
  });
});
