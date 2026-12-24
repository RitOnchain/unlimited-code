import { describe, expect, test } from 'vitest';
import { SseParser } from '../../../src/engine/sse';
import type { SseEvent } from '../../../src/engine/sse';
import { chunksOf, fixture, lcg, loadVectors, pick } from './helpers';

function parse(chunks: string[], flush = true): SseEvent[] {
  const parser = new SseParser();
  const events: SseEvent[] = [];
  for (const chunk of chunks) events.push(...parser.feed(chunk));
  if (flush) events.push(...parser.flush());
  return events;
}

const vectors = loadVectors('sse');
const FIXTURES = vectors.cases.filter((c) => c.fn === 'fixture');
const events = (out: unknown): SseEvent[] => (out as { events: SseEvent[] }).events;

describe('sse vectors', () => {
  for (const c of vectors.cases) {
    test(`${c.fn}: ${c.name}`, () => {
      if (c.fn === 'fixture') expect(parse([fixture(c.in.fixture as string)])).toEqual(events(c.out));
      else expect(parse(c.in.chunks as string[], c.fn === 'parse')).toEqual(events(c.out));
    });
  }
});

describe('sse: the recorded streams cut in every way', () => {
  for (const c of FIXTURES) {
    const name = c.in.fixture as string;
    const text = fixture(name);
    const want = events(c.out);

    test(`${name}: one character at a time`, () => {
      expect(parse(text.split(''))).toEqual(want);
    });

    test(`${name}: cut in two at every position`, () => {
      for (let cut = 0; cut <= text.length; cut++) {
        const got = parse([text.slice(0, cut), text.slice(cut)]);
        if (got.length !== want.length || JSON.stringify(got) !== JSON.stringify(want)) {
          throw new Error(`cut at ${cut} gave ${got.length} events, want ${want.length}`);
        }
      }
    });

    test(`${name}: fixed uneven chunk sizes`, () => {
      for (const sizes of [[1, 2, 3], [7], [16, 1], [3, 1, 4, 1, 5, 9, 2, 6], [64, 5, 300, 1], [1024], [4096]]) {
        expect(parse(chunksOf(text, sizes)), `sizes ${sizes.join(',')}`).toEqual(want);
      }
    });

    test(`${name}: seeded random chunk sizes`, () => {
      const rnd = lcg(name.length * 7919);
      for (let round = 0; round < 60; round++) {
        const sizes: number[] = [];
        for (let i = 0; i < 12; i++) sizes.push(1 + pick(rnd, round % 2 === 0 ? 12 : 200));
        expect(parse(chunksOf(text, sizes))).toEqual(want);
      }
    });

    test(`${name}: the same stream with CRLF and with CR line ends`, () => {
      for (const eol of ['\r\n', '\r']) {
        const other = text.split('\n').join(eol);
        expect(parse([other])).toEqual(want);
        expect(parse(other.split(''))).toEqual(want);
        expect(parse(chunksOf(other, [5, 1, 9]))).toEqual(want);
        for (let cut = 0; cut <= other.length; cut += 3) expect(parse([other.slice(0, cut), other.slice(cut)]).length).toBe(want.length);
      }
    });

    test(`${name}: every event but the end marker is JSON`, () => {
      expect(want[want.length - 1]).toEqual({ event: 'message', data: '[DONE]' });
      for (const event of want.slice(0, -1)) {
        expect(event.event).toBe('message');
        expect(() => JSON.parse(event.data) as unknown).not.toThrow();
      }
    });
  }
});

describe('sse properties', () => {
  test('every vector gives the same events however it is cut', () => {
    for (const c of vectors.cases.filter((v) => v.fn === 'parse')) {
      const whole = (c.in.chunks as string[]).join('');
      const want = events(c.out);
      expect(parse(whole.split('')), `${c.name}: by character`).toEqual(want);
      for (let cut = 0; cut <= whole.length; cut++) {
        expect(parse([whole.slice(0, cut), whole.slice(cut)]), `${c.name}: cut at ${cut}`).toEqual(want);
      }
    }
  });

  test('a parser can be used again after flush', () => {
    const parser = new SseParser();
    expect([...parser.feed('event: a\ndata: 1'), ...parser.flush()]).toEqual([{ event: 'a', data: '1' }]);
    expect([...parser.feed('data: 2\n\n'), ...parser.flush()]).toEqual([{ event: 'message', data: '2' }]);
    expect(parser.flush()).toEqual([]);
  });

  test('a very long line fed in small pieces comes out whole', () => {
    const payload = 'x'.repeat(200_000);
    const got = parse(chunksOf(`data: ${payload}\n\n`, [997]));
    expect(got).toHaveLength(1);
    expect(got[0]!.data.length).toBe(payload.length);
  });
});
