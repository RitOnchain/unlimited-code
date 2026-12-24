import { describe, expect, test } from 'vitest';
import type { ChatMessage } from '../contracts';
import { estimateTokens } from '../engine';
import { Context, hasLongArgs, renderForSummary, safeCut, shortArgs, staleLine, staleReads, summaryRequest } from './context';
import type { CallMeta, StoredSession } from './session';
import { newSession } from './session';
import { MemoryWorkspace, route } from './testing/harness';

const user = (content: string): ChatMessage => ({ role: 'user', content });
const said = (content: string): ChatMessage => ({ role: 'assistant', content });
const calls = (...ids: string[]): ChatMessage => ({ role: 'assistant', content: '', toolCalls: ids.map((id) => ({ id, name: 'read_file', args: {} })) });
const tool = (callId: string, content = 'text', isError = false): ChatMessage => ({ role: 'tool', callId, name: 'read_file', content, ...(isError ? { isError } : {}) });

describe('staleReads', () => {
  const history = [user('go'), calls('r1'), tool('r1'), calls('r2'), tool('r2'), calls('e1'), tool('e1'), calls('r3'), tool('r3')];
  const meta = (entries: [string, CallMeta][]): Map<string, CallMeta> => new Map(entries);

  test('a later read of the same lines makes the older one stale', () => {
    const m = meta([['r1', { read: { path: 'a.ts', from: 1, to: 50 } }], ['r2', { read: { path: 'a.ts', from: 1, to: 80 } }]]);
    expect([...staleReads(history, m)]).toEqual([['r1', 'a.ts']]);
  });

  test('a later read of other lines does not', () => {
    const m = meta([['r1', { read: { path: 'a.ts', from: 1, to: 600 } }], ['r2', { read: { path: 'a.ts', from: 601, to: 900 } }], ['r3', { read: { path: 'b.ts', from: 1, to: 9 } }]]);
    expect(staleReads(history, m).size).toBe(0);
  });

  test('a change makes every earlier read of that file stale, and no later one', () => {
    const m = meta([
      ['r1', { read: { path: 'a.ts', from: 1, to: 50 } }],
      ['r2', { read: { path: 'b.ts', from: 1, to: 50 } }],
      ['e1', { changed: ['a.ts'] }],
      ['r3', { read: { path: 'a.ts', from: 1, to: 10 } }],
    ]);
    expect([...staleReads(history, m)]).toEqual([['r1', 'a.ts']]);
  });

  test('a failed call changes nothing, and a read marked stale by a revert is stale', () => {
    const failed = [user('go'), calls('r1'), tool('r1'), calls('e1'), tool('e1', 'not found', true)];
    expect(staleReads(failed, meta([['r1', { read: { path: 'a.ts', from: 1, to: 5 } }], ['e1', { changed: ['a.ts'] }]])).size).toBe(0);
    expect([...staleReads(failed, meta([['r1', { read: { path: 'a.ts', from: 1, to: 5 }, stale: true }]]))]).toEqual([['r1', 'a.ts']]);
    expect(staleLine('src/app.ts')).toBe('[older copy of src/app.ts removed: it was read again or changed later]');
  });

  test('the answer for a message never flips back as the conversation grows', () => {
    const m = meta([['r1', { read: { path: 'a.ts', from: 1, to: 50 } }], ['r2', { read: { path: 'a.ts', from: 1, to: 50 } }], ['e1', { changed: ['a.ts'] }], ['r3', { read: { path: 'a.ts', from: 1, to: 50 } }]]);
    let before = new Set<string>();
    for (let n = 1; n <= history.length; n++) {
      const now = new Set(staleReads(history.slice(0, n), m).keys());
      for (const id of before) expect(now.has(id)).toBe(true);
      before = now;
    }
    expect([...before].sort()).toEqual(['r1', 'r2']);
  });
});

describe('safeCut', () => {
  const history = [user('one'), calls('a', 'b'), tool('a'), tool('b'), said('done'), user('two'), calls('c'), tool('c')];

  test('leaves a cut that is already between two steps', () => {
    expect(safeCut(history, 0, false)).toBe(0);
    expect(safeCut(history, 1, false)).toBe(1);
    expect(safeCut(history, 4, false)).toBe(4);
    expect(safeCut(history, 5, true)).toBe(5);
  });

  test('never lands between a call and its results: it moves past them', () => {
    expect(safeCut(history, 2, false)).toBe(4);
    expect(safeCut(history, 3, false)).toBe(4);
    expect(safeCut(history, 3, true)).toBe(4);
  });

  test('at the end of a running turn it moves back, so the last step stays whole', () => {
    expect(safeCut(history, 7, true)).toBe(6);
    expect(safeCut(history, 8, true)).toBe(6);
    expect(safeCut(history, 7, false)).toBe(8);
    expect(safeCut(history, 99, false)).toBe(8);
    expect(safeCut([user('only')], 1, true)).toBe(0);
    expect(safeCut([], 0, true)).toBe(0);
  });
});

describe('arguments of old calls', () => {
  test('long values are shortened, short ones kept', () => {
    const args = { path: 'src/app.js', content: `first line\n${'x'.repeat(1000)}`, replace_all: true, list: Array.from({ length: 200 }, (_, i) => i) };
    expect(hasLongArgs(args)).toBe(true);
    expect(hasLongArgs({ path: 'a', old_string: 'short' })).toBe(false);
    const short = shortArgs(args);
    expect(short.path).toBe('src/app.js');
    expect(short.replace_all).toBe(true);
    expect(short.list).toBe('[removed to save room]');
    expect(String(short.content)).toMatch(/^first line\nx+… \[931 more characters removed to save room\]$/);
    expect(estimateTokens(JSON.stringify(short))).toBeLessThan(80);
  });
});

describe('the summary request', () => {
  const older: ChatMessage[] = [
    user('Make the page blue'),
    { role: 'assistant', content: 'I will read it.', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'index.html' } }] },
    tool('c1', 'x\n'.repeat(3000)),
    tool('c2', 'old_string was not found', true),
    said('Done: index.html is blue now.'),
  ];

  test('renders the conversation as plain text, with long parts cut', () => {
    const text = renderForSummary(older);
    expect(text).toContain('USER:\nMake the page blue');
    expect(text).toContain('AGENT:\nI will read it.');
    expect(text).toContain('AGENT CALLED read_file {"path":"index.html"}');
    expect(text).toContain('RESULT OF read_file:\nx\n');
    expect(text).toContain('RESULT OF read_file (error):\nold_string was not found');
    expect(text).toContain('lines omitted');
    expect(estimateTokens(text)).toBeLessThan(500);
  });

  test('asks with the instruction from the brief, adds the focus, and fits the budget', () => {
    const plain = summaryRequest(older, undefined, 8000);
    expect(plain.map((m) => m.role)).toEqual(['system', 'user']);
    expect(plain[1]!.content).toContain('<conversation>\nUSER:\nMake the page blue');
    expect(plain[1]!.content.endsWith("Summarize the conversation so far for yourself: the user's goal, decisions made, files changed and why, what is left to do. Be specific. No preamble.")).toBe(true);
    expect(summaryRequest(older, '  the colour names ', 8000)[1]!.content.endsWith('No preamble.\nKeep in particular: the colour names')).toBe(true);

    const long = Array.from({ length: 80 }, (_, i) => user(`request number ${i} ${'word '.repeat(300)}`));
    const tight = summaryRequest(long, undefined, 2500);
    expect(tight.reduce((n, m) => n + estimateTokens(m.content), 0)).toBeLessThanOrEqual(2500);
    expect(tight[1]!.content).toContain('request number 0');
    expect(tight[1]!.content).toContain('request number 79');
  });
});

describe('Context', () => {
  function setup(files: Record<string, string> = {}, options = { cap: 0, autoCompact: true, compactAt: 0.8 }) {
    const ws = new MemoryWorkspace(files);
    const data: StoredSession = newSession(ws.id, 1);
    const seen: string[] = [];
    const ctx = new Context({ workspace: ws, data, calls: new Map(), markSeen: (path) => void seen.push(path) }, options);
    return { ws, data, ctx, seen };
  }

  test('the budget is the smaller of the model\'s room and the cap', () => {
    const { ctx } = setup();
    expect(ctx.budget(undefined)).toBe(60000);
    expect(ctx.budget(route({ context: 128000, maxOutput: 8192 }))).toBe(60000);
    expect(ctx.budget(route({ context: 32000, maxOutput: 0 }))).toBe(32000 - 8000 - 1024);
    expect(ctx.budget(route({ context: 0, maxOutput: 0 }))).toBe(60000);
    expect(ctx.budget(route({ limits: { tpm: 12000 } }))).toBe(10200);
    ctx.setOptions({ cap: 20000, autoCompact: true, compactAt: 0.8 });
    expect(ctx.budget(route({ context: 128000 }))).toBe(20000);
    expect(ctx.budget(route({ context: 16000, maxOutput: 0 }))).toBe(16000 - 4000 - 1024);
    ctx.setOptions({ cap: 200000, autoCompact: true, compactAt: 0.8 });
    expect(ctx.budget(route({ context: 1_000_000, maxOutput: 8192 }))).toBe(200000);
  });

  test('a route that said "too long" is trusted with less from then on, but never with nothing', () => {
    const { ctx } = setup();
    const r = route({ context: 128000 });
    ctx.shrink(r);
    expect(ctx.budget(r)).toBe(36000);
    for (let i = 0; i < 20; i++) ctx.shrink(r);
    expect(ctx.budget(r)).toBe(6000);
    expect(ctx.budget(route({ provider: 'other' }))).toBe(60000);
  });

  test('compaction starts at compactAt of the budget, kept between a half and 95%', () => {
    const { ctx } = setup();
    expect(ctx.limit(10000)).toBe(8000);
    ctx.setOptions({ cap: 0, autoCompact: true, compactAt: 0.2 });
    expect(ctx.limit(10000)).toBe(5000);
    ctx.setOptions({ cap: 0, autoCompact: true, compactAt: 2 });
    expect(ctx.limit(10000)).toBe(9500);
    ctx.setOptions({ cap: 0, autoCompact: false, compactAt: 0.5 });
    expect(ctx.limit(10000)).toBe(10000);
  });

  test('one tool result gets an eighth of the budget, at least 1,500 tokens, and less on a tiny budget', () => {
    const { ctx } = setup();
    expect(ctx.toolBudget(60000, 2500)).toBe(7500);
    expect(ctx.toolBudget(16000, 2500)).toBe(2000);
    expect(ctx.toolBudget(8000, 2500)).toBe(1500);
    // Only when a third of what is left beside the fixed part is under 1,500.
    expect(ctx.toolBudget(5000, 2600)).toBe(800);
    expect(ctx.toolBudget(2000, 2600)).toBe(400);
  });

  test('reads the project once and keeps it until the next refresh', async () => {
    const { ctx, ws } = setup({ 'AGENTS.md': 'Use tabs.\n', 'src/a.js': 'a\n', 'b.txt': 'b\n' });
    const input = { route: undefined, mode: 'ask' as const, specs: [], toolMode: 'native' as const };
    const before = ctx.assemble(input).messages[0]!.content;
    expect(before).not.toContain('Use tabs.');
    await ctx.refresh();
    const first = ctx.assemble(input).messages[0]!.content;
    expect(first).toContain('From AGENTS.md:\nUse tabs.');
    expect(first).toContain('Top of the project folder:\nsrc/\nAGENTS.md\nb.txt');
    ws.set('AGENTS.md', 'Use spaces.\n');
    ws.set('new.txt', 'n\n');
    expect(ctx.assemble(input).messages[0]!.content).toBe(first);
    await ctx.refresh();
    const second = ctx.assemble(input).messages[0]!.content;
    expect(second).toContain('Use spaces.');
    expect(second).toContain('new.txt');
  });

  test('a very full top folder is listed in part', async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 55; i++) many[`file${String(i).padStart(2, '0')}.txt`] = 'x';
    const { ctx } = setup(many);
    await ctx.refresh();
    const sys = ctx.assemble({ route: undefined, mode: 'ask', specs: [], toolMode: 'native' }).messages[0]!.content;
    expect(sys).toContain('file39.txt\n(and 15 more: use list_dir)');
    expect(sys).not.toContain('file40.txt');
  });

  test('on a small budget the notes and pins give way to the conversation', async () => {
    const big = Array.from({ length: 2000 }, (_, i) => `note line ${i} with a few more words`).join('\n');
    const { ctx, data } = setup({ 'AGENTS.md': big, 'p.md': big }, { cap: 6000, autoCompact: true, compactAt: 0.8 });
    data.pinnedFiles.push('p.md');
    await ctx.refresh();
    const report = ctx.assemble({ route: undefined, mode: 'ask', specs: [], toolMode: 'native' }).report;
    expect(report.notes).toBeLessThanOrEqual(6000 * 0.15 + 40);
    expect(report.pinned).toBeLessThanOrEqual(6000 * 0.4 + 40);
    expect(report.pinnedFiles).toEqual([{ path: 'p.md', tokens: report.pinned }]);
  });

  test('a pinned file that is gone is still listed, with nothing to send', async () => {
    const { ctx, data, ws } = setup({ 'p.md': 'pinned\n' });
    expect(await ctx.pin('p.md')).toEqual({ ok: true, path: 'p.md' });
    await ws.remove('p.md');
    await ctx.refresh();
    const a = ctx.assemble({ route: undefined, mode: 'ask', specs: [], toolMode: 'native' });
    expect(a.report.pinnedFiles).toEqual([{ path: 'p.md', tokens: 0 }]);
    expect(a.report.pinned).toBe(0);
    expect(a.messages[0]!.content).not.toContain('# Pinned files');
    expect(ctx.unpin('p.md')).toBe(true);
    expect(ctx.unpin('p.md')).toBe(false);
    expect(data.pinnedFiles).toEqual([]);
  });

  test('mentions: only real text files are attached, each once, and they count as read', async () => {
    const { ctx, seen } = setup({ 'src/app.js': 'console.log(1);\n', 'README.md': '# Demo\n', 'logo.png': 'not really' });
    const out = await ctx.attach('See @src/app.js, (@README.md) and @src/app.js; not @logo.png, @src, @../x, @missing.txt or me@example.com. @./README.md', 60000);
    expect(out.files).toEqual(['src/app.js', 'README.md']);
    expect(out.content.match(/<file path=/g)).toHaveLength(2);
    expect(seen).toEqual(['src/app.js', 'README.md']);
    expect((await ctx.attach('nothing here', 60000)).content).toBe('nothing here');
    expect((await ctx.attach('@src/app.js', 60000)).content).toBe('@src/app.js\n\n[The user attached this file. This is the current content.]\n<file path="src/app.js">\nconsole.log(1);\n\n</file>');
  });
});
