import { afterEach, describe, expect, test } from 'vitest';
import type { ChatMessage, ContextReport } from '../contracts';
import { estimateTokens } from '../engine';
import { historyProblems, route, tracking, type Rig } from './testing/harness';

const { make, problems } = tracking();
afterEach(() => expect(problems()).toEqual([]));

const read = (path: string, extra: Record<string, unknown> = {}) => ({ calls: [{ name: 'read_file', args: { path, ...extra } }] });
const lines = (n: number, word = 'line'): string => Array.from({ length: n }, (_, i) => `${word} ${i + 1} of the file with some words to give it weight`).join('\n') + '\n';
const sent = (r: Rig, n: number): ChatMessage[] => r.hub.requests[n]!.messages;
const toolTexts = (messages: ChatMessage[]): string[] => messages.filter((m) => m.role === 'tool').map((m) => m.content);
const adds = (c: ContextReport): number => c.system + c.tools + c.notes + c.pinned + c.messages + c.toolResults;

describe('older copies of a file', () => {
  test('a file read again leaves one line in place of the older copy', async () => {
    const r = make({ files: { 'a.txt': 'one\ntwo\n' }, steps: [read('a.txt'), read('a.txt'), { text: 'ok' }] });
    await r.agent.send('go');
    expect(toolTexts(sent(r, 1))[0]).toContain('    1\tone');
    expect(toolTexts(sent(r, 2))).toEqual(['[older copy of a.txt removed: it was read again or changed later]', expect.stringContaining('    1\tone')]);
    // Only the request is shortened. The conversation itself keeps what was read.
    expect(r.results()[0]!.content).toContain('    1\tone');
  });

  test('a file edited after it was read: the old copy goes, the edit result shows the new lines', async () => {
    const r = make({
      mode: 'auto',
      files: { 'a.txt': 'one\ntwo\n' },
      steps: [read('a.txt'), { calls: [{ name: 'edit_file', args: { path: 'a.txt', old_string: 'two', new_string: '2' } }] }, { text: 'ok' }, { text: 'still ok' }],
    });
    await r.agent.send('go');
    expect(toolTexts(sent(r, 2))[0]).toBe('[older copy of a.txt removed: it was read again or changed later]');
    expect(toolTexts(sent(r, 2))[1]).toContain('    2\t2');
    // It stays that way in later requests: what was sent once is not changed back.
    await r.agent.send('next');
    expect(toolTexts(sent(r, 3))[0]).toBe('[older copy of a.txt removed: it was read again or changed later]');
  });

  test('reading the next part of a long file keeps the first part', async () => {
    const long = Array.from({ length: 900 }, (_, i) => `row ${i + 1}`).join('\n');
    const r = make({ files: { 'long.txt': long }, steps: [read('long.txt'), read('long.txt', { offset: 601 }), { text: 'ok' }] });
    await r.agent.send('go');
    const texts = toolTexts(sent(r, 2));
    expect(texts[0]).toContain('[long.txt: lines 1 to 600 of 900]');
    expect(texts[0]).toContain('call read_file with path "long.txt" and offset 601');
    expect(texts[1]).toContain('[long.txt: lines 601 to 900 of 900]');
  });

  test('a failed read makes nothing stale', async () => {
    const r = make({ files: { 'a.txt': 'one\n' }, steps: [read('a.txt'), read('a.txt', { offset: 50 }), { text: 'ok' }] });
    await r.agent.send('go');
    expect(toolTexts(sent(r, 2))[0]).toContain('    1\tone');
  });
});

describe('the tool budget', () => {
  test('a long file is returned in whole lines up to the budget, with the way to read on', async () => {
    const r = make({ context: { cap: 16000, autoCompact: false, compactAt: 0.8 }, files: { 'big.txt': lines(600) }, steps: [read('big.txt'), { text: 'ok' }] });
    await r.agent.send('go');
    const result = r.results()[0]!.content;
    // 16,000 / 8 = 2,000 tokens for one result.
    expect(estimateTokens(result)).toBeLessThanOrEqual(2000);
    expect(estimateTokens(result)).toBeGreaterThan(1500);
    const shown = /lines 1 to (\d+) of 600/.exec(result);
    expect(shown).not.toBeNull();
    const last = Number(shown![1]);
    expect(result).toContain(`The rest did not fit in one result. ${600 - last} more lines below. To go on, call read_file with path "big.txt" and offset ${last + 1}.`);
    expect(result.split('\n').at(-2)).toMatch(new RegExp(`^ +${last}\\tline ${last} `));
  });

  test('any other long result is cut in the middle', async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 400; i++) many[`src/some/deep/folder/with/a/long/name/file-number-${i}.txt`] = 'needle\n';
    const r = make({ context: { cap: 16000, autoCompact: false, compactAt: 0.8 }, files: many, steps: [{ calls: [{ name: 'glob', args: { pattern: '**/*.txt' } }] }, { text: 'ok' }] });
    await r.agent.send('go');
    const result = r.results()[0]!.content;
    expect(estimateTokens(result)).toBeLessThanOrEqual(2000);
    expect(result).toMatch(/\[\.\.\. \d+ lines omitted \.\.\.\]/);
    expect(result).toContain('400 files match');
    // The row the user sees is not cut by the model's budget.
    expect(r.tool('glob')[0]!.result?.display).toMatchObject({ kind: 'files', note: '400 matches' });
  });

  test('one reply with many calls cannot fill the request', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.txt`] = lines(600);
    const r = make({
      context: { cap: 16000, autoCompact: false, compactAt: 0.8 },
      files,
      steps: [{ calls: Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, name: 'read_file', args: { path: `f${i}.txt` } })) }, { text: 'ok' }],
    });
    await r.agent.send('go');
    const total = r.results().reduce((n, m) => n + estimateTokens(m.content), 0);
    expect(total).toBeLessThan(16000 / 4 + 6 * 320);
    expect(r.results().at(-1)!.content).toContain('To go on, call read_file');
  });
});

describe('compaction', () => {
  const small = { cap: 6000, autoCompact: true, compactAt: 0.8 };
  const files: Record<string, string> = {};
  for (let i = 0; i < 12; i++) files[`f${i}.txt`] = lines(40, `file${i}`);

  test('old tool results become one-line stubs first, and stay that way', async () => {
    const r = make({ context: small, files, steps: [...Array.from({ length: 8 }, (_, i) => read(`f${i}.txt`)), { text: 'ok' }] });
    await r.agent.send('read them');
    const last = sent(r, 8);
    const stubs = toolTexts(last).filter((t) => t === '[Old result removed to save room. Run the tool again if you need it.]');
    expect(stubs.length).toBeGreaterThan(0);
    expect(r.rows('summary')).toHaveLength(0);
    expect(r.agent.data.compactions).toBe(0);
    // The newest results are whole.
    expect(toolTexts(last).at(-1)).toContain('file7 1 of the file');
    // A result that was stubbed in one request is stubbed in every later one.
    for (let n = 2; n < 8; n++) {
      const before = toolTexts(sent(r, n));
      const after = toolTexts(sent(r, n + 1));
      before.forEach((text, i) => {
        if (text.startsWith('[Old result removed')) expect(after[i]).toBe(text);
      });
    }
    expect(r.agent.context().used).toBeLessThanOrEqual(6000);
  });

  test('when stubs are not enough the older part is summarized by one model call', async () => {
    const talk = 'word '.repeat(700);
    const r = make({
      context: small,
      files,
      steps: [
        { text: `First answer. ${talk}` },
        { text: `Second answer. ${talk}` },
        { text: 'The goal is X. a.txt was changed. Left to do: Y.' },
        { text: 'Third answer.' },
      ],
    });
    await r.agent.send(`one ${talk}`);
    await r.agent.send(`two ${talk}`);
    expect(r.agent.data.compactions).toBe(0);
    await r.agent.send('three');

    expect(r.agent.data.compactions).toBe(1);
    expect(r.rows('summary').map((s) => s.text)).toEqual(['The goal is X. a.txt was changed. Left to do: Y.']);
    // The summary request: no tools, the conversation as text, the instruction from the brief.
    const ask = r.hub.requests[2]!;
    expect(ask.tools).toEqual([]);
    expect(ask.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(ask.messages[1]!.content).toContain("Summarize the conversation so far for yourself: the user's goal, decisions made, files changed and why, what is left to do. Be specific. No preamble.");
    expect(ask.messages[1]!.content).toContain('USER:\none word');
    // The request after it starts with the summary in place of the old messages.
    const after = sent(r, 3);
    expect(after[1]).toEqual({ role: 'user', content: expect.stringMatching(/^\[Summary of the earlier conversation\]\nThe goal is X\./) });
    expect(after.at(-1)).toEqual({ role: 'user', content: 'three' });
    expect(after.some((m) => m.content.includes('First answer.'))).toBe(false);
    expect(historyProblems(after.slice(1), false)).toEqual([]);
    expect(r.agent.context().used).toBeLessThan(6000 * 0.8);
    // The summary is not a turn of its own and not an assistant row.
    expect(r.rows('assistant').map((a) => a.text.slice(0, 14))).toEqual(['First answer. ', 'Second answer.', 'Third answer.']);
    expect(r.agent.data.totals.input).toBe(400);
  });

  test('a summary never separates a tool call from its result', async () => {
    const r = make({
      context: { cap: 5000, autoCompact: true, compactAt: 0.6 },
      files,
      steps: [
        ...Array.from({ length: 5 }, (_, i) => ({ text: 'x '.repeat(250), calls: [{ id: `r${i}`, name: 'read_file', args: { path: `f${i}.txt` } }] })),
        { text: 'A summary of the first reads.' },
        { text: 'done' },
      ],
    });
    await r.agent.send('read them all');
    expect(r.agent.data.compactions).toBeGreaterThanOrEqual(1);
    for (const req of r.hub.requests) expect(historyProblems(req.messages.slice(1), false)).toEqual([]);
    expect(historyProblems(r.agent.data.messages)).toEqual([]);
    // The request that was cut away is carried in the user's own words.
    expect(r.agent.data.messages[0]!.content).toContain("[The user's latest request, in their own words]\nread them all");
  });

  test('with auto-compact off nothing is compacted below the budget, and it still is above it', async () => {
    const talk = 'word '.repeat(700);
    const r = make({
      context: { cap: 6000, autoCompact: false, compactAt: 0.5 },
      steps: [{ text: `A. ${talk}` }, { text: `B. ${talk}` }, { text: `C. ${talk}` }, { text: 'summary' }, { text: 'D.' }],
    });
    await r.agent.send(`one ${talk}`);
    await r.agent.send('two');
    expect(r.agent.data.compactions).toBe(0);
    expect(r.agent.context().used).toBeGreaterThan(6000 * 0.5);
    await r.agent.send(`three ${talk}`);
    await r.agent.send(`four ${talk}`);
    expect(r.agent.data.compactions).toBe(1);
  });

  test('when no model can write the summary a plain record takes its place and the turn goes on', async () => {
    const talk = 'word '.repeat(700);
    // The only route answers the summary request with nothing, twice. It still answers the turn itself.
    const r = make({ context: small, steps: [{ text: `A. ${talk}` }, { text: `B. ${talk}` }, {}, {}, { text: 'C.' }] });
    await r.agent.send(`one ${talk}`);
    await r.agent.send(`two ${talk}`);
    await r.agent.send('three');
    expect(r.agent.data.compactions).toBe(1);
    expect(r.rows('summary')[0]!.text).toContain('No model was free to write a summary');
    expect(r.rows('summary')[0]!.text).toContain('The user asked, in order:\n1. one word word');
    expect(r.rows('assistant').at(-1)?.text).toBe('C.');
    expect(r.of('turn_end').at(-1)?.reason).toBe('done');
  });

  test('compact() on demand summarizes everything, with the focus in the instruction', async () => {
    const r = make({ steps: [{ text: 'Hello there.' }, { text: 'We said hello. The focus was kept.' }, { text: 'Hi again.' }] });
    await r.agent.send('hello');
    await r.agent.compact('the greeting');

    expect(r.hub.requests[1]!.messages[1]!.content).toContain('Keep in particular: the greeting');
    expect(r.agent.data.compactions).toBe(1);
    expect(r.agent.data.messages).toEqual([
      { role: 'user', content: "[Summary of the earlier conversation]\nWe said hello. The focus was kept.\n\n[The user's latest request, in their own words]\nhello" },
      { role: 'assistant', content: 'Understood. I will continue from this summary.' },
    ]);
    expect(r.rows('summary')).toHaveLength(1);
    expect(r.notices().at(-1)).toMatch(/^Compacted\. The conversation now uses about [\d,]+ tokens, down from [\d,]+\.$/);
    expect(r.of('context').at(-1)?.report.compactions).toBe(1);

    await r.agent.send('hi again');
    expect(sent(r, 2).map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });

  test('a message sent while the summary is being written is sent after it', async () => {
    const r = make({ steps: [{ text: 'Hello there.' }, { text: 'A summary.' }, { text: 'Sent after the summary.' }] });
    await r.agent.send('hello');
    const compacting = r.agent.compact();
    expect(r.agent.busy()).toBe(true);
    await r.agent.send('one more thing');
    await compacting;
    expect(r.rows('user').map((u) => u.text)).toEqual(['hello', 'one more thing']);
    expect(r.rows('assistant').at(-1)?.text).toBe('Sent after the summary.');
    expect(r.hub.requests[2]!.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });

  test('compact() with nothing to compact says so', async () => {
    const r = make();
    await r.agent.compact();
    expect(r.notices()).toEqual(['There is nothing to compact yet.']);
    expect(r.hub.requests).toHaveLength(0);
  });

  test('compact() during a turn happens between two steps', async () => {
    const r = make({ files, steps: [read('f0.txt'), { text: 'A summary made in the middle.' }, { text: 'done' }] });
    const off = r.agent.on((e) => {
      if (e.type === 'status' && e.status === 'tool') void r.agent.compact('keep f0');
    });
    await r.agent.send('go');
    off();
    expect(r.agent.data.compactions).toBe(1);
    expect(r.hub.requests[1]!.messages[1]!.content).toContain('Keep in particular: keep f0');
    // The step that had just finished is kept word for word.
    const last = sent(r, 2);
    expect(last.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(last[1]!.content).toContain('[Summary of the earlier conversation]\nA summary made in the middle.');
    expect(last[3]!.content).toContain('file0 1 of the file');
  });
});

describe('pinned files and mentions', () => {
  test('a pinned file is in every request with its current content', async () => {
    const r = make({
      mode: 'auto',
      files: { 'notes.md': 'remember the milk\n', 'a.txt': 'one\n' },
      steps: [{ text: 'ok' }, { calls: [{ name: 'edit_file', args: { path: 'notes.md', old_string: 'milk', new_string: 'bread' } }] }, { text: 'ok' }],
    });
    await r.agent.pin('notes.md');
    expect(r.agent.data.pinnedFiles).toEqual(['notes.md']);
    expect(r.of('context').at(-1)?.report.pinnedFiles).toEqual([{ path: 'notes.md', tokens: expect.any(Number) }]);
    expect(r.agent.context().pinned).toBeGreaterThan(0);

    await r.agent.send('hello');
    expect(sent(r, 0)[0]!.content).toContain('# Pinned files');
    expect(sent(r, 0)[0]!.content).toContain('<file path="notes.md">\nremember the milk\n\n</file>');

    // Pinned counts as read, and after the agent changes it the next request shows the new text.
    await r.agent.send('change it');
    expect(r.ws.text('notes.md')).toBe('remember the bread\n');
    expect(sent(r, 2)[0]!.content).toContain('remember the bread');
    expect(sent(r, 2)[0]!.content).not.toContain('remember the milk');

    r.agent.unpin('notes.md');
    expect(r.agent.data.pinnedFiles).toEqual([]);
    expect(r.agent.context().pinned).toBe(0);
    expect(r.agent.context().pinnedFiles).toEqual([]);
  });

  test('a long pinned file is cut to 4,000 tokens', async () => {
    const r = make({ files: { 'big.md': lines(3000) }, steps: [{ text: 'ok' }] });
    await r.agent.pin('big.md');
    const pinned = r.agent.context().pinnedFiles[0]!;
    expect(pinned.tokens).toBeLessThanOrEqual(4100);
    expect(pinned.tokens).toBeGreaterThan(3000);
    await r.agent.send('hi');
    expect(sent(r, 0)[0]!.content).toContain('lines omitted');
    expect(sent(r, 0)[0]!.content).toContain('too long to show in full: use read_file for the rest');
  });

  test('only an existing text file can be pinned', async () => {
    const r = make({ files: { 'a.txt': 'a\n', 'logo.png': new Uint8Array([0, 1]), 'src/x.ts': 'x\n' } });
    await r.agent.pin('missing.txt');
    await r.agent.pin('logo.png');
    await r.agent.pin('src');
    await r.agent.pin('../outside.txt');
    expect(r.agent.data.pinnedFiles).toEqual([]);
    expect(r.notices()).toEqual([
      'There is no file at missing.txt.',
      'logo.png cannot be pinned: only text files can.',
      'src is a folder. Pin the files you need from it.',
      '"../outside.txt" cannot be pinned: the path leaves the project.',
    ]);
    await r.agent.pin('./a.txt');
    await r.agent.pin('a.txt');
    expect(r.agent.data.pinnedFiles).toEqual(['a.txt']);
  });

  test('@path attaches the file to that message once', async () => {
    const r = make({
      mode: 'auto',
      files: { 'src/app.js': 'console.log(1);\n', 'README.md': '# Demo\n' },
      steps: [{ calls: [{ name: 'edit_file', args: { path: 'src/app.js', old_string: '1', new_string: '2' } }] }, { text: 'ok' }, { text: 'ok' }],
    });
    await r.agent.send('Look at @src/app.js and @README.md. Also @src/app.js again, @nobody and mail me at a@b.co');
    const first = sent(r, 0)[1]!.content;
    expect(first.match(/<file path="src\/app.js">/g)).toHaveLength(1);
    expect(first).toContain('<file path="src/app.js">\nconsole.log(1);\n\n</file>');
    expect(first).toContain('<file path="README.md">\n# Demo\n\n</file>');
    expect(first).toContain('[The user attached these files. This is the current content.]');
    expect(first.startsWith('Look at @src/app.js and @README.md.')).toBe(true);
    // The row the user sees is what they typed.
    expect(r.rows('user')[0]!.text).toBe('Look at @src/app.js and @README.md. Also @src/app.js again, @nobody and mail me at a@b.co');
    // An attached file counts as read: the edit went through without a read_file.
    expect(r.ws.text('src/app.js')).toBe('console.log(2);\n');

    await r.agent.send('no mention here');
    expect(sent(r, 2).at(-1)?.content).toBe('no mention here');
  });

  test('a long attached file is cut to 4,000 tokens', async () => {
    const r = make({ files: { 'big.txt': lines(3000) }, steps: [{ text: 'ok' }] });
    await r.agent.send('see @big.txt');
    const content = sent(r, 0)[1]!.content;
    expect(estimateTokens(content)).toBeLessThanOrEqual(4100);
    expect(content).toContain('<file path="big.txt" cut="true">');
  });
});

describe('project notes', () => {
  test('AGENTS.md and files like it are in the system prompt, read once per turn', async () => {
    const r = make({
      mode: 'auto',
      files: { 'AGENTS.md': 'Use tabs.\n', 'CLAUDE.md': 'Use tabs.\n', '.cursorrules': 'No semicolons.\n', '.github/copilot-instructions.md': 'Write tests.\n', 'a.txt': 'a\n' },
      steps: [read('AGENTS.md'), { calls: [{ name: 'write_file', args: { path: 'AGENTS.md', content: 'Use spaces.\n' } }] }, { text: 'ok' }, { text: 'ok' }],
    });
    await r.agent.send('hello');
    const sys = sent(r, 0)[0]!.content;
    expect(sys).toContain('# Project notes');
    expect(sys).toContain('From AGENTS.md:\nUse tabs.');
    expect(sys).toContain('From .cursorrules:\nNo semicolons.');
    expect(sys).toContain('From .github/copilot-instructions.md:\nWrite tests.');
    // The same text under a second name is sent once.
    expect(sys).not.toContain('From CLAUDE.md');
    expect(r.agent.context().notes).toBeGreaterThan(0);
    // Within the turn the notes stay as read, so the system message does not change under the provider's cache.
    expect(sent(r, 1)[0]!.content).toBe(sys);
    expect(sent(r, 2)[0]!.content).toBe(sys);
    await r.agent.send('next');
    expect(sent(r, 3)[0]!.content).toContain('From AGENTS.md:\nUse spaces.');
  });

  test('long notes are cut to 3,000 tokens', async () => {
    const r = make({ files: { 'AGENTS.md': lines(3000) }, steps: [{ text: 'ok' }] });
    await r.agent.send('hello');
    expect(r.agent.context().notes).toBeLessThanOrEqual(3050);
    expect(r.agent.context().notes).toBeGreaterThan(2000);
  });
});

describe('the context report', () => {
  test('the parts add up to what is used, and follow the options', async () => {
    const r = make({
      mode: 'auto',
      files: { 'AGENTS.md': 'Use tabs.\n', 'a.txt': lines(50), 'p.txt': 'pinned\n' },
      routes: [route({ context: 32000, maxOutput: 4096 })],
      steps: [read('a.txt'), { text: 'I read it.' }],
    });
    const empty = r.agent.context();
    expect(empty.used).toBe(adds(empty));
    expect(empty.messages).toBe(0);
    expect(empty.toolResults).toBe(0);
    expect(empty.system).toBeGreaterThan(300);
    expect(empty.tools).toBeGreaterThan(300);
    expect(empty.window).toBe(32000);
    // 32,000 - 4,096 for the reply - 1,024 spare.
    expect(empty.budget).toBe(26880);

    await r.agent.pin('p.txt');
    await r.agent.send('read a.txt');
    const full = r.agent.context();
    expect(full.used).toBe(adds(full));
    expect(full.notes).toBeGreaterThan(0);
    expect(full.pinned).toBe(full.pinnedFiles.reduce((n, f) => n + f.tokens, 0));
    expect(full.messages).toBeGreaterThan(0);
    expect(full.toolResults).toBeGreaterThan(500);
    expect(full.compactions).toBe(0);
    // The size the router was asked about is the size reported.
    expect(r.hub.picks.at(-1)?.inputTokens).toBe(r.of('context').at(-2)?.report.used);

    r.agent.setContext({ cap: 8000, autoCompact: true, compactAt: 0.8 });
    expect(r.agent.context().budget).toBe(8000);
    expect(r.of('context').at(-1)?.report.budget).toBe(8000);
    r.agent.setContext({ cap: 0, autoCompact: true, compactAt: 0.8 });
    expect(r.agent.context().budget).toBe(26880);
  });

  test('with no cap the budget is at most 60,000, and a per-minute token limit lowers it', async () => {
    const big = make({ routes: [route({ context: 1_000_000, maxOutput: 65536 })] });
    expect(big.agent.context().budget).toBe(60000);
    const slow = make({ routes: [route({ context: 131072, limits: { tpm: 8000 } })] });
    expect(slow.agent.context().budget).toBe(6800);
    const none = make({ routes: [route({ ready: false })] });
    expect(none.agent.context().budget).toBe(60000);
    expect(none.agent.context().window).toBe(0);
  });

  test('a context event follows every step', async () => {
    const r = make({ files: { 'a.txt': 'a\n' }, steps: [read('a.txt'), { text: 'ok' }] });
    await r.agent.send('go');
    const used = r.of('context').map((e) => e.report.used);
    expect(used.length).toBeGreaterThanOrEqual(3);
    expect(used.at(-1)).toBeGreaterThan(used[0]!);
    for (const e of r.of('context')) expect(e.report.used).toBe(adds(e.report));
  });
});

describe('tool calls written as text', () => {
  test('a route without function calling gets the same history, and the short block on how to call', async () => {
    const text = route({ provider: 'old', model: 't1', providerName: 'Old', modelName: 'Text One', tools: 'text' });
    const r = make({ routes: [text], files: { 'a.txt': 'one\n' }, steps: [{ text: 'Reading.', calls: [{ id: 'call_t0', name: 'read_file', args: { path: 'a.txt' } }] }, { text: 'done' }] });
    await r.agent.send('go');
    const [first, second] = r.hub.requests;
    expect(first!.toolMode).toBe('text');
    expect(first!.tools.map((t) => t.name)).toContain('read_file');
    expect(first!.messages[0]!.content).toContain('# Calling tools');
    // The format itself is added by the chat client, once: it is not written here.
    expect(first!.messages[0]!.content).not.toContain('<tool_call>');
    expect(second!.messages.slice(1)).toEqual([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'Reading.', toolCalls: [{ id: 'call_t0', name: 'read_file', args: { path: 'a.txt' } }] },
      { role: 'tool', callId: 'call_t0', name: 'read_file', content: expect.stringContaining('    1\tone') },
    ]);
    // The tools are counted as the text the client will add, so the numbers still add up.
    expect(r.agent.context().tools).toBeGreaterThan(500);
    expect(r.agent.context().used).toBe(adds(r.agent.context()));
  });

  test('a turn can move from a native route to a text route in the middle', async () => {
    const native = route({ provider: 'kilo', model: 'k1', rank: 90 });
    const text = route({ provider: 'old', model: 't1', providerName: 'Old', modelName: 'Text One', tools: 'text', rank: 10 });
    const r = make({
      routes: [native, text],
      files: { 'a.txt': 'one\n' },
      steps: [{ calls: [{ name: 'read_file', args: { path: 'a.txt' } }], on: native.key }, { error: 'rate_short', retryAfterMs: 60_000, on: native.key }, { text: 'done', on: text.key }],
    });
    await r.agent.send('go');
    expect(r.hub.requests.map((q) => q.toolMode)).toEqual(['native', 'native', 'text']);
    expect(historyProblems(r.hub.requests[2]!.messages.slice(1), false)).toEqual([]);
    expect(r.hub.requests[2]!.messages[0]!.content).toContain('# Calling tools');
    expect(r.hub.requests[1]!.messages[0]!.content).not.toContain('# Calling tools');
  });
});

describe('what else is shortened under pressure', () => {
  test('the text of a file written long ago is sent shortened; the conversation keeps it whole', async () => {
    const body = (n: number): string => Array.from({ length: 60 }, (_, i) => `export const value${n}_${i} = ${i};`).join('\n') + '\n';
    const r = make({
      mode: 'auto',
      context: { cap: 6000, autoCompact: true, compactAt: 0.8 },
      steps: [
        ...Array.from({ length: 7 }, (_, n) => ({ calls: [{ id: `w${n}`, name: 'write_file', args: { path: `f${n}.js`, content: body(n) } }] })),
        { text: 'All written.' },
      ],
    });
    await r.agent.send('write seven files');
    expect(r.agent.data.compactions).toBe(0);
    const last = sent(r, 7);
    const calls = last.flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []) : []));
    expect(String(calls[0]!.args.content)).toMatch(/^export const value0_0 = 0;[\s\S]*… \[[\d,]+ more characters removed to save room\]$/);
    expect(String(calls[0]!.args.content).length).toBeLessThan(200);
    expect(calls[0]!.args.path).toBe('f0.js');
    // The newest calls are whole, and so is everything in the saved conversation.
    expect(calls.at(-1)!.args.content).toBe(body(6));
    const kept = r.agent.data.messages.flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []) : []));
    expect(kept[0]!.args.content).toBe(body(0));
    expect(r.ws.text('f0.js')).toBe(body(0));
    expect(r.agent.context().used).toBeLessThanOrEqual(6000);
  });

  test('a message that could never fit is cut where it stands, and a notice says so', async () => {
    const huge = 'data '.repeat(9000);
    const r = make({ context: { cap: 6000, autoCompact: true, compactAt: 0.8 }, steps: [{ text: 'That is a lot of data.' }] });
    await r.agent.send(`look at this ${huge}`);
    const request = sent(r, 0);
    expect(estimateTokens(request[1]!.content)).toBeLessThanOrEqual(1500);
    expect(request[1]!.content).toContain('characters omitted');
    expect(request[1]!.content.startsWith('look at this data')).toBe(true);
    expect(r.notices()).toEqual(['Some very long messages were cut to fit this model.']);
    expect(r.hub.picks[0]!.inputTokens).toBeLessThanOrEqual(6000);
    expect(r.of('turn_end')[0]!.reason).toBe('done');
    // The row the user sees still holds what they typed.
    expect(r.rows('user')[0]!.text.length).toBeGreaterThan(40000);
  });

  test('"too long" from the provider lowers what that route is trusted with', async () => {
    const r = make({ steps: [{ error: 'context' }, { text: 'ok' }] });
    const before = r.agent.context().budget;
    await r.agent.send('hello');
    expect(r.agent.context().budget).toBe(Math.floor(before * 0.6));
  });
});
