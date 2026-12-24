import { describe, expect, test } from 'vitest';
import type { ErrorClass } from '../../../src/contracts';
import { classifyError, mentionsNoTools } from '../../../src/engine/classify';
import type { ErrorFacts } from '../../../src/engine/classify';
import { fixture, loadVectors } from './helpers';

describe('classify vectors', () => {
  for (const c of loadVectors('classify').cases) {
    test(`${c.fn}: ${c.name}`, () => {
      if (c.fn === 'classifyError') expect(classifyError(c.in as ErrorFacts)).toEqual(c.out);
      else expect(mentionsNoTools(c.in.body as string)).toBe(c.out);
    });
  }
});

interface Recorded {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  network?: boolean;
  expect: ErrorClass;
}

describe('classify: every recorded error reply', () => {
  const recorded = JSON.parse(fixture('errors.json')) as Record<string, Recorded>;
  const facts = (r: Recorded): ErrorFacts => {
    const out: ErrorFacts = {};
    if (r.status !== undefined) out.status = r.status;
    if (r.body !== undefined) out.body = r.body;
    if (r.network !== undefined) out.network = r.network;
    const retry = r.headers?.['retry-after'];
    if (retry !== undefined) out.retryAfterSec = Number(retry);
    return out;
  };

  test('the file has the replies we expect', () => {
    expect(Object.keys(recorded).length).toBeGreaterThanOrEqual(12);
  });

  for (const [name, r] of Object.entries(recorded)) {
    test(`${name} is ${r.expect}`, () => {
      const got = classifyError(facts(r));
      expect(got.cls).toBe(r.expect);
      const retry = r.headers?.['retry-after'];
      if (retry === undefined) expect(got.retryAfterMs).toBeUndefined();
      else expect(got.retryAfterMs).toBe(Number(retry) * 1000);
    });
  }

  test('only the "no tools" reply asks for the text tool protocol', () => {
    for (const [name, r] of Object.entries(recorded)) {
      expect(mentionsNoTools(r.body ?? ''), name).toBe(name === 'no_tools');
    }
  });

  test('the same reply without its retry-after header: the long OVH rest becomes a short one', () => {
    const r = recorded.ovh_anonymous_cap!;
    expect(classifyError({ status: r.status, body: r.body }).cls).toBe('rate_short');
  });
});

describe('classify properties', () => {
  const ALL: ErrorClass[] = ['rate_short', 'rate_long', 'auth', 'payment', 'model_gone', 'context', 'overloaded', 'server', 'network', 'bad_request', 'filtered'];

  test('every status from 0 to 699 gives a known class and never "aborted"', () => {
    for (let status = 0; status < 700; status++) {
      const got = classifyError({ status, body: '' });
      expect(ALL).toContain(got.cls);
      if (status >= 500 && status <= 599) expect(['server', 'overloaded']).toContain(got.cls);
    }
  });

  test('the body is matched in any letter case', () => {
    for (const c of loadVectors('classify').cases.filter((v) => v.fn === 'classifyError' && typeof v.in.body === 'string')) {
      const input = c.in as ErrorFacts;
      expect(classifyError({ ...input, body: input.body!.toUpperCase() })).toEqual(c.out);
    }
  });
});
