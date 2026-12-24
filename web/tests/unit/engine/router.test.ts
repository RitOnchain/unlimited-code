import { describe, expect, test } from 'vitest';
import type { ErrorClass, PickResult, RouteInfo, Usage } from '../../../src/contracts';
import { Router, providerOf } from '../../../src/engine/router';
import type { PickNeed, RouterSnapshot } from '../../../src/engine/router';
import { lcg, loadVectors, pick } from './helpers';

type Step =
  | { op: 'setRoutes'; routes: RouteInfo[] }
  | { op: 'advance'; ms: number }
  | { op: 'pick'; need: PickNeed }
  | { op: 'reportSuccess'; key: string; usage: Usage }
  | { op: 'reportFailure'; key: string; cls: ErrorClass; retryAfterMs?: number }
  | { op: 'resetProvider'; provider: string }
  | { op: 'usage' }
  | { op: 'snapshot' }
  | { op: 'restoreCopy' };

const brief = (p: PickResult): unknown => {
  if (p.kind === 'none') return { kind: 'none', reason: p.reason };
  if (p.kind === 'go') return { kind: 'go', key: p.route.key };
  return { kind: 'wait', key: p.route.key, waitMs: p.waitMs };
};

/** Runs the steps of one scenario and returns what each step gave back (null when it gives nothing back). */
function scenario(start: number, steps: Step[]): unknown[] {
  let now = start;
  let routes: RouteInfo[] = [];
  let router = new Router(() => now);
  const out: unknown[] = [];
  for (const s of steps) {
    let result: unknown = null;
    if (s.op === 'setRoutes') {
      routes = s.routes;
      router.setRoutes(routes);
    } else if (s.op === 'advance') {
      now += s.ms;
    } else if (s.op === 'pick') {
      result = brief(router.pick(s.need));
    } else if (s.op === 'reportSuccess') {
      router.reportSuccess(s.key, s.usage);
    } else if (s.op === 'reportFailure') {
      result = router.reportFailure(s.key, s.cls, s.retryAfterMs);
    } else if (s.op === 'resetProvider') {
      router.resetProvider(s.provider);
    } else if (s.op === 'usage') {
      result = router.usage();
    } else if (s.op === 'snapshot') {
      result = router.snapshot();
    } else {
      // a new router takes over from a snapshot that went through JSON, as it does after a page reload
      const before = router.snapshot();
      const next = new Router(() => now);
      next.setRoutes(routes);
      next.restore(JSON.parse(JSON.stringify(before)) as RouterSnapshot);
      result = JSON.stringify(next.snapshot()) === JSON.stringify(before);
      router = next;
    }
    out.push(result);
  }
  return out;
}

describe('router vectors', () => {
  for (const c of loadVectors('router').cases) {
    test(c.name, () => {
      const input = c.in as unknown as { now: number; steps: Step[] };
      const got = scenario(input.now, input.steps);
      const want = c.out as unknown[];
      expect(got.length).toBe(want.length);
      for (let i = 0; i < want.length; i++) {
        expect(got[i], `step ${i}: ${JSON.stringify(input.steps[i]).slice(0, 160)}`).toEqual(want[i]);
      }
    });
  }
});

const route = (provider: string, model: string, over: Partial<RouteInfo> = {}): RouteInfo => ({
  provider,
  model,
  key: `${provider}::${model}`,
  providerName: provider,
  modelName: model,
  rank: 50,
  context: 0,
  maxOutput: 4096,
  tools: 'native',
  limits: {},
  ready: true,
  trains: false,
  ...over,
});

const T0 = 1_728_036_000_000;
const CLASSES: ErrorClass[] = ['rate_short', 'rate_long', 'auth', 'payment', 'model_gone', 'context', 'overloaded', 'server', 'network', 'bad_request', 'filtered', 'aborted'];

describe('router properties', () => {
  test('what a provider has used never grows past 5,000 entries', () => {
    let now = T0;
    const router = new Router(() => now);
    router.setRoutes([route('p', 'm')]);
    for (let i = 0; i < 5200; i++) {
      now += 1;
      if (i % 2 === 0) router.reportSuccess('p::m', { input: 1, output: 1 });
      else router.reportFailure('p::m', 'bad_request');
    }
    const snap = router.snapshot();
    expect(snap.providers.p!.times.length).toBe(5000);
    expect(snap.providers.p!.tokens.length).toBeLessThanOrEqual(5000);
    expect(router.usage()[0]!.day).toBe(5000);
    now += 24 * 3600 * 1000;
    expect(router.usage()[0]!.day).toBe(0);
    expect(router.snapshot().providers.p!.times).toEqual([]);
  });

  test('a snapshot is plain JSON', () => {
    let now = T0;
    const router = new Router(() => now);
    router.setRoutes([route('p', 'm'), route('q', 'n')]);
    router.reportSuccess('p::m', { input: 5, output: 7 });
    now += 10;
    router.reportFailure('q::n', 'rate_long', 5000);
    const snap = router.snapshot();
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
    // changing the snapshot afterwards does not reach into the router
    snap.providers.p!.times.push(1);
    expect(router.snapshot().providers.p!.times).toEqual([T0]);
  });

  test('restore skips what does not look right and never throws', () => {
    const now = T0;
    const fresh = (): Router => {
      const r = new Router(() => now);
      r.setRoutes([route('p', 'm')]);
      return r;
    };
    const bad: unknown[] = [null, 7, 'x', {}, { v: 2, routes: {}, providers: {} }, { v: 1 }, { v: 1, routes: { 'p::m': { cooldownUntil: 'soon', fails: 1 } }, providers: { p: { cooldownUntil: 0, times: 'no', tokens: [] } } }];
    for (const junk of bad) {
      const r = fresh();
      expect(() => r.restore(junk as RouterSnapshot)).not.toThrow();
      expect(r.pick({ inputTokens: 1 }).kind).toBe('go');
    }
    const r = fresh();
    r.restore({ v: 1, routes: { 'p::m': { cooldownUntil: now + 5000, fails: 2 } }, providers: { p: { cooldownUntil: 0, times: [now, 'x' as unknown as number], tokens: [[now, 9], [1] as unknown as [number, number]] } } });
    expect(r.pick({ inputTokens: 1 })).toMatchObject({ kind: 'wait', waitMs: 5000 });
    expect(r.usage()[0]).toMatchObject({ day: 1, tokensDay: 9 });
  });

  test('a restored copy answers every later step the same way as the original', () => {
    const rnd = lcg(424242);
    for (let round = 0; round < 40; round++) {
      let now = T0;
      const routes = [route('p1', 'a', { rank: 90, limits: { rpm: 3, tpm: 4000 } }), route('p1', 'b', { rank: 60 }), route('p2', 'c', { rank: 70, limits: { rph: 5 } }), route('p3', 'd', { rank: 80, context: 16000 })];
      const original = new Router(() => now);
      original.setRoutes(routes);
      let copy: Router | null = null;
      for (let step = 0; step < 120; step++) {
        if (step === 60) {
          copy = new Router(() => now);
          copy.setRoutes(routes);
          copy.restore(JSON.parse(JSON.stringify(original.snapshot())) as RouterSnapshot);
        }
        const targets = copy === null ? [original] : [original, copy];
        const key = routes[pick(rnd, routes.length)]!.key;
        const kind = pick(rnd, 5);
        const cls = CLASSES[pick(rnd, CLASSES.length)]!;
        const retry = rnd() < 0.3 ? 1000 * (1 + pick(rnd, 90)) : undefined;
        const tokens = pick(rnd, 3000);
        const reset = rnd() < 0.2;
        now += pick(rnd, 20000);
        const results = targets.map((r) => {
          if (kind === 0) return r.reportFailure(key, cls, retry);
          if (kind === 1) {
            r.reportSuccess(key, { input: tokens, output: 10 });
            return null;
          }
          if (kind === 2 && reset) {
            r.resetProvider(providerOf(key));
            return null;
          }
          return [brief(r.pick({ inputTokens: tokens, current: key })), r.usage()];
        });
        if (results.length === 2) expect(results[1]).toEqual(results[0]);
      }
      expect(copy!.snapshot()).toEqual(original.snapshot());
    }
  });

  test('pick only ever gives a ready route that is not excluded and has room, and go means free now', () => {
    const rnd = lcg(99);
    let now = T0;
    const routes = [route('p1', 'a', { rank: 90, context: 8000, limits: { rpm: 2 } }), route('p1', 'b', { rank: 60, ready: false }), route('p2', 'c', { rank: 70, context: 32000 }), route('p3', 'd', { rank: 80 })];
    const router = new Router(() => now);
    router.setRoutes(routes);
    for (let step = 0; step < 2000; step++) {
      now += pick(rnd, 30000);
      const key = routes[pick(rnd, routes.length)]!.key;
      if (rnd() < 0.4) router.reportFailure(key, CLASSES[pick(rnd, CLASSES.length)]!);
      else if (rnd() < 0.3) router.reportSuccess(key, { input: 10, output: 10 });
      const inputTokens = pick(rnd, 40000);
      const exclude = rnd() < 0.3 ? [routes[pick(rnd, routes.length)]!.key] : [];
      const got = router.pick({ inputTokens, exclude });
      if (got.kind === 'none') continue;
      expect(got.route.ready).toBe(true);
      expect(exclude).not.toContain(got.route.key);
      expect(got.route.context === 0 || got.route.context >= inputTokens + 1024).toBe(true);
      if (got.kind === 'wait') {
        expect(got.waitMs).toBeGreaterThanOrEqual(250);
        // after the wait the same request can go, on this route or a better one
        const before = now;
        now += got.waitMs;
        expect(router.pick({ inputTokens, exclude }).kind).toBe('go');
        now = before;
      }
    }
  });

  test('providerOf reads the provider from a route key', () => {
    expect(providerOf('groq::llama-3.3-70b')).toBe('groq');
    expect(providerOf('openrouter::meta/llama::free')).toBe('openrouter');
    expect(providerOf('plain')).toBe('plain');
  });
});
