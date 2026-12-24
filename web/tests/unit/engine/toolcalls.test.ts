import { describe, expect, test } from 'vitest';
import { SseParser } from '../../../src/engine/sse';
import { ToolCallAssembler, parseArgs, repairJson } from '../../../src/engine/toolcalls';
import type { RawToolCall } from '../../../src/engine/toolcalls';
import { chunksOf, fixture, loadVectors } from './helpers';

/** Feeds a recorded stream to the SSE parser in the given pieces and assembles the tool calls it carries. */
function assembleStream(pieces: string[]): RawToolCall[] {
  const sse = new SseParser();
  const assembler = new ToolCallAssembler();
  const events = [];
  for (const piece of pieces) events.push(...sse.feed(piece));
  events.push(...sse.flush());
  for (const event of events) {
    if (event.data === '[DONE]') continue;
    const chunk = JSON.parse(event.data) as { choices: { delta?: { tool_calls?: unknown } }[] };
    const choice = chunk.choices[0];
    if (choice?.delta !== undefined) assembler.add(choice.delta.tool_calls);
  }
  return assembler.finish();
}

function run(fn: string, input: Record<string, unknown>): unknown {
  if (fn === 'assemble') {
    const assembler = new ToolCallAssembler();
    for (const chunk of input.chunks as unknown[]) assembler.add(chunk);
    return assembler.finish();
  }
  if (fn === 'assembleFixture') return assembleStream([fixture(input.fixture as string)]);
  if (fn === 'parseArgs') return parseArgs(input.raw as string);
  if (fn === 'repairJson') return { text: repairJson(input.text as string) };
  throw new Error(`unknown fn ${fn}`);
}

describe('toolcalls vectors', () => {
  for (const c of loadVectors('toolcalls').cases) {
    test(`${c.fn}: ${c.name}`, () => {
      expect(run(c.fn, c.in)).toEqual(c.out);
    });
  }
});

describe('tool calls from the recorded streams', () => {
  for (const c of loadVectors('toolcalls').cases.filter((v) => v.fn === 'assembleFixture')) {
    const text = fixture(c.in.fixture as string);
    test(`${c.in.fixture as string}: one character at a time`, () => {
      expect(assembleStream(text.split(''))).toEqual(c.out);
    });
    test(`${c.in.fixture as string}: uneven pieces`, () => {
      for (const sizes of [[1, 7, 3], [13], [64, 1], [5, 250, 2, 31]]) {
        expect(assembleStream(chunksOf(text, sizes))).toEqual(c.out);
      }
    });
  }

  test('finish can be called twice and gives the same calls', () => {
    const assembler = new ToolCallAssembler();
    assembler.add([{ index: 0, id: 'a', function: { name: 'f', arguments: '{}' } }]);
    expect(assembler.finish()).toEqual(assembler.finish());
  });
});

const DOCUMENTS = [
  '{"path":"src/app.ts","content":"line one\\nline \\"two\\"\\t\\\\ end","overwrite":true}',
  '{ "a" : { "b" : [ 1 , 2.5 , -3e2 , 0.25E-3 , true , false , null ] } , "c" : "" , "d" : [ ] , "e" : { } }',
  '{"text":"héllo 🚀 値 \\u00e9 \\ud83d\\ude00","n":-0,"list":[[1,[2,[3]]],{"k":"v"}],"t":true,"f":false,"z":null}',
  '{\n  "name": "write_file",\n  "arguments": {\n    "path": "a/b.txt",\n    "content": "x = {\\"k\\": [1, 2]}\\n"\n  }\n}',
  '{"old_string":"if (a) {\\n\\treturn [1, 2];\\n}","new_string":"","replace_all":false,"count":12345.678e+9}',
];

const isPlainObject = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);

describe('repairJson properties', () => {
  test('valid JSON keeps its meaning', () => {
    for (const doc of DOCUMENTS) expect(JSON.parse(repairJson(doc))).toEqual(JSON.parse(doc));
  });

  test('a document cut at any position is repaired into an object', () => {
    let cuts = 0;
    for (const doc of DOCUMENTS) {
      expect(isPlainObject(JSON.parse(doc))).toBe(true);
      for (let cut = 1; cut < doc.length; cut++) {
        const head = doc.slice(0, cut);
        let value: unknown;
        try {
          value = JSON.parse(repairJson(head));
        } catch {
          throw new Error(`repairJson gave unparseable text for the cut at ${cut}: ${JSON.stringify(head)} -> ${JSON.stringify(repairJson(head))}`);
        }
        expect(isPlainObject(value), `cut at ${cut}: ${head}`).toBe(true);
        cuts++;
      }
    }
    expect(cuts).toBeGreaterThan(500);
  });

  test('parseArgs accepts a document cut at any position, also at 0', () => {
    for (const doc of DOCUMENTS) {
      for (let cut = 0; cut <= doc.length; cut++) {
        const result = parseArgs(doc.slice(0, cut));
        expect(result.ok, `cut at ${cut}: ${doc.slice(0, cut)}`).toBe(true);
      }
      expect(parseArgs(doc)).toEqual({ ok: true, value: JSON.parse(doc) });
    }
  });

  test('a cut never invents or reorders keys', () => {
    for (const doc of DOCUMENTS) {
      const fullKeys = Object.keys(JSON.parse(doc) as Record<string, unknown>);
      for (let cut = 1; cut < doc.length; cut++) {
        const keys = Object.keys(JSON.parse(repairJson(doc.slice(0, cut))) as Record<string, unknown>);
        // every key but the last one is whole; the last one may be a cut-off name
        expect(keys.slice(0, -1)).toEqual(fullKeys.slice(0, Math.max(0, keys.length - 1)));
        if (keys.length > 0) expect(fullKeys[keys.length - 1]!.startsWith(keys[keys.length - 1]!)).toBe(true);
      }
    }
  });

  test('text that ends inside a string never loses what came before', () => {
    const doc = '{"content":"abcdefghij"}';
    for (let cut = 12; cut < doc.length - 2; cut++) {
      const value = JSON.parse(repairJson(doc.slice(0, cut))) as { content: string };
      expect(value.content).toBe('abcdefghij'.slice(0, cut - 12));
    }
  });
});
