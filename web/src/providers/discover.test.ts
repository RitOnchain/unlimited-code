import { describe, expect, test } from 'vitest';
import type { ModelDef, ProviderDef } from '../contracts';
import { compareModels, rankOf } from './catalog';
import { createModelCache, DiscoverError, discoverModels, MODELS_STORAGE_KEY, MODELS_TTL_MS } from './discover';
import type { FetchFn } from './http';
import type { KeyStorage } from './keys';

const SECRET = 'sk-test-0123456789abcdef';

const provider = (id: string, extra: Partial<ProviderDef> = {}): ProviderDef => ({
  id,
  name: id,
  baseUrl: `https://api.${id}.test/v1`,
  auth: 'bearer',
  tier: 'permanent',
  signup: 'email',
  browser: 'yes',
  discover: 'openai',
  models: [],
  ...extra,
});

interface Call {
  url: string;
  init: RequestInit | undefined;
}

/** A fetch that answers from a table of URL to reply, and remembers what it was asked. */
function cannedFetch(replies: Record<string, { status?: number; body: unknown } | Error>): { fetchFn: FetchFn; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, init });
    const reply = replies[url];
    if (reply === undefined) throw new TypeError('fetch failed');
    if (reply instanceof Error) throw reply;
    const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    return new Response(body, { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchFn, calls };
}

const authHeader = (call: Call | undefined): string | null => new Headers(call?.init?.headers).get('authorization');

/** The ranks are starting values that change as models are measured, so the tests take them from the shipped table. */
const ranked = (models: Omit<ModelDef, 'rank'>[]): ModelDef[] => models.map((m) => ({ ...m, rank: rankOf(m.id) })).sort(compareModels);

/** Runs a lookup that must fail and returns the DiscoverError. */
async function failure(run: Promise<unknown>): Promise<DiscoverError> {
  try {
    await run;
  } catch (err) {
    expect(err).toBeInstanceOf(DiscoverError);
    return err as DiscoverError;
  }
  throw new Error('expected the lookup to fail');
}

/* The fields below are the ones the Kilo gateway sends (docs/ARCHITECTURE.md), on an OpenRouter-shaped list. */
const KILO_LIST = {
  data: [
    {
      id: 'recursive/flint-v1.0:free',
      name: 'Recursive: Flint v1.0 (free)',
      isFree: true,
      context_length: 262000,
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      supported_parameters: ['max_tokens', 'temperature', 'tools', 'tool_choice'],
      top_provider: { context_length: 262000, max_completion_tokens: 32768, is_moderated: false },
      mayTrainOnYourPrompts: true,
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'nvidia/nemotron-3.5-super-vl:free',
      name: 'NVIDIA: Nemotron 3.5 Super VL (free)',
      isFree: true,
      context_length: 1000000,
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
      supported_parameters: ['max_tokens', 'tools'],
      top_provider: { max_completion_tokens: null },
      mayTrainOnYourPrompts: false,
    },
    {
      id: 'liquid/lfm-3-1.7b:free',
      name: 'LiquidAI: LFM3 1.7B (free)',
      isFree: true,
      context_length: 262000,
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      supported_parameters: ['max_tokens', 'temperature'],
      top_provider: { max_completion_tokens: 4096 },
      mayTrainOnYourPrompts: false,
    },
    { id: 'anthropic/claude-big', name: 'Paid model', isFree: false, context_length: 200000, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'] },
    { id: '~kilo/latest-free', name: 'Alias', isFree: true, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'] },
    { id: 'google/picture-maker:free', name: 'Image model', isFree: true, architecture: { input_modalities: ['text'], output_modalities: ['image', 'text'] } },
    { id: 'someone/free-embed-large', name: 'Embedding', isFree: true, architecture: { output_modalities: ['text'] } },
    { id: 'stealth/glyph-cluster', name: 'No parameter list', isFree: true, architecture: { output_modalities: ['text'] } },
    'junk',
    null,
  ],
};

describe('discoverModels: kilo', () => {
  const kilo = provider('kilo-ai-gateway', { baseUrl: 'https://ai-gateway.kilo.ai/api/v1', auth: 'optional', tier: 'keyless', discover: 'kilo', trains: true });

  test('keeps free text models and maps their fields', async () => {
    const { fetchFn } = cannedFetch({ 'https://ai-gateway.kilo.ai/api/v1/models': { body: KILO_LIST } });
    expect(await discoverModels(kilo, undefined, fetchFn)).toEqual(
      ranked([
        { id: 'recursive/flint-v1.0:free', name: 'Recursive: Flint v1.0 (free)', context: 262000, tools: 'native', maxOutput: 32768, vision: false, trains: true },
        { id: 'nvidia/nemotron-3.5-super-vl:free', name: 'NVIDIA: Nemotron 3.5 Super VL (free)', context: 1000000, tools: 'native', vision: true, trains: false },
        { id: 'stealth/glyph-cluster', name: 'No parameter list', context: 0, tools: 'unknown', vision: false, trains: true },
        { id: 'liquid/lfm-3-1.7b:free', name: 'LiquidAI: LFM3 1.7B (free)', context: 262000, tools: 'text', maxOutput: 4096, vision: false, trains: false },
      ]),
    );
  });

  test('asks the public list and sends no key, even when one is saved', async () => {
    const { fetchFn, calls } = cannedFetch({ 'https://ai-gateway.kilo.ai/api/v1/models': { body: KILO_LIST } });
    await discoverModels(kilo, SECRET, fetchFn);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.method).toBe('GET');
    expect(calls[0]?.init?.headers).toBeUndefined();
  });
});

describe('discoverModels: openrouter', () => {
  const openrouter = provider('openrouter', { baseUrl: 'https://openrouter.ai/api/v1', tier: 'renewable', discover: 'openrouter' });
  const list = {
    data: [
      { id: 'google/gemma-4-31b-it:free', name: 'Google: Gemma 4 31B (free)', context_length: 262000, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools'], top_provider: { max_completion_tokens: 8192 }, pricing: { prompt: '0', completion: '0' } },
      { id: 'stealth/horizon', name: 'Stealth (zero price, no suffix)', context_length: 256000, architecture: { output_modalities: ['text'] }, supported_parameters: ['temperature'], pricing: { prompt: '0', completion: '0.0' } },
      { id: 'openai/gpt-big', name: 'Paid', context_length: 400000, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'], pricing: { prompt: '0.00000125', completion: '0.00001' } },
      { id: 'half/free-input', name: 'Free input only', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0.000002' } },
      { id: 'openrouter/auto', name: 'Router with no fixed price', architecture: { output_modalities: ['text'] }, pricing: { prompt: '-1', completion: '-1' } },
      { id: 'no/pricing', name: 'No pricing at all', architecture: { output_modalities: ['text'] } },
      { id: 'blank/pricing', name: 'Blank pricing', architecture: { output_modalities: ['text'] }, pricing: { prompt: '', completion: '' } },
    ],
  };

  test('keeps ids ending in :free and models priced at zero', async () => {
    const { fetchFn, calls } = cannedFetch({ 'https://openrouter.ai/api/v1/models': { body: list } });
    const models = await discoverModels(openrouter, SECRET, fetchFn);
    expect(models).toEqual(
      ranked([
        { id: 'google/gemma-4-31b-it:free', name: 'Google: Gemma 4 31B (free)', context: 262000, tools: 'native', maxOutput: 8192, vision: true, trains: false },
        { id: 'stealth/horizon', name: 'Stealth (zero price, no suffix)', context: 256000, tools: 'text', vision: false, trains: false },
      ]),
    );
    expect(authHeader(calls[0])).toBeNull();
  });
});

describe('discoverModels: ollama', () => {
  const ollama = provider('ollama', { baseUrl: 'http://localhost:11434/v1', auth: 'none', tier: 'local', discover: 'ollama' });
  const tags = {
    models: [
      { name: 'qwen3-coder:30b', model: 'qwen3-coder:30b', size: 18556700761, details: { family: 'qwen3', parameter_size: '30.5B' } },
      { name: 'llama3.2:latest', model: 'llama3.2:latest' },
      { name: 'nomic-embed-text:latest', model: 'nomic-embed-text:latest' },
      { name: 'only-name' },
    ],
  };

  test('reads /api/tags from the server itself', async () => {
    const { fetchFn, calls } = cannedFetch({ 'http://localhost:11434/api/tags': { body: tags } });
    expect(await discoverModels(ollama, undefined, fetchFn)).toEqual(
      ranked([
        { id: 'qwen3-coder:30b', name: 'qwen3-coder:30b', context: 0, tools: 'unknown', trains: false },
        { id: 'llama3.2:latest', name: 'llama3.2:latest', context: 0, tools: 'unknown', trains: false },
        { id: 'only-name', name: 'only-name', context: 0, tools: 'unknown', trains: false },
      ]),
    );
    expect(calls.map((c) => c.url)).toEqual(['http://localhost:11434/api/tags']);
  });

  test('falls back to /v1/models when /api/tags does not answer', async () => {
    const { fetchFn, calls } = cannedFetch({
      'http://localhost:11434/api/tags': { status: 404, body: 'not found' },
      'http://localhost:11434/v1/models': { body: { object: 'list', data: [{ id: 'gemma-4-31b-it', object: 'model' }] } },
    });
    expect((await discoverModels(ollama, undefined, fetchFn)).map((m) => m.id)).toEqual(['gemma-4-31b-it']);
    expect(calls.map((c) => c.url)).toEqual(['http://localhost:11434/api/tags', 'http://localhost:11434/v1/models']);
  });

  test('a server that is not running is a network failure, after one attempt', async () => {
    const { fetchFn, calls } = cannedFetch({});
    expect((await failure(discoverModels(ollama, undefined, fetchFn))).reason).toBe('network');
    expect(calls.map((c) => c.url)).toEqual(['http://localhost:11434/api/tags']);
  });
});

describe('discoverModels: openai', () => {
  const known: ModelDef[] = [
    { id: 'openai/gpt-oss-120b', name: 'GPT-OSS 120B', context: 131000, tools: 'unknown', vision: false, rank: 68, trains: false },
    { id: 'gemini-3-flash', name: 'Gemini 3 Flash', context: 1000000, tools: 'unknown', vision: true, rank: 68, trains: false },
  ];
  const groq = provider('groq', { baseUrl: 'https://api.groq.com/openai/v1', models: known });
  const list = {
    object: 'list',
    data: [
      { id: 'openai/gpt-oss-120b', object: 'model', context_window: 1 },
      { id: 'moonshotai/kimi-k3', object: 'model', context_window: 262144, max_completion_tokens: 16384 },
      { id: 'brand-new-model', object: 'model' },
      { id: 'models/gemini-3-flash', object: 'model' },
      { id: 'whisper-large-v3', object: 'model' },
      { id: 'meta/llama-guard-4', object: 'model' },
      { id: 'retired-model', object: 'model', active: false },
      { id: 'vector-thing', object: 'model', type: 'embedding' },
      { id: 'brand-new-model', object: 'model' },
      { object: 'model' },
    ],
  };

  test('sends the key, keeps what the catalog knows and adds unknown ids with a rank', async () => {
    const { fetchFn, calls } = cannedFetch({ 'https://api.groq.com/openai/v1/models': { body: list } });
    const found = await discoverModels(groq, SECRET, fetchFn);
    const added: ModelDef[] = [
      { id: 'moonshotai/kimi-k3', name: 'moonshotai/kimi-k3', context: 262144, tools: 'unknown', rank: rankOf('moonshotai/kimi-k3'), maxOutput: 16384 },
      { id: 'brand-new-model', name: 'brand-new-model', context: 0, tools: 'unknown', rank: rankOf('brand-new-model') },
    ];
    // what the catalog knows is kept as it is, its own rank included
    expect(found).toEqual([...known, ...added].sort(compareModels));
    expect(calls).toHaveLength(1);
    expect(authHeader(calls[0])).toBe(`Bearer ${SECRET}`);
    expect(Object.keys(calls[0]?.init?.headers ?? {})).toEqual(['Authorization']);
  });

  test('catalog models stay even when the live list does not name them', async () => {
    const { fetchFn } = cannedFetch({ 'https://api.groq.com/openai/v1/models': { body: { data: [{ id: 'other' }] } } });
    expect((await discoverModels(groq, SECRET, fetchFn)).map((m) => m.id).sort()).toEqual(['gemini-3-flash', 'openai/gpt-oss-120b', 'other']);
  });

  test('reads a bare list and a list under "models" too', async () => {
    const bare = cannedFetch({ 'https://api.x.test/v1/models': { body: [{ id: 'a' }, { id: 'b' }] } });
    expect((await discoverModels(provider('x'), undefined, bare.fetchFn)).map((m) => m.id)).toEqual(['a', 'b']);
    const named = cannedFetch({ 'https://api.x.test/v1/models': { body: { models: [{ name: 'by-name' }] } } });
    expect((await discoverModels(provider('x'), undefined, named.fetchFn)).map((m) => m.id)).toEqual(['by-name']);
  });

  test('sends no key when there is none, and never to a provider that takes none', async () => {
    const without = cannedFetch({ 'https://api.x.test/v1/models': { body: { data: [] } } });
    await discoverModels(provider('x'), undefined, without.fetchFn);
    expect(without.calls[0]?.init?.headers).toBeUndefined();
    const keyless = cannedFetch({ 'https://api.x.test/v1/models': { body: { data: [] } } });
    await discoverModels(provider('x', { auth: 'none' }), SECRET, keyless.fetchFn);
    expect(keyless.calls[0]?.init?.headers).toBeUndefined();
  });

  test('marks unknown models of a provider that trains', async () => {
    const { fetchFn } = cannedFetch({ 'https://api.x.test/v1/models': { body: { data: [{ id: 'm' }] } } });
    expect((await discoverModels(provider('x', { trains: true }), undefined, fetchFn))[0]?.trains).toBe(true);
  });

  test('a very long list keeps every catalog model', async () => {
    const many = Array.from({ length: 700 }, (_, i) => ({ id: `coder-${i}` }));
    const low = provider('x', { models: [{ id: 'tiny-lfm', name: 'Tiny', context: 1000, tools: 'unknown', rank: 20 }] });
    const { fetchFn } = cannedFetch({ 'https://api.x.test/v1/models': { body: { data: many } } });
    const models = await discoverModels(low, undefined, fetchFn);
    expect(models).toHaveLength(500);
    expect(models.some((m) => m.id === 'tiny-lfm')).toBe(true);
  });
});

describe('discoverModels: failures', () => {
  const groq = provider('groq');
  const url = 'https://api.groq.test/v1/models';

  test.each([
    [401, 'auth'],
    [403, 'auth'],
    [404, 'http'],
    [429, 'http'],
    [500, 'http'],
  ] as const)('HTTP %i is "%s"', async (status, reason) => {
    const { fetchFn } = cannedFetch({ [url]: { status, body: { error: { message: `bad key ${SECRET}` } } } });
    const err = await failure(discoverModels(groq, SECRET, fetchFn));
    expect(err.reason).toBe(reason);
    expect(err.status).toBe(status);
    expect(`${err.message} ${String(err)} ${err.stack ?? ''}`).not.toContain(SECRET);
  });

  test('no answer is "network", and the key is not in the error', async () => {
    const { fetchFn } = cannedFetch({ [url]: new TypeError(`fetch failed for Bearer ${SECRET}`) });
    const err = await failure(discoverModels(groq, SECRET, fetchFn));
    expect(err.reason).toBe('network');
    expect(`${err.message} ${String(err)} ${err.stack ?? ''}`).not.toContain(SECRET);
  });

  test.each([
    ['text that is not JSON', '<html>busy</html>'],
    ['JSON that is not a list', { hello: 'world' }],
    ['a number', 7],
  ])('%s is "format"', async (_label, body) => {
    const { fetchFn } = cannedFetch({ [url]: { body } });
    expect((await failure(discoverModels(groq, SECRET, fetchFn))).reason).toBe('format');
  });

  test('gives up after the time allowed', async () => {
    const slow: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const started = Date.now();
    const err = await failure(discoverModels(groq, SECRET, slow, { timeoutMs: 40 }));
    expect(err.reason).toBe('network');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('stops when the caller stops it', async () => {
    const controller = new AbortController();
    const slow: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const pending = failure(discoverModels(groq, SECRET, slow, { signal: controller.signal }));
    controller.abort();
    expect((await pending).reason).toBe('network');
  });

  test('a provider with nothing to look up gives back its own list', async () => {
    const { fetchFn, calls } = cannedFetch({});
    const fixed = provider('fixed', { discover: 'none', models: [{ id: 'm', name: 'M', context: 8000, tools: 'unknown', rank: 40 }] });
    const models = await discoverModels(fixed, SECRET, fetchFn);
    expect(models).toEqual(fixed.models);
    expect(models[0]).not.toBe(fixed.models[0]);
    expect(calls).toHaveLength(0);
  });
});

describe('createModelCache', () => {
  function memoryStorage(): KeyStorage & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, String(v)), removeItem: (k) => void data.delete(k) };
  }
  const models: ModelDef[] = [{ id: 'a', name: 'A', context: 1000, tools: 'native', rank: 60, maxOutput: 100, vision: true, trains: false }];
  const groq = provider('groq');

  test('keeps a list for six hours', () => {
    let now = 1_000_000;
    const storage = memoryStorage();
    const cache = createModelCache(storage, () => now);
    expect(cache.read(groq)).toBeNull();

    cache.write(groq, models);
    expect([...storage.data.keys()]).toEqual([MODELS_STORAGE_KEY]);
    expect(MODELS_STORAGE_KEY).toBe('uc.models.v1');
    expect(cache.read(groq)).toEqual({ models, at: 1_000_000, fresh: true });

    now += MODELS_TTL_MS - 1;
    expect(cache.read(groq)?.fresh).toBe(true);
    now += 1;
    expect(cache.read(groq)).toEqual({ models, at: 1_000_000, fresh: false });
    expect(MODELS_TTL_MS).toBe(6 * 60 * 60 * 1000);
  });

  test('a list saved by a clock that ran ahead is not fresh', () => {
    let now = 5_000_000;
    const cache = createModelCache(memoryStorage(), () => now);
    cache.write(groq, models);
    now = 1_000;
    expect(cache.read(groq)?.fresh).toBe(false);
  });

  test('keeps providers apart, and survives a new cache on the same storage', () => {
    const storage = memoryStorage();
    const cache = createModelCache(storage, () => 10);
    cache.write(groq, models);
    cache.write(provider('cohere'), []);
    const again = createModelCache(storage, () => 20);
    expect(again.read(groq)?.models).toEqual(models);
    expect(again.read(provider('cohere'))?.models).toEqual([]);
    expect(again.read(provider('other'))).toBeNull();
  });

  test('a list saved for another address does not count', () => {
    const cache = createModelCache(memoryStorage(), () => 10);
    cache.write(groq, models);
    expect(cache.read(provider('groq', { baseUrl: 'https://elsewhere.test/v1' }))).toBeNull();
  });

  test('forgets one provider or all of them', () => {
    const storage = memoryStorage();
    const cache = createModelCache(storage, () => 10);
    cache.write(groq, models);
    cache.write(provider('cohere'), models);
    cache.clear('groq');
    expect(cache.read(groq)).toBeNull();
    expect(cache.read(provider('cohere'))).not.toBeNull();
    cache.clear();
    expect(storage.data.size).toBe(0);
  });

  test('ignores damaged storage and unusable entries', () => {
    const storage = memoryStorage();
    storage.data.set(MODELS_STORAGE_KEY, '{broken');
    const cache = createModelCache(storage, () => 10);
    expect(cache.read(groq)).toBeNull();
    storage.data.set(MODELS_STORAGE_KEY, JSON.stringify({ groq: { at: 5, base: groq.baseUrl, models: [{ id: 'ok' }, { name: 'no id' }, 7] } }));
    expect(cache.read(groq)?.models).toEqual([{ id: 'ok', name: 'ok', context: 0, tools: 'unknown', rank: 40 }]);
    storage.data.set(MODELS_STORAGE_KEY, JSON.stringify({ groq: { at: 'yesterday', base: groq.baseUrl, models: [] } }));
    expect(cache.read(groq)).toBeNull();
  });

  test('a full or blocked storage is not an error', () => {
    const cache = createModelCache(
      {
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {
          throw new Error('full');
        },
        removeItem: () => {
          throw new Error('blocked');
        },
      },
      () => 10,
    );
    expect(() => cache.write(groq, models)).not.toThrow();
    expect(cache.read(groq)).toBeNull();
    expect(() => cache.clear()).not.toThrow();
  });
});
