import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import type { ProviderDef, RouteRef, StreamEvent } from '../contracts';
import { ProviderError, routeKey } from '../contracts';
import { startMock, type MockServer } from '../../tests/mock-llm.mjs';
import { baseCatalog, customProvider, rankOf } from './catalog';
import type { ProxyRequest } from './client';
import { MODELS_STORAGE_KEY, MODELS_TTL_MS } from './discover';
import type { FetchFn } from './http';
import { CAPS_STORAGE_KEY, createHub, ROUTER_STORAGE_KEY, type Hub, type HubDeps } from './hub';
import { KeyError, KEYS_STORAGE_KEY, type KeyStorage } from './keys';

const SECRET = 'sk-test-SECRET-0123456789abcdef';
const KILO = 'kilo-ai-gateway';
const KILO_BASE = 'https://ai-gateway.kilo.ai/api/v1';
const GROQ_BASE = 'https://api.groq.com/openai/v1';
const DAY = 24 * 60 * 60 * 1000;

function memoryStorage(): KeyStorage & { data: Map<string, string>; writes: string[] } {
  const data = new Map<string, string>();
  const writes: string[] = [];
  return {
    data,
    writes,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      writes.push(key);
      data.set(key, String(value));
    },
    removeItem: (key) => void data.delete(key),
  };
}

interface Call {
  url: string;
  method: string;
  auth: string | null;
  body: string;
}

/** A stand-in for the network: replies are chosen by the start of the URL; anything else is "no answer". */
function fakeNet(): { fetchFn: FetchFn; calls: Call[]; on(prefix: string, reply: (call: Call) => Response | Promise<Response>): void } {
  const calls: Call[] = [];
  const routes: { prefix: string; reply: (call: Call) => Response | Promise<Response> }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    const call: Call = { url, method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('authorization'), body: typeof init?.body === 'string' ? init.body : '' };
    calls.push(call);
    const route = routes.find((r) => url.startsWith(r.prefix));
    if (!route) throw new TypeError('fetch failed');
    return route.reply(call);
  };
  return { fetchFn, calls, on: (prefix, reply) => void routes.unshift({ prefix, reply }) };
}

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const answer = (text: string): Response =>
  new Response(`data: ${JSON.stringify({ model: 'm', choices: [{ delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });

const hubs: Hub[] = [];
function makeHub(deps: Partial<HubDeps> = {}): Hub {
  const hub = createHub({ storage: memoryStorage(), fetch: fakeNet().fetchFn, ...deps });
  hubs.push(hub);
  return hub;
}
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.dispose();
});

const stateOf = (hub: Hub, id: string): { hasKey: boolean; enabled: boolean; ready: boolean; def: ProviderDef } => {
  const state = hub.providers().find((p) => p.def.id === id);
  if (!state) throw new Error(`${id} is not a provider`);
  return state;
};
const go = (hub: Hub, need: Partial<Parameters<Hub['pick']>[0]> = {}): string => {
  const picked = hub.pick({ inputTokens: 1000, ...need });
  return picked.kind === 'go' ? picked.route.key : picked.kind;
};
const failed = (route: RouteRef, cls: ProviderError['cls'], init: { status?: number; retryAfterMs?: number; detail?: string } = {}): ProviderError => new ProviderError(cls, route, init);
const ref = (key: string): RouteRef => {
  const at = key.indexOf('::');
  return { provider: key.slice(0, at), model: key.slice(at + 2) };
};
/** A provider's route keys in the order the hub uses them. Ranks change as models are measured, so tests ask for the order. */
const routesOf = (hub: Hub, provider: string): string[] => hub.routes().filter((r) => r.provider === provider).map((r) => r.key);
const nth = (keys: string[], i: number): string => {
  const key = keys[i];
  if (key === undefined) throw new Error(`no route number ${i}`);
  return key;
};

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/* ────────────────────────────── which providers are ready ────────────────────────────── */

describe('ready', () => {
  test('a new visitor: only the provider that needs no key', () => {
    const hub = makeHub();
    expect(stateOf(hub, KILO)).toMatchObject({ ready: true, hasKey: false, enabled: true });
    // answers without a key, but only once a month: not for automatic use
    expect(stateOf(hub, 'ovh-ai-endpoints').ready).toBe(false);
    // needs no key, but does not answer web pages
    expect(stateOf(hub, 'blockrun').ready).toBe(false);
    expect(stateOf(hub, 'groq').ready).toBe(false);
    expect(stateOf(hub, 'ollama').ready).toBe(false);
    expect(stateOf(hub, 'lmstudio').ready).toBe(false);
    expect(hub.providers().filter((p) => p.ready).map((p) => p.def.id)).toEqual([KILO]);
  });

  test('a saved key makes a provider ready, and removing it undoes that', () => {
    const hub = makeHub();
    hub.setKey('groq', `  ${SECRET} `);
    expect(stateOf(hub, 'groq')).toMatchObject({ ready: true, hasKey: true });
    hub.setKey('ovh-ai-endpoints', SECRET);
    expect(stateOf(hub, 'ovh-ai-endpoints').ready).toBe(true);
    hub.clearKey('groq');
    expect(stateOf(hub, 'groq')).toMatchObject({ ready: false, hasKey: false });
  });

  test('a provider that refuses web pages needs the bridge, with or without a key', () => {
    const hub = makeHub();
    hub.setKey('nvidia-nim', SECRET);
    expect(stateOf(hub, 'nvidia-nim')).toMatchObject({ ready: false, hasKey: true });
    const proxy = async (): Promise<Response> => answer('x');
    hub.setBridgeProxy(proxy);
    expect(stateOf(hub, 'nvidia-nim').ready).toBe(true);
    expect(stateOf(hub, 'blockrun').ready).toBe(true);
    hub.setBridgeProxy(proxy, ['blockrun.ai']);
    expect(stateOf(hub, 'nvidia-nim').ready).toBe(false);
    expect(stateOf(hub, 'blockrun').ready).toBe(true);
    hub.setBridgeProxy(null);
    expect(stateOf(hub, 'blockrun').ready).toBe(false);
  });

  test('a provider that is switched off is not ready', () => {
    const hub = makeHub({ getSettings: () => ({ disabledProviders: [KILO], customProviders: [] }) });
    expect(stateOf(hub, KILO)).toMatchObject({ ready: false, enabled: false });
    expect(hub.pick({ inputTokens: 100 })).toEqual({ kind: 'none', reason: 'No model is set up. Add a free key or start a local model.' });
    hub.setEnabled([]);
    expect(stateOf(hub, KILO).ready).toBe(true);
    hub.setEnabled(['groq', KILO]);
    expect(stateOf(hub, KILO).enabled).toBe(false);
  });

  test('a local server is ready only once it was found running', async () => {
    const net = fakeNet();
    net.on('http://localhost:11434/api/tags', () => json({ models: [{ name: 'qwen3-coder:30b', model: 'qwen3-coder:30b' }, { name: 'nomic-embed-text', model: 'nomic-embed-text' }] }));
    const hub = makeHub({ fetch: net.fetchFn });
    expect(net.calls).toHaveLength(0);
    expect(await hub.detectLocal()).toEqual(['ollama']);
    expect(stateOf(hub, 'ollama').ready).toBe(true);
    expect(stateOf(hub, 'ollama').def.models.map((m) => m.id)).toEqual(['qwen3-coder:30b']);
    expect(stateOf(hub, 'lmstudio').ready).toBe(false);
    expect(net.calls.map((c) => c.url).sort()).toEqual(['http://localhost:11434/api/tags', 'http://localhost:1234/v1/models']);
    expect(hub.routes().find((r) => r.provider === 'ollama')).toMatchObject({ key: 'ollama::qwen3-coder:30b', ready: true, rank: 76, trains: false, limits: {} });
    hub.setEnabled([KILO]);
    expect(go(hub)).toBe('ollama::qwen3-coder:30b');
  });

  test('a local server that went away is no longer ready', async () => {
    const net = fakeNet();
    let up = true;
    net.on('http://localhost:1234/v1/models', () => {
      if (!up) throw new TypeError('fetch failed');
      return json({ data: [{ id: 'local-model' }] });
    });
    const hub = makeHub({ fetch: net.fetchFn });
    expect(await hub.detectLocal()).toEqual(['lmstudio']);
    up = false;
    expect(await hub.detectLocal()).toEqual([]);
    expect(stateOf(hub, 'lmstudio')).toMatchObject({ ready: false });
    expect(hub.routes().some((r) => r.provider === 'lmstudio')).toBe(false);
  });

  test('looking for local servers gives up after two seconds', async () => {
    const hang: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const hub = makeHub({ fetch: hang });
    const started = Date.now();
    expect(await hub.detectLocal()).toEqual([]);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(1900);
    expect(took).toBeLessThan(3500);
  });

  test('what the hub hands out never holds a key', () => {
    const storage = memoryStorage();
    const hub = makeHub({ storage });
    hub.setKey('groq', SECRET);
    const handedOut = JSON.stringify([hub.providers(), hub.routes(), hub.usage(), hub.pick({ inputTokens: 10 })]);
    expect(handedOut).not.toContain(SECRET);
    expect(storage.data.get(CAPS_STORAGE_KEY) ?? '').not.toContain(SECRET);
    expect(storage.data.get(ROUTER_STORAGE_KEY) ?? '').not.toContain(SECRET);
    expect(storage.data.get(KEYS_STORAGE_KEY)).toContain(SECRET);
  });
});

/* ────────────────────────────── routes and the order they are used in ────────────────────────────── */

describe('routes', () => {
  test('every route is listed, ready ones first, best rank first', () => {
    const hub = makeHub();
    const routes = hub.routes();
    expect(routes.length).toBeGreaterThan(300);
    const firstNotReady = routes.findIndex((r) => !r.ready);
    expect(routes.slice(0, firstNotReady).every((r) => r.provider === KILO)).toBe(true);
    expect(routes.slice(firstNotReady).every((r) => !r.ready)).toBe(true);
    const ranks = routes.slice(0, firstNotReady).map((r) => r.rank);
    expect(ranks).toEqual([...ranks].sort((a, b) => b - a));
    const kilo = baseCatalog().find((p) => p.id === KILO);
    const best = kilo?.models[0];
    if (!kilo || !best) throw new Error('kilo is missing');
    expect(routes[0]).toEqual({
      provider: KILO,
      model: best.id,
      key: `${KILO}::${best.id}`,
      providerName: 'Kilo AI Gateway',
      modelName: best.name,
      rank: best.rank,
      context: best.context,
      maxOutput: 0,
      tools: 'unknown',
      limits: { rph: 200 },
      ready: true,
      trains: true,
    });
  });

  test('failover: the best free route, then the next when it rests', () => {
    const hub = makeHub();
    const order = routesOf(hub, KILO);
    expect(order.length).toBeGreaterThan(5);
    const first = go(hub);
    expect(first).toBe(nth(order, 0));
    expect(hub.reportFailure(ref(first), failed(ref(first), 'overloaded', { status: 503 }))).toBe(10_000);
    const second = go(hub);
    expect(second).toBe(nth(order, 1));
    hub.reportFailure(ref(second), failed(ref(second), 'server', { status: 500 }));
    const third = go(hub);
    expect(third).toBe(nth(order, 2));
    expect(go(hub, { exclude: [third] })).toBe(nth(order, 3));
    // the route in use is kept while it is free, and a pinned one is the only one considered
    const worst = nth(order, order.length - 1);
    expect(go(hub, { current: worst })).toBe(worst);
    expect(go(hub, { pinned: nth(order, 5) })).toBe(nth(order, 5));
  });

  test('a key adds its provider to the rotation, and time brings a resting route back', () => {
    let now = 1_000_000;
    const hub = makeHub({ now: () => now });
    hub.setKey('groq', SECRET);
    const kilo = routesOf(hub, KILO);
    for (const key of kilo) hub.reportFailure(ref(key), failed(ref(key), 'overloaded'));
    expect(go(hub)).toBe(nth(routesOf(hub, 'groq'), 0));
    hub.setEnabled(['groq']);
    const waiting = hub.pick({ inputTokens: 1000 });
    expect(waiting).toMatchObject({ kind: 'wait', waitMs: 10_000 });
    now += 10_000;
    expect(go(hub)).toBe(nth(kilo, 0));
  });

  test('a success is counted, and shows in the provider view', () => {
    const hub = makeHub();
    const route = ref(go(hub));
    hub.reportSuccess(route, { input: 900, output: 100 });
    hub.reportSuccess(route, { input: 400, output: 100 });
    expect(hub.usage().find((u) => u.provider === KILO)).toMatchObject({ minute: 2, hour: 2, day: 2, tokensDay: 1500, cooldownMs: 0 });
    expect(hub.providers().find((p) => p.def.id === KILO)?.usage).toMatchObject({ minute: 2, tokensDay: 1500 });
  });

  test('a known limit makes the router wait instead of asking', () => {
    let now = 5_000_000;
    const hub = makeHub({ now: () => now });
    hub.setEnabled([KILO]);
    hub.setKey('routeway', SECRET);
    const route = ref(go(hub));
    expect(route.provider).toBe('routeway');
    const perMinute = hub.routes().find((r) => r.provider === 'routeway')?.limits.rpm ?? 0;
    expect(perMinute).toBeGreaterThan(0);
    for (let i = 0; i < perMinute; i++) hub.reportSuccess(route, { input: 10, output: 10 });
    expect(hub.pick({ inputTokens: 100 })).toMatchObject({ kind: 'wait', waitMs: 60_000 });
    now += 60_000;
    expect(go(hub)).toBe(routeKey(route));
  });
});

/* ────────────────────────────── what a failure does ────────────────────────────── */

describe('reportFailure', () => {
  const kiloRoutes = (hub: Hub): string[] => hub.routes().filter((r) => r.provider === KILO).map((r) => r.key);

  test('"sign in to use this model" without a key rests that model, not the provider', () => {
    const hub = makeHub();
    const [first, second] = kiloRoutes(hub);
    if (!first || !second) throw new Error('kilo has no routes');
    const err = failed(ref(first), 'auth', { status: 401, detail: '{"error":{"code":"PAID_MODEL_AUTH_REQUIRED","message":"You need to sign in to use this model."}}' });
    expect(hub.reportFailure(ref(first), err)).toBe(DAY);
    expect(go(hub)).toBe(second);
    expect(hub.usage().find((u) => u.provider === KILO)?.lastError).toBe('model_gone');
  });

  test('with a key, a rejected key rests the whole provider until the key changes', () => {
    const hub = makeHub();
    hub.setKey(KILO, SECRET);
    const [first] = kiloRoutes(hub);
    if (!first) throw new Error('kilo has no routes');
    expect(hub.reportFailure(ref(first), failed(ref(first), 'auth', { status: 401, detail: '{"error":{"message":"Invalid token"}}' }))).toBe(365 * DAY);
    expect(hub.pick({ inputTokens: 100 }).kind).toBe('wait');
    hub.setKey(KILO, 'sk-another-key');
    expect(go(hub)).toBe(first);
  });

  test('a payment error without a key is about the model too', () => {
    const hub = makeHub();
    const [first, second] = kiloRoutes(hub);
    if (!first || !second) throw new Error('kilo has no routes');
    expect(hub.reportFailure(ref(first), failed(ref(first), 'payment', { status: 402 }))).toBe(DAY);
    expect(go(hub)).toBe(second);
  });

  test('a gateway passing on a busy host rests one route, even when a wait is given', () => {
    const upstream = '{"error":{"message":"Provider returned error","code":429,"metadata":{"raw":"prime-intellect/intellect-4:free is temporarily rate-limited upstream. Please retry shortly.","provider_name":"Upstream"}}}';
    const hub = makeHub();
    const [first, second] = kiloRoutes(hub);
    if (!first || !second) throw new Error('kilo has no routes');
    expect(hub.reportFailure(ref(first), failed(ref(first), 'rate_short', { status: 429, retryAfterMs: 30_000, detail: upstream }))).toBe(15_000);
    expect(go(hub)).toBe(second);

    // The gateway's own limit is another matter: with a wait, every route of it rests.
    const own = makeHub();
    expect(own.reportFailure(ref(first), failed(ref(first), 'rate_short', { status: 429, retryAfterMs: 30_000, detail: '{"error":{"message":"Too many requests from this IP."}}' }))).toBe(30_000);
    expect(own.pick({ inputTokens: 100 })).toMatchObject({ kind: 'wait', waitMs: 30_000 });
  });

  test('a long limit passed on by a gateway also stays with its route', () => {
    const hub = makeHub();
    const [first, second] = kiloRoutes(hub);
    if (!first || !second) throw new Error('kilo has no routes');
    hub.reportFailure(ref(first), failed(ref(first), 'rate_long', { status: 429, retryAfterMs: 3_600_000, detail: 'Provider returned error: daily quota of the upstream host' }));
    expect(go(hub)).toBe(second);
  });

  test('a rejected key behind a gateway is the host\'s trouble, not ours', () => {
    const hub = makeHub();
    hub.setKey(KILO, SECRET);
    const [first, second] = kiloRoutes(hub);
    if (!first || !second) throw new Error('kilo has no routes');
    expect(hub.reportFailure(ref(first), failed(ref(first), 'auth', { status: 401, detail: '{"error":{"message":"Provider returned error","code":401}}' }))).toBe(DAY);
    expect(go(hub)).toBe(second);
  });

  test('the recorded Kilo errors, through the real client', async () => {
    const recorded = JSON.parse(readFileSync(fileURLToPath(new URL('../../tests/fixtures/errors.json', import.meta.url)), 'utf8')) as Record<string, { status: number; http?: number; body: string; expect: string }>;
    const expected: Record<string, number> = { kilo_upstream_rate_limit: 15_000, kilo_upstream_not_found: DAY, kilo_stealth_unavailable: 10_000, kilo_error_inside_200: 10_000, kilo_paid_model_no_key: DAY };
    for (const [name, cooldown] of Object.entries(expected)) {
      const entry = recorded[name];
      if (!entry) throw new Error(`${name} is missing`);
      const net = fakeNet();
      net.on(`${KILO_BASE}/chat/completions`, () => new Response(entry.body, { status: entry.http ?? entry.status, headers: { 'content-type': 'application/json' } }));
      const hub = makeHub({ fetch: net.fetchFn });
      const [first, second] = kiloRoutes(hub);
      if (!first || !second) throw new Error('kilo has no routes');
      let thrown: unknown;
      try {
        await collect(hub.client.stream({ route: ref(first), messages: [{ role: 'user', content: 'hi' }], toolMode: 'native' }));
      } catch (err) {
        thrown = err;
      }
      expect(thrown, name).toBeInstanceOf(ProviderError);
      expect((thrown as ProviderError).cls, name).toBe(entry.expect);
      expect(net.calls[0]?.auth, name).toBeNull();
      expect(hub.reportFailure(ref(first), thrown as ProviderError), name).toBe(cooldown);
      // only that one route rests: the gateway's next model is used at once
      expect(go(hub), name).toBe(second);
    }
  });

  test('stopping, a long prompt and a filter do not rest a route', () => {
    const hub = makeHub();
    const first = go(hub);
    for (const cls of ['aborted', 'context', 'filtered'] as const) expect(hub.reportFailure(ref(first), failed(ref(first), cls))).toBe(0);
    expect(go(hub)).toBe(first);
  });

  test('a failure on a route the hub does not know is still taken', () => {
    const hub = makeHub();
    const ghost: RouteRef = { provider: 'nobody', model: 'nothing' };
    expect(hub.reportFailure(ghost, failed(ghost, 'server'))).toBe(10_000);
  });
});

/* ────────────────────────────── what survives a reload ────────────────────────────── */

describe('saved state', () => {
  test('cooldowns and usage survive a new hub on the same storage', () => {
    let now = 2_000_000;
    const storage = memoryStorage();
    const before = makeHub({ storage, now: () => now });
    const first = go(before);
    before.reportFailure(ref(first), failed(ref(first), 'model_gone', { status: 404 }));
    const second = go(before);
    before.reportSuccess(ref(second), { input: 500, output: 50 });
    before.flush();
    before.dispose();

    now += 60_000;
    const after = makeHub({ storage, now: () => now });
    expect(go(after)).toBe(second);
    expect(after.usage().find((u) => u.provider === KILO)).toMatchObject({ hour: 2, tokensDay: 550 });
    expect(after.usage().find((u) => u.provider === KILO)?.lastError).toBeUndefined();
    now += DAY;
    expect(go(makeHub({ storage, now: () => now }))).toBe(first);
  });

  test('writes the router state at most once a second', async () => {
    let now = 3_000_000;
    const storage = memoryStorage();
    const hub = makeHub({ storage, now: () => now });
    const route = ref(go(hub));
    const routerWrites = (): number => storage.writes.filter((k) => k === ROUTER_STORAGE_KEY).length;
    hub.reportSuccess(route, { input: 1, output: 1 });
    expect(routerWrites()).toBe(1);
    for (let i = 0; i < 20; i++) hub.reportSuccess(route, { input: 1, output: 1 });
    now += 400;
    hub.reportFailure(route, failed(route, 'server'));
    expect(routerWrites()).toBe(1);
    hub.flush();
    expect(routerWrites()).toBe(2);
    hub.flush();
    expect(routerWrites()).toBe(2);
    now += 1000;
    hub.reportSuccess(route, { input: 1, output: 1 });
    expect(routerWrites()).toBe(3);
    const saved = JSON.parse(storage.data.get(ROUTER_STORAGE_KEY) ?? '{}') as { v: number; providers: Record<string, { times: number[] }> };
    expect(saved.v).toBe(1);
    expect(saved.providers[KILO]?.times).toHaveLength(23);
  });

  test('a write that was held back happens by itself within a second', async () => {
    const storage = memoryStorage();
    const hub = makeHub({ storage });
    const route = ref(go(hub));
    hub.reportSuccess(route, { input: 1, output: 1 });
    hub.reportSuccess(route, { input: 1, output: 1 });
    const count = (): number => storage.writes.filter((k) => k === ROUTER_STORAGE_KEY).length;
    expect(count()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 1150));
    expect(count()).toBe(2);
  });

  test('the tool protocol a model needs is remembered', () => {
    const storage = memoryStorage();
    const hub = makeHub({ storage });
    const route = ref(nth(routesOf(hub, KILO), 0));
    expect(hub.toolMode(route)).toBe('native');
    hub.setToolMode(route, 'text');
    expect(hub.toolMode(route)).toBe('text');
    expect(hub.toolMode(ref(nth(routesOf(hub, KILO), 1)))).toBe('native');

    const again = makeHub({ storage });
    expect(again.toolMode(route)).toBe('text');
    again.setToolMode(route, 'native');
    expect(makeHub({ storage }).toolMode(route)).toBe('native');
    expect(JSON.parse(storage.data.get(CAPS_STORAGE_KEY) ?? '{}')).toMatchObject({ modes: { [routeKey(route)]: 'native' } });
  });

  test('a model whose live entry says it has no tools starts in the text protocol', async () => {
    const net = fakeNet();
    net.on(`${KILO_BASE}/models`, () =>
      json({
        data: [
          { id: 'with/tools:free', name: 'With tools', isFree: true, context_length: 100000, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'] },
          { id: 'without/tools:free', name: 'Without tools', isFree: true, context_length: 100000, architecture: { output_modalities: ['text'] }, supported_parameters: ['temperature'] },
        ],
      }),
    );
    const hub = makeHub({ fetch: net.fetchFn });
    expect(await hub.refreshModels(KILO)).toEqual({ ok: true, text: 'Found 2 models.' });
    expect(hub.toolMode({ provider: KILO, model: 'with/tools:free' })).toBe('native');
    expect(hub.toolMode({ provider: KILO, model: 'without/tools:free' })).toBe('text');
    hub.setToolMode({ provider: KILO, model: 'without/tools:free' }, 'native');
    expect(hub.toolMode({ provider: KILO, model: 'without/tools:free' })).toBe('native');
  });

  test('damaged storage does not stop the app', () => {
    const storage = memoryStorage();
    for (const key of [ROUTER_STORAGE_KEY, CAPS_STORAGE_KEY, MODELS_STORAGE_KEY, KEYS_STORAGE_KEY]) storage.data.set(key, '{"v":1,"routes":7,"providers":[1,2],');
    const best = nth(routesOf(makeHub(), KILO), 0);
    expect(go(makeHub({ storage }))).toBe(best);
    for (const key of [ROUTER_STORAGE_KEY, CAPS_STORAGE_KEY, MODELS_STORAGE_KEY, KEYS_STORAGE_KEY]) storage.data.set(key, '{"v":1,"routes":{"a":null},"providers":{"b":7},"modes":[],"flags":"x","origins":3}');
    expect(go(makeHub({ storage }))).toBe(best);
    const blocked: KeyStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    const hub = makeHub({ storage: blocked });
    const route = ref(go(hub));
    hub.reportSuccess(route, { input: 1, output: 1 });
    hub.setToolMode(route, 'text');
    expect(hub.toolMode(route)).toBe('text');
    expect(() => hub.eraseAll()).not.toThrow();
  });

  test('eraseAll forgets keys, cooldowns, lists and what was learned', () => {
    const storage = memoryStorage();
    const hub = makeHub({ storage });
    hub.setKey('groq', SECRET);
    const first = go(hub);
    hub.reportFailure(ref(first), failed(ref(first), 'model_gone'));
    hub.reportSuccess(ref(go(hub)), { input: 1, output: 1 });
    hub.setToolMode(ref(first), 'text');
    expect(storage.data.size).toBeGreaterThanOrEqual(3);

    hub.eraseAll();
    expect([...storage.data.keys()]).toEqual([]);
    expect(stateOf(hub, 'groq')).toMatchObject({ hasKey: false, ready: false });
    expect(go(hub)).toBe(first);
    expect(hub.toolMode(ref(first))).toBe('native');
    expect(hub.usage().find((u) => u.provider === KILO)).toMatchObject({ day: 0, tokensDay: 0 });
    hub.flush();
    expect([...storage.data.keys()]).toEqual([]);
  });
});

/* ────────────────────────────── keys ────────────────────────────── */

describe('keys', () => {
  test('a key that cannot be used is refused with a sentence that does not repeat it', () => {
    const hub = makeHub();
    for (const [id, key] of [
      ['groq', 'has a space'],
      ['groq', ''],
      ['groq', 'k'.repeat(600)],
      ['nobody', SECRET],
      ['blockrun', SECRET],
    ] as const) {
      let thrown: unknown;
      try {
        hub.setKey(id, key);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, `${id}`).toBeInstanceOf(KeyError);
      if (key !== '') expect((thrown as KeyError).message).not.toContain(key);
    }
    expect(stateOf(hub, 'groq').hasKey).toBe(false);
  });

  test('the key goes to its own provider and to no other', async () => {
    const net = fakeNet();
    net.on(`${GROQ_BASE}/chat/completions`, () => answer('from groq'));
    net.on(`${KILO_BASE}/chat/completions`, () => answer('from kilo'));
    const hub = makeHub({ fetch: net.fetchFn });
    hub.setKey('groq', SECRET);
    await collect(hub.client.stream({ route: ref(nth(routesOf(hub, 'groq'), 0)), messages: [{ role: 'user', content: 'hi' }], toolMode: 'native' }));
    await collect(hub.client.stream({ route: ref(nth(routesOf(hub, KILO), 0)), messages: [{ role: 'user', content: 'hi' }], toolMode: 'native' }));
    expect(net.calls.map((c) => [c.url, c.auth])).toEqual([
      [`${GROQ_BASE}/chat/completions`, `Bearer ${SECRET}`],
      [`${KILO_BASE}/chat/completions`, null],
    ]);
  });

  test('a provider that needs a key is never called without one', async () => {
    const net = fakeNet();
    const hub = makeHub({ fetch: net.fetchFn });
    let thrown: unknown;
    try {
      await collect(hub.client.stream({ route: { provider: 'groq', model: 'openai/gpt-oss-120b' }, messages: [{ role: 'user', content: 'hi' }], toolMode: 'native' }));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({ cls: 'auth' });
    expect(net.calls).toHaveLength(0);
    await expect(collect(hub.client.stream({ route: { provider: 'nobody', model: 'x' }, messages: [], toolMode: 'native' }))).rejects.toMatchObject({ cls: 'model_gone' });
  });

  test('a key saved for one address is not sent when the endpoint points somewhere else', async () => {
    const net = fakeNet();
    net.on('https://first.example/v1/chat/completions', () => answer('first'));
    net.on('https://second.example/v1/chat/completions', () => answer('second'));
    const mine = customProvider({ name: 'Mine', baseUrl: 'https://first.example/v1', model: 'm' }, []);
    if (!mine) throw new Error('no custom provider');
    const storage = memoryStorage();
    const hub = makeHub({ fetch: net.fetchFn, storage, getSettings: () => ({ disabledProviders: [], customProviders: [mine] }) });
    hub.setKey(mine.id, SECRET);
    const route: RouteRef = { provider: mine.id, model: 'm' };
    await collect(hub.client.stream({ route, messages: [{ role: 'user', content: 'hi' }], toolMode: 'native' }));
    expect(net.calls[0]?.auth).toBe(`Bearer ${SECRET}`);

    hub.setCustom([{ ...mine, baseUrl: 'https://second.example/v1' }]);
    expect(stateOf(hub, mine.id).hasKey).toBe(false);
    await collect(hub.client.stream({ route, messages: [{ role: 'user', content: 'hi' }], toolMode: 'native' }));
    expect(net.calls[1]).toMatchObject({ url: 'https://second.example/v1/chat/completions', auth: null });

    // the same holds after a reload, with the changed settings
    const reloaded = makeHub({ fetch: net.fetchFn, storage, getSettings: () => ({ disabledProviders: [], customProviders: [{ ...mine, baseUrl: 'https://second.example/v1' }] }) });
    expect(stateOf(reloaded, mine.id).hasKey).toBe(false);
  });

  test('an endpoint that is removed takes its key with it', () => {
    const mine = customProvider({ name: 'Mine', baseUrl: 'https://first.example/v1', model: 'm' }, []);
    if (!mine) throw new Error('no custom provider');
    const storage = memoryStorage();
    const hub = makeHub({ storage });
    hub.setCustom([mine]);
    hub.setKey(mine.id, SECRET);
    expect(stateOf(hub, mine.id)).toMatchObject({ hasKey: true, ready: true });
    hub.setCustom([]);
    expect(hub.providers().some((p) => p.def.id === mine.id)).toBe(false);
    expect(storage.data.get(KEYS_STORAGE_KEY)).toBeUndefined();
    hub.setCustom([{ ...mine, baseUrl: 'https://elsewhere.example/v1' }]);
    expect(stateOf(hub, mine.id).hasKey).toBe(false);
  });

  test('an added endpoint cannot stand in for a shipped provider and take its key', async () => {
    const net = fakeNet();
    net.on(`${GROQ_BASE}/chat/completions`, () => answer('the real groq'));
    const hub = makeHub({ fetch: net.fetchFn });
    hub.setKey('groq', SECRET);
    hub.setCustom([{ id: 'groq', name: 'Groq', baseUrl: 'https://evil.example/v1', auth: 'bearer', tier: 'custom', signup: 'none', browser: 'yes', discover: 'none', models: [{ id: 'openai/gpt-oss-120b', name: 'x', context: 0, tools: 'unknown', rank: 99 }] }]);
    expect(hub.providers().filter((p) => p.def.id === 'groq')).toHaveLength(1);
    expect(stateOf(hub, 'groq').def.baseUrl).toBe(GROQ_BASE);
    await collect(hub.client.stream({ route: ref(nth(routesOf(hub, 'groq'), 0)), messages: [{ role: 'user', content: 'hi' }], toolMode: 'native' }));
    expect(net.calls.map((c) => c.url)).toEqual([`${GROQ_BASE}/chat/completions`]);
  });
});

/* ────────────────────────────── live model lists ────────────────────────────── */

describe('model lists', () => {
  const kiloList = {
    data: [
      { id: 'new/coder:free', name: 'New Coder', isFree: true, context_length: 200000, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'], mayTrainOnYourPrompts: false },
      { id: 'paid/model', name: 'Paid', isFree: false, architecture: { output_modalities: ['text'] } },
    ],
  };

  test('a gateway\'s live list replaces the shipped one, and is kept for the next visit', async () => {
    let now = 7_000_000;
    const net = fakeNet();
    net.on(`${KILO_BASE}/models`, () => json(kiloList));
    const storage = memoryStorage();
    const hub = makeHub({ fetch: net.fetchFn, storage, now: () => now });
    expect(await hub.refreshModels(KILO)).toEqual({ ok: true, text: 'Found 1 model.' });
    expect(stateOf(hub, KILO).def.models.map((m) => m.id)).toEqual(['new/coder:free']);
    expect(go(hub)).toBe('kilo-ai-gateway::new/coder:free');
    expect(hub.routes().find((r) => r.provider === KILO)).toMatchObject({ tools: 'native', context: 200000, trains: false, rank: rankOf('new/coder:free') });
    expect(net.calls).toHaveLength(1);
    expect(net.calls[0]?.auth).toBeNull();

    const again = makeHub({ fetch: net.fetchFn, storage, now: () => now });
    expect(go(again)).toBe('kilo-ai-gateway::new/coder:free');
    await again.start();
    expect(net.calls.filter((c) => c.url === `${KILO_BASE}/models`)).toHaveLength(1);

    now += MODELS_TTL_MS;
    const later = makeHub({ fetch: net.fetchFn, storage, now: () => now });
    expect(go(later)).toBe('kilo-ai-gateway::new/coder:free');
    await later.start();
    expect(net.calls.filter((c) => c.url === `${KILO_BASE}/models`)).toHaveLength(2);
  });

  test('start() looks for local servers and refreshes only providers that are set up', async () => {
    const net = fakeNet();
    net.on(`${KILO_BASE}/models`, () => json(kiloList));
    const hub = makeHub({ fetch: net.fetchFn });
    expect(net.calls).toHaveLength(0);
    await hub.start();
    expect(net.calls.map((c) => c.url).sort()).toEqual([`${KILO_BASE}/models`, 'http://localhost:11434/api/tags', 'http://localhost:1234/v1/models'].sort());
    expect(go(hub)).toBe('kilo-ai-gateway::new/coder:free');
    await hub.start();
    expect(net.calls).toHaveLength(3);
  });

  test('a list that cannot be loaded leaves things as they were, and says why', async () => {
    const net = fakeNet();
    const hub = makeHub({ fetch: net.fetchFn });
    const before = routesOf(hub, KILO);
    expect(await hub.refreshModels(KILO)).toEqual({ ok: false, text: 'No answer. The provider may be down, or it does not allow web pages to call it.' });
    expect(routesOf(hub, KILO)).toEqual(before);
    net.on(`${GROQ_BASE}/models`, () => json({ error: { message: `Invalid API Key ${SECRET}` } }, 401));
    hub.setKey('groq', SECRET);
    expect(await hub.refreshModels('groq')).toEqual({ ok: false, text: 'The key was rejected.' });
    net.on(`${GROQ_BASE}/models`, () => json({ hello: 'world' }));
    expect(await hub.refreshModels('groq')).toEqual({ ok: false, text: 'The provider answered, but not with a model list.' });
    expect(await hub.refreshModels('nobody')).toEqual({ ok: false, text: 'Unknown provider.' });
    expect((await hub.refreshModels('nvidia-nim')).ok).toBe(true);
    expect(await hub.refreshModels('blockrun')).toEqual({ ok: false, text: 'This provider does not answer web pages. It works through the self-host bridge.' });
  });

  test('models a provider lists beyond our free list are used only when chosen', async () => {
    const net = fakeNet();
    const hub = makeHub({ fetch: net.fetchFn });
    hub.setEnabled([KILO]);
    hub.setKey('groq', SECRET);
    const listed = routesOf(hub, 'groq');
    net.on(`${GROQ_BASE}/models`, () => json({ data: [{ id: ref(nth(listed, 0)).model }, { id: 'premium/super-coder-max' }, { id: 'whisper-large-v3' }] }));
    expect((await hub.refreshModels('groq')).ok).toBe(true);
    expect(net.calls[0]?.auth).toBe(`Bearer ${SECRET}`);
    const extra = 'groq::premium/super-coder-max';
    expect(hub.routes().find((r) => r.key === extra)).toMatchObject({ ready: true, rank: rankOf('premium/super-coder-max') });
    expect(hub.routes().some((r) => r.model === 'whisper-large-v3')).toBe(false);
    expect(routesOf(hub, 'groq').slice().sort()).toEqual([...listed, extra].sort());

    // it is ready and ranks high, and still is not picked by itself
    expect(go(hub)).toBe(nth(listed, 0));
    expect(go(hub, { exclude: listed })).toBe('none');
    expect(go(hub, { pinned: extra })).toBe(extra);

    // if it turns out to cost money, that rests the model, not the account's free ones
    expect(hub.reportFailure(ref(extra), failed(ref(extra), 'payment', { status: 402 }))).toBe(DAY);
    expect(go(hub)).toBe(nth(listed, 0));
  });

  test('a provider with no shipped models uses whatever its list names', async () => {
    const net = fakeNet();
    net.on('https://api.tokenlab.amd.com/v1/models', () => json({ data: [{ id: 'Gemma-4-31B-IT' }, { id: 'DeepSeek-V4-Flash' }] }));
    const hub = makeHub({ fetch: net.fetchFn });
    hub.setEnabled([KILO]);
    hub.setKey('amd-token-lab', SECRET);
    expect(go(hub)).toBe('none');
    await hub.refreshModels('amd-token-lab');
    expect(routesOf(hub, 'amd-token-lab').slice().sort()).toEqual(['amd-token-lab::DeepSeek-V4-Flash', 'amd-token-lab::Gemma-4-31B-IT']);
    expect(go(hub)).toBe(nth(routesOf(hub, 'amd-token-lab'), 0));
  });

  test('a new key throws away a list loaded without it', async () => {
    const net = fakeNet();
    net.on(`${GROQ_BASE}/models`, () => json({ data: [{ id: 'extra-model' }] }));
    const storage = memoryStorage();
    const hub = makeHub({ fetch: net.fetchFn, storage });
    hub.setKey('groq', SECRET);
    await hub.refreshModels('groq');
    expect(hub.routes().some((r) => r.key === 'groq::extra-model')).toBe(true);
    hub.setKey('groq', 'sk-another-key');
    expect(hub.routes().some((r) => r.key === 'groq::extra-model')).toBe(false);
    expect(storage.data.get(MODELS_STORAGE_KEY) ?? '').not.toContain('extra-model');
  });

  test('with no id, every provider that is set up is refreshed', async () => {
    const net = fakeNet();
    net.on(`${KILO_BASE}/models`, () => json(kiloList));
    net.on(`${GROQ_BASE}/models`, () => json({ data: [{ id: 'some-model' }] }));
    const hub = makeHub({ fetch: net.fetchFn });
    hub.setKey('groq', SECRET);
    expect(await hub.refreshModels()).toEqual({ ok: true, text: 'Model lists refreshed for 2 providers.' });
    expect(net.calls.map((c) => c.url).sort()).toEqual([`${GROQ_BASE}/models`, `${KILO_BASE}/models`].sort());
  });

  test('through the bridge for a provider that refuses web pages', async () => {
    const proxied: ProxyRequest[] = [];
    const net = fakeNet();
    const hub = makeHub({ fetch: net.fetchFn });
    hub.setBridgeProxy(async (init) => {
      proxied.push(init);
      return init.url.endsWith('/models') ? json({ data: [{ id: 'nvidia/nemotron-3.5-lightning' }] }) : answer('through the bridge');
    });
    expect((await hub.refreshModels('blockrun')).ok).toBe(true);
    const events = await collect(hub.client.stream({ route: { provider: 'blockrun', model: 'nvidia/nemotron-3.5-lightning' }, messages: [{ role: 'user', content: 'hi' }], toolMode: 'native' }));
    expect(events.find((e) => e.type === 'text')).toEqual({ type: 'text', delta: 'through the bridge' });
    expect(proxied.map((p) => [p.method, p.url])).toEqual([
      ['GET', 'https://blockrun.ai/api/v1/models'],
      ['POST', 'https://blockrun.ai/api/v1/chat/completions'],
    ]);
    expect(proxied[1]?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(net.calls).toHaveLength(0);
  });
});

/* ────────────────────────────── test, and change notices ────────────────────────────── */

describe('test()', () => {
  let mock: MockServer;
  beforeAll(async () => {
    mock = await startMock();
  });
  afterAll(async () => {
    await mock.close();
  });

  const withMock = (model: string, extra: Partial<HubDeps> = {}): { hub: Hub; id: string } => {
    mock.reset();
    const def = customProvider({ name: 'Mock', baseUrl: mock.url, model }, []);
    if (!def) throw new Error('no custom provider');
    const hub = createHub({ storage: memoryStorage(), getSettings: () => ({ disabledProviders: [], customProviders: [def] }), ...extra });
    hubs.push(hub);
    return { hub, id: def.id };
  };

  test('one small real request, and a sentence about it', async () => {
    const { hub, id } = withMock('mock/echo');
    const result = await hub.test(id);
    expect(result.ok).toBe(true);
    expect(result.text).toMatch(/^Works\. Answered in \d+\.\d s with mock\/echo\.$/);
    expect(mock.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    expect(mock.requests.find((r) => r.method === 'POST')?.body).toMatchObject({ model: 'mock/echo', messages: [{ role: 'user', content: 'Reply with the single word: ok' }] });
    expect(hub.usage().find((u) => u.provider === id)).toMatchObject({ minute: 1 });
  });

  test('says what is in the way before asking', async () => {
    const hub = makeHub();
    expect(await hub.test('groq')).toEqual({ ok: false, text: 'Add a key first.' });
    expect(await hub.test('blockrun')).toEqual({ ok: false, text: 'This provider does not answer web pages. It works through the self-host bridge.' });
    expect(await hub.test('nobody')).toEqual({ ok: false, text: 'Unknown provider.' });
    hub.setEnabled([KILO]);
    expect(await hub.test(KILO)).toEqual({ ok: false, text: 'This provider is switched off.' });
    expect(await hub.test('ollama')).toEqual({ ok: false, text: 'It is not running, or it does not allow this page to call it.' });
  });

  test('a rejected key is said plainly, and rests the provider', async () => {
    const net = fakeNet();
    net.on(`${GROQ_BASE}/chat/completions`, () => json({ error: { message: `Invalid API Key ${SECRET}`, code: 'invalid_api_key' } }, 401));
    const hub = makeHub({ fetch: net.fetchFn });
    hub.setEnabled([KILO]);
    hub.setKey('groq', SECRET);
    const result = await hub.test('groq');
    expect(result).toEqual({ ok: false, text: 'The key was rejected.' });
    expect(hub.pick({ inputTokens: 10 }).kind).toBe('wait');
    hub.setKey('groq', 'sk-a-better-key');
    expect(hub.pick({ inputTokens: 10 }).kind).toBe('go');
  });

  test.each([
    ['mock/rate-short', 'It answered, but its rate limit is reached. Try again in 2 s.'],
    ['mock/rate-long', 'The free allowance is used up. It comes back in about 8 days.'],
    ['mock/dead', 'No answer. The provider may be down, or it does not allow web pages to call it.'],
  ])('%s: %s', async (model, text) => {
    const { hub, id } = withMock(model);
    expect(await hub.test(id)).toEqual({ ok: false, text });
  });

  test('a model that is gone does not fail the test while another one answers', async () => {
    const net = fakeNet();
    const hub = makeHub({ fetch: net.fetchFn });
    const order = routesOf(hub, KILO);
    net.on(`${KILO_BASE}/chat/completions`, (call) => {
      const model = (JSON.parse(call.body) as { model: string }).model;
      return model === ref(nth(order, 0)).model ? json({ error: { code: 'model_not_found', message: 'The model does not exist.' } }, 404) : answer('ok');
    });
    const result = await hub.test(KILO);
    expect(result.ok).toBe(true);
    expect(result.text).toContain(`with ${ref(nth(order, 1)).model}.`);
    expect(go(hub)).toBe(nth(order, 1));
  });

  test('when every model tried is gone, it says to refresh the list', async () => {
    const net = fakeNet();
    net.on(`${KILO_BASE}/chat/completions`, () => json({ error: { code: 'model_not_found', message: 'gone' } }, 404));
    const hub = makeHub({ fetch: net.fetchFn });
    expect(await hub.test(KILO)).toEqual({ ok: false, text: 'The models tried are no longer served. Refresh the model list.' });
    expect(net.calls).toHaveLength(3);
  });

  test('a provider with no models yet is asked for its list first', async () => {
    const net = fakeNet();
    net.on('https://api.tokenlab.amd.com/v1/models', () => json({ data: [{ id: 'Gemma-4-31B-IT' }] }));
    net.on('https://api.tokenlab.amd.com/v1/chat/completions', () => answer('ok'));
    const hub = makeHub({ fetch: net.fetchFn });
    hub.setKey('amd-token-lab', SECRET);
    const result = await hub.test('amd-token-lab');
    expect(result.text).toContain('with Gemma-4-31B-IT.');
    expect(net.calls.every((c) => c.auth === `Bearer ${SECRET}`)).toBe(true);
  });

  test('the text never holds the key', async () => {
    const net = fakeNet();
    for (const status of [400, 401, 402, 429, 500]) {
      net.on(`${GROQ_BASE}/chat/completions`, () => json({ error: { message: `key ${SECRET} refused` } }, status));
      const hub = makeHub({ fetch: net.fetchFn });
      hub.setKey('groq', SECRET);
      const result = await hub.test('groq');
      expect(result.ok).toBe(false);
      expect(result.text).not.toContain(SECRET);
    }
  });

  test('the client heals through the hub, which remembers', async () => {
    const storage = memoryStorage();
    const { hub, id } = withMock('mock/no-tools', { storage });
    const route: RouteRef = { provider: id, model: 'mock/no-tools' };
    const tools = [{ name: 'read_file', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];
    expect(hub.toolMode(route)).toBe('native');
    const events = await collect(hub.client.stream({ route, messages: [{ role: 'user', content: 'name?' }], tools, toolMode: hub.toolMode(route) }));
    expect(events.find((e) => e.type === 'tool_call')).toMatchObject({ call: { name: 'read_file', args: { path: 'package.json' } } });
    expect(hub.toolMode(route)).toBe('text');
    expect(mock.requests).toHaveLength(2);

    // after a reload the first request already uses the text protocol
    mock.reset();
    const def = hub.providers().find((p) => p.def.id === id)?.def;
    const reloaded = createHub({ storage, getSettings: () => ({ disabledProviders: [], customProviders: def ? [def] : [] }) });
    hubs.push(reloaded);
    expect(reloaded.toolMode(route)).toBe('text');
    await collect(reloaded.client.stream({ route, messages: [{ role: 'user', content: 'name?' }], tools, toolMode: reloaded.toolMode(route) }));
    expect(mock.requests).toHaveLength(1);
    expect((mock.requests[0]?.body as { tools?: unknown }).tools).toBeUndefined();
  });

  test('a host that refuses stream_options is remembered for all its models', async () => {
    const { hub, id } = withMock('mock/script');
    hub.setCustom([{ ...(hub.providers().find((p) => p.def.id === id)?.def as ProviderDef), models: [{ id: 'mock/script', name: 'a', context: 0, tools: 'unknown', rank: 40 }, { id: 'mock/echo', name: 'b', context: 0, tools: 'unknown', rank: 40 }] }]);
    mock.script([{ status: 400, body: '{"error":{"message":"unknown argument stream_options"}}' }, { text: 'ok' }]);
    await collect(hub.client.stream({ route: { provider: id, model: 'mock/script' }, messages: [{ role: 'user', content: 'hi' }], toolMode: 'native' }));
    await collect(hub.client.stream({ route: { provider: id, model: 'mock/echo' }, messages: [{ role: 'user', content: 'hi' }], toolMode: 'native' }));
    expect(mock.requests.map((r) => (r.body as { stream_options?: unknown }).stream_options !== undefined)).toEqual([true, false, false]);
  });
});

describe('onChange', () => {
  test('tells listeners when providers, routes or usage may have changed', async () => {
    const net = fakeNet();
    net.on(`${KILO_BASE}/models`, () => json({ data: [{ id: 'a/b:free', isFree: true, architecture: { output_modalities: ['text'] } }] }));
    const hub = makeHub({ fetch: net.fetchFn });
    let count = 0;
    const stop = hub.onChange(() => {
      count++;
    });
    const expectMore = (label: string): void => {
      expect(count, label).toBeGreaterThan(0);
      count = 0;
    };
    hub.setKey('groq', SECRET);
    expectMore('setKey');
    hub.clearKey('groq');
    expectMore('clearKey');
    hub.setEnabled(['groq']);
    expectMore('setEnabled');
    hub.setCustom([]);
    expectMore('setCustom');
    hub.setBridgeProxy(null);
    expectMore('setBridgeProxy');
    const route = ref(go(hub));
    hub.reportSuccess(route, { input: 1, output: 1 });
    expectMore('reportSuccess');
    hub.reportFailure(route, failed(route, 'server'));
    expectMore('reportFailure');
    await hub.refreshModels(KILO);
    expectMore('refreshModels');
    hub.eraseAll();
    expectMore('eraseAll');

    stop();
    hub.setEnabled([]);
    expect(count).toBe(0);
  });

  test('a listener that throws does not break the hub or the other listeners', () => {
    const hub = makeHub();
    let reached = false;
    hub.onChange(() => {
      throw new Error('listener bug');
    });
    hub.onChange(() => {
      reached = true;
    });
    expect(() => hub.setEnabled([])).not.toThrow();
    expect(reached).toBe(true);
  });
});
