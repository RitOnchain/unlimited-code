import { describe, expect, test } from 'vitest';
import { estimateTokens } from '../../../src/engine/context';
import { applyHunks, diffLines, diffStat } from '../../../src/engine/diff';
import { applyEdit } from '../../../src/engine/edit';
import { IgnoreMatcher, DEFAULT_IGNORES } from '../../../src/engine/paths';
import { grepText } from '../../../src/engine/search';
import { SseParser } from '../../../src/engine/sse';
import { repairJson } from '../../../src/engine/toolcalls';

/** The fastest of three runs, in ms: one slow run on a busy machine does not fail the test. */
function fastest(work: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run++) {
    const started = performance.now();
    work();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

/**
 * Loose speed checks. The targets in the comments are what the engine is built for; the limits are about ten
 * times wider, so the tests only fail when something has become slow in a way a person would notice.
 */
describe('engine speed', () => {
  test('diffLines: two 5,000-line texts with 50 scattered changes (target: well under 300 ms)', () => {
    const a: string[] = [];
    for (let i = 0; i < 5000; i++) a.push(`const value${i} = compute(${i}, "item ${i % 17}");`);
    const b = a.slice();
    for (let k = 0; k < 50; k++) b[k * 97 + 13] = `const changed${k} = other(${k});`;
    const oldText = `${a.join('\n')}\n`;
    const newText = `${b.join('\n')}\n`;
    let hunks = diffLines(oldText, newText);
    const ms = fastest(() => {
      hunks = diffLines(oldText, newText);
    });
    expect(applyHunks(oldText, hunks)).toEqual(b);
    expect(diffStat(oldText, newText)).toEqual({ added: 50, removed: 50 });
    expect(hunks).toHaveLength(50);
    expect(ms).toBeLessThan(1500);
  });

  test('diffLines: 2,000 lines, every one changed, still ends quickly through the cut-off', () => {
    const a: string[] = [];
    const b: string[] = [];
    for (let i = 0; i < 2000; i++) {
      a.push(`old ${i}`);
      b.push(`new ${i}`);
    }
    const ms = fastest(() => {
      expect(diffStat(a.join('\n'), b.join('\n'))).toEqual({ added: 2000, removed: 2000 });
    });
    expect(ms).toBeLessThan(3000);
  });

  test('applyEdit: one exact edit in a 1 MB file (target: under 50 ms)', () => {
    const line = 'export function handler(request, response) { return response.send(request.body); }\n';
    const before = line.repeat(Math.ceil((512 * 1024) / line.length));
    const file = `${before}const UNIQUE_MARKER = 1;\n${before}`;
    expect(file.length).toBeGreaterThan(1024 * 1024);
    let result = applyEdit(file, 'const UNIQUE_MARKER = 1;', 'const UNIQUE_MARKER = 2;');
    const ms = fastest(() => {
      result = applyEdit(file, 'const UNIQUE_MARKER = 1;', 'const UNIQUE_MARKER = 2;');
    });
    expect(result).toMatchObject({ ok: true, count: 1, mode: 'exact' });
    if (result.ok) expect(result.text.length).toBe(file.length);
    expect(ms).toBeLessThan(500);
  });

  test('applyEdit: a 1 MB file where nothing matches, so every mode and the hint are tried', () => {
    const line = '    const total = items.reduce((sum, item) => sum + item.price, 0);\n';
    const file = line.repeat(Math.ceil((1024 * 1024) / line.length));
    let result = applyEdit(file, 'const totals = nothing_like_this();\nreturn totals;', 'x');
    const ms = fastest(() => {
      result = applyEdit(file, 'const totals = nothing_like_this();\nreturn totals;', 'x');
    });
    expect(result).toMatchObject({ ok: false, code: 'not_found', hint: { line: 1 } });
    expect(ms).toBeLessThan(2000);
  });

  test('estimateTokens: 1 MB of text (target: under 30 ms)', () => {
    const ascii = 'The quick brown fox jumps over the lazy dog. '.repeat(Math.ceil((1024 * 1024) / 45));
    const mixed = '値 = "日本語のテキスト" 🚀 plain words\n'.repeat(40000);
    let tokens = 0;
    const ms = fastest(() => {
      tokens = estimateTokens(ascii);
    });
    expect(tokens).toBe(Math.ceil(ascii.length / 4));
    expect(ms).toBeLessThan(300);
    expect(fastest(() => estimateTokens(mixed))).toBeLessThan(300);
  });

  test('SseParser: a 2 MB stream in 512-character pieces', () => {
    const event = `data: {"choices":[{"index":0,"delta":{"content":"${'word '.repeat(20)}"}}]}\n\n`;
    const stream = event.repeat(Math.ceil((2 * 1024 * 1024) / event.length));
    let count = 0;
    const ms = fastest(() => {
      const parser = new SseParser();
      count = 0;
      for (let at = 0; at < stream.length; at += 512) count += parser.feed(stream.slice(at, at + 512)).length;
      count += parser.flush().length;
    });
    expect(count).toBe(stream.length / event.length);
    expect(ms).toBeLessThan(2000);
  });

  test('repairJson: 200 KB of cut-off arguments', () => {
    const content = 'line of code with \\"quotes\\" and \\\\ slashes\\n'.repeat(5000);
    const cut = `{"path": "src/big.ts", "content": "${content}`;
    let repaired = '';
    const ms = fastest(() => {
      repaired = repairJson(cut);
    });
    const value = JSON.parse(repaired) as { path: string; content: string };
    expect(value.path).toBe('src/big.ts');
    expect(value.content.split('\n')).toHaveLength(5001);
    expect(value.content.startsWith('line of code with "quotes" and \\ slashes\n')).toBe(true);
    expect(ms).toBeLessThan(2000);
  });

  test('grepText: 1 MB of text', () => {
    const text = 'function alpha() { return beta(gamma); }\n'.repeat(26000);
    const ms = fastest(() => {
      expect(grepText(text, 'GAMMA', {}, 50)).toHaveLength(50);
      expect(grepText(text, 'not here at all', {}, 50)).toHaveLength(0);
    });
    expect(ms).toBeLessThan(2000);
  });

  test('IgnoreMatcher: 20,000 paths against the default rules', () => {
    const matcher = new IgnoreMatcher([...DEFAULT_IGNORES, '*.log', '!keep.log', '/secret']);
    const paths: string[] = [];
    for (let i = 0; i < 20000; i++) paths.push(`packages/app${i % 40}/src/feature${i % 300}/component${i}.tsx`);
    let ignored = 0;
    const ms = fastest(() => {
      ignored = 0;
      for (const path of paths) if (matcher.ignores(path, false)) ignored++;
    });
    expect(ignored).toBe(0);
    expect(ms).toBeLessThan(5000);
  });
});
