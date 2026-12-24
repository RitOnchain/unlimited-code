import { describe, expect, it } from 'vitest';
import type { TranscriptItem } from '../../contracts';
import { groupTitle } from './ToolCard';
import { groupRows, spokenText } from './transcriptRows';

type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;

const tool = (id: string, over: Partial<ToolItem> = {}): ToolItem => ({
  kind: 'tool',
  id,
  call: { id: `c-${id}`, name: 'read_file', args: {} },
  toolKind: 'read',
  title: `Read ${id}`,
  status: 'done',
  ...over,
});
const user = (id: string): TranscriptItem => ({ kind: 'user', id, text: 'hi', time: 0 });

const shape = (items: TranscriptItem[]): string[] => groupRows(items).map((r) => (r.kind === 'group' ? `${r.key}(${r.items.map((i) => i.id).join(',')})` : r.key));

describe('groupRows', () => {
  it('leaves a single read step as it is', () => {
    expect(shape([user('u1'), tool('t1'), user('u2')])).toEqual(['u1', 't1', 'u2']);
  });

  it('folds two or more read steps in a row into one', () => {
    expect(shape([user('u1'), tool('t1'), tool('t2'), tool('t3'), user('u2')])).toEqual(['u1', 'group:t1(t1,t2,t3)', 'u2']);
  });

  it('keeps the same key while the run grows, so the row is not rebuilt', () => {
    const two = groupRows([tool('t1'), tool('t2')]);
    const three = groupRows([tool('t1'), tool('t2'), tool('t3')]);
    expect(two[0]!.key).toBe(three[0]!.key);
  });

  it('never hides a step that is running, failed, denied or changes something', () => {
    expect(shape([tool('t1'), tool('t2', { status: 'running' })])).toEqual(['t1', 't2']);
    expect(shape([tool('t1'), tool('t2', { status: 'error' }), tool('t3')])).toEqual(['t1', 't2', 't3']);
    expect(shape([tool('t1'), tool('t2', { status: 'denied' }), tool('t3'), tool('t4')])).toEqual(['t1', 't2', 'group:t3(t3,t4)']);
    expect(shape([tool('t1'), tool('t2', { toolKind: 'write' }), tool('t3')])).toEqual(['t1', 't2', 't3']);
    expect(shape([tool('t1'), tool('t2', { toolKind: 'exec' })])).toEqual(['t1', 't2']);
  });

  it('starts a new run after anything else', () => {
    const notice: TranscriptItem = { kind: 'notice', id: 'n1', level: 'info', text: 'x' };
    expect(shape([tool('t1'), tool('t2'), notice, tool('t3'), tool('t4')])).toEqual(['group:t1(t1,t2)', 'n1', 'group:t3(t3,t4)']);
  });

  it('gives nothing for an empty conversation', () => {
    expect(groupRows([])).toEqual([]);
  });
});

describe('groupTitle', () => {
  const named = (name: string): ToolItem => tool(name, { call: { id: name, name, args: {} } });

  it('counts files that were read', () => {
    expect(groupTitle([named('read_file'), named('read_file'), named('read_file'), named('read_file')])).toBe('Read 4 files');
    expect(groupTitle([named('read_file')])).toBe('Read 1 file');
  });

  it('names each kind of step in a mixed run', () => {
    expect(groupTitle([named('read_file'), named('grep')])).toBe('Read 1 file, searched 1 time');
    expect(groupTitle([named('grep'), named('search_files')])).toBe('Searched 2 times');
    expect(groupTitle([named('list_files'), named('read_file'), named('check_page')])).toBe('Read 1 file, listed 1 folder, ran 1 check');
  });
});

describe('spokenText', () => {
  it('drops Markdown marks and code', () => {
    expect(spokenText('**Done.** See `src/a.js` and [the docs](https://example.com).\n\n```js\nconst a = 1;\n```\n\n# Next')).toBe('Done. See src/a.js and the docs. (code) Next');
  });

  it('cuts a long reply', () => {
    const said = spokenText('word '.repeat(200), 50);
    expect(said.length).toBeLessThanOrEqual(51);
    expect(said.endsWith('…')).toBe(true);
  });
});
