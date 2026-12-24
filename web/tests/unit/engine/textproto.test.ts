import { describe, expect, test } from 'vitest';
import type { ToolSpec } from '../../../src/contracts';
import { TextProtoParser, renderToolCall, renderToolResult, splitThink, textProtoInstructions } from '../../../src/engine/textproto';
import { parseArgs } from '../../../src/engine/toolcalls';
import type { RawToolCall } from '../../../src/engine/toolcalls';
import { chunksOf, lcg, loadVectors, pick } from './helpers';

interface ParseOut {
  feeds: string[];
  text: string;
  calls: RawToolCall[];
}

function parse(chunks: string[]): ParseOut {
  const parser = new TextProtoParser();
  const feeds = chunks.map((chunk) => parser.feed(chunk));
  const end = parser.finish();
  return { feeds, text: end.text, calls: end.calls };
}

function run(fn: string, input: Record<string, unknown>): unknown {
  if (fn === 'parse') return parse(input.chunks as string[]);
  if (fn === 'splitThink') return splitThink(input.text as string);
  if (fn === 'renderToolCall') return renderToolCall(input as { name: string; args: Record<string, unknown> });
  if (fn === 'renderToolResult') return renderToolResult(input.name as string, input.content as string, input.isError as boolean);
  if (fn === 'textProtoInstructions') return textProtoInstructions(input.tools as ToolSpec[]);
  throw new Error(`unknown fn ${fn}`);
}

const vectors = loadVectors('textproto');

describe('textproto vectors', () => {
  for (const c of vectors.cases) {
    test(`${c.fn}: ${c.name}`, () => {
      expect(run(c.fn, c.in)).toEqual(c.out);
    });
  }
});

const OPENERS = ['<tool_call>', '<function='];
const endsWithStartOfTag = (text: string): boolean =>
  OPENERS.some((tag) => {
    for (let n = 1; n < tag.length; n++) {
      if (text.endsWith(tag.slice(0, n))) return true;
    }
    return false;
  });

describe('textproto properties', () => {
  const parseCases = vectors.cases.filter((c) => c.fn === 'parse');

  test('the result does not depend on how the reply was cut into chunks', () => {
    for (const c of parseCases) {
      const whole = (c.in.chunks as string[]).join('');
      const want = c.out as ParseOut;
      for (const sizes of [[1], [2], [3, 1], [7, 2, 5], [11], [1000]]) {
        const got = parse(chunksOf(whole, sizes));
        expect({ text: got.text, calls: got.calls }, `${c.name} with sizes ${sizes.join(',')}`).toEqual({ text: want.text, calls: want.calls });
      }
    }
  });

  test('what feed returns adds up to the start of the final text, and never ends in half an opening tag', () => {
    for (const c of parseCases) {
      const whole = (c.in.chunks as string[]).join('');
      const parser = new TextProtoParser();
      let shown = '';
      for (const ch of whole.split('')) {
        shown += parser.feed(ch);
        expect(endsWithStartOfTag(shown), `${c.name}: shown ${JSON.stringify(shown)}`).toBe(false);
      }
      const end = parser.finish();
      expect(end.text.startsWith(shown)).toBe(true);
    }
  });

  test('text inside a block is never shown', () => {
    const secret = 'SECRET_BODY_42';
    for (const reply of [
      `a<tool_call>{"name":"f","arguments":{"x":"${secret}"}}</tool_call>b`,
      `a<function=f>{"x":"${secret}"}</function>b`,
      `a<tool_call>{"name":"f","arguments":{"x":"${secret}`,
      `a<tool_call>${secret}</tool_call>b`,
    ]) {
      for (const sizes of [[1], [4, 9], [100]]) {
        const got = parse(chunksOf(reply, sizes));
        expect(got.feeds.join('')).not.toContain(secret);
        expect(got.text).not.toContain(secret);
        expect(got.calls).toHaveLength(1);
      }
    }
  });

  test('a rendered call is read back as the same call', () => {
    const rnd = lcg(31);
    const values: unknown[] = ['text', 'say "hi"\n\tdone', '値 🚀', 0, -12.5, true, false, null, [1, 'two', [3]], { deep: { er: ['</tool_call>'] } }, '<tool_call>'];
    for (let round = 0; round < 200; round++) {
      const args: Record<string, unknown> = {};
      const keys = pick(rnd, 5);
      for (let k = 0; k < keys; k++) args[`key${k}`] = values[pick(rnd, values.length - 2)];
      const name = `tool_${round}`;
      const got = parse(chunksOf(`before ${renderToolCall({ name, args })} after`, [1 + pick(rnd, 9)]));
      expect(got.text).toBe('before  after');
      expect(got.calls).toHaveLength(1);
      expect(got.calls[0]!.name).toBe(name);
      expect(parseArgs(got.calls[0]!.arguments)).toEqual({ ok: true, value: args });
    }
  });

  test('splitThink loses nothing: reasoning and text together hold every character outside the tags', () => {
    const rnd = lcg(5);
    const parts = ['<think>', '</think>', 'alpha ', 'β ', '\n', '🤔', 'x'];
    for (let round = 0; round < 300; round++) {
      let text = '';
      const n = pick(rnd, 9);
      for (let i = 0; i < n; i++) text += parts[pick(rnd, parts.length)]!;
      const got = splitThink(text);
      expect(got.text).not.toContain('<think>');
      const plain = (s: string): string => s.split('<think>').join('').split('</think>').join('').replace(/\s+/g, '');
      expect(plain(got.reasoning + got.text).length).toBe(plain(text).length);
    }
  });

  test('renderToolResult marks errors', () => {
    expect(renderToolResult('f', 'x')).toBe(renderToolResult('f', 'x', false));
    expect(renderToolResult('f', 'x', true)).toContain('error="true"');
  });
});
