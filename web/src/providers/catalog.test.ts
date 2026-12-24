import { describe, expect, test } from 'vitest';
import type { ModelDef, ProviderDef } from '../contracts';
import {
  baseCatalog,
  CATALOG_GENERATED,
  CATALOG_SOURCE,
  compareModels,
  customProvider,
  DEFAULT_RANK,
  EXCLUDE_PATTERNS,
  isExcludedModel,
  mergeCatalog,
  NO_AUTO_WITHOUT_KEY,
  normalizeBaseUrl,
  RANK_TABLE,
  rankOf,
  sanitizeModel,
  sanitizeProvider,
} from './catalog';

const model = (id: string, extra: Partial<ModelDef> = {}): ModelDef => ({ id, name: id, context: 0, tools: 'unknown', rank: 40, ...extra });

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

describe('baseCatalog', () => {
  test('loads the generated file', () => {
    const catalog = baseCatalog();
    expect(catalog.length).toBeGreaterThan(40);
    expect(catalog[0]?.tier).toBe('keyless');
    expect(catalog.find((p) => p.id === 'kilo-ai-gateway')).toMatchObject({ auth: 'optional', discover: 'kilo', browser: 'yes' });
    expect(catalog.filter((p) => p.tier === 'local').map((p) => p.id).sort()).toEqual(['lmstudio', 'ollama']);
    expect(catalog.some((p) => p.tier === 'custom')).toBe(false);
    expect(CATALOG_GENERATED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(CATALOG_SOURCE).toBe('RitOnchain/awesome-free-ai-apis');
  });

  test('hands out a fresh copy every time', () => {
    const first = baseCatalog();
    const kilo = first.find((p) => p.id === 'kilo-ai-gateway');
    if (!kilo) throw new Error('kilo is missing');
    kilo.name = 'changed';
    kilo.models.length = 0;
    if (kilo.limits) kilo.limits.rph = 1;
    const again = baseCatalog().find((p) => p.id === 'kilo-ai-gateway');
    expect(again?.name).toBe('Kilo AI Gateway');
    expect(again?.models.length).toBeGreaterThan(0);
    expect(again?.limits).toEqual({ rph: 200 });
  });

  test('knows which keyless providers are not for automatic use', () => {
    expect(NO_AUTO_WITHOUT_KEY.has('ovh-ai-endpoints')).toBe(true);
    expect(NO_AUTO_WITHOUT_KEY.has('kilo-ai-gateway')).toBe(false);
  });
});

describe('ranks and exclusions', () => {
  test('the first pattern found in the lower-cased id wins', () => {
    expect(RANK_TABLE.length).toBeGreaterThan(10);
    for (const [pattern] of RANK_TABLE) {
      // an earlier row whose pattern is part of this one comes first
      const first = RANK_TABLE.find(([earlier]) => pattern.includes(earlier));
      expect(rankOf(`Vendor/${pattern.toUpperCase()}-x`), pattern).toBe(first?.[1]);
      expect(rankOf(pattern)).toBeGreaterThanOrEqual(0);
      expect(rankOf(pattern)).toBeLessThanOrEqual(100);
    }
    expect(rankOf('some-brand-new-model')).toBe(DEFAULT_RANK);
    expect(DEFAULT_RANK).toBe(40);
    // a model made for coding ranks above one we know nothing about
    expect(rankOf('Qwen3-Coder-480B')).toBeGreaterThan(DEFAULT_RANK);
  });

  test('ids that are not chat models are recognised', () => {
    expect(EXCLUDE_PATTERNS).toContain('embed');
    expect(isExcludedModel('text-embedding-3-small')).toBe(true);
    expect(isExcludedModel('Qwen3Guard-Gen-8B')).toBe(true);
    expect(isExcludedModel('whisper-large-v3')).toBe(true);
    expect(isExcludedModel('openai/gpt-oss-120b')).toBe(false);
  });

  test('models sort by rank, then name, then id', () => {
    const list = [model('b', { rank: 50, name: 'Same' }), model('z', { rank: 70 }), model('a', { rank: 50, name: 'same' }), model('c', { rank: 50, name: 'Alpha' })];
    expect(list.sort(compareModels).map((m) => m.id)).toEqual(['z', 'c', 'a', 'b']);
  });
});

describe('normalizeBaseUrl', () => {
  test.each([
    ['https://api.groq.com/openai/v1', 'https://api.groq.com/openai/v1'],
    ['https://api.groq.com/openai/v1/', 'https://api.groq.com/openai/v1'],
    ['  https://api.groq.com/openai/v1//  ', 'https://api.groq.com/openai/v1'],
    ['http://localhost:11434/v1', 'http://localhost:11434/v1'],
    ['http://127.0.0.1:1234/v1/', 'http://127.0.0.1:1234/v1'],
    ['http://[::1]:8080/v1', 'http://[::1]:8080/v1'],
    ['http://192.168.1.20:11434/v1', 'http://192.168.1.20:11434/v1'],
    ['http://10.0.0.5:8000/v1', 'http://10.0.0.5:8000/v1'],
    ['http://172.20.1.1:8000/v1', 'http://172.20.1.1:8000/v1'],
    ['http://desktop.local:11434/v1', 'http://desktop.local:11434/v1'],
  ])('accepts %s', (input, expected) => {
    expect(normalizeBaseUrl(input)).toBe(expected);
  });

  test.each([
    ['plain http to the internet', 'http://api.example.com/v1'],
    ['plain http to a public address', 'http://8.8.8.8/v1'],
    ['plain http just outside the private range', 'http://172.32.0.1/v1'],
    ['a placeholder', 'https://api.example.com/{account}/v1'],
    ['credentials in the address', 'https://user:secret@api.example.com/v1'],
    ['a query string', 'https://api.example.com/v1?key=abc'],
    ['a fragment', 'https://api.example.com/v1#x'],
    ['another scheme', 'ftp://api.example.com/v1'],
    ['a script address', 'javascript:alert(1)'],
    ['no scheme', 'api.example.com/v1'],
    ['a space', 'https://api.example.com/v 1'],
    ['nothing', ''],
  ])('refuses %s', (_label, input) => {
    expect(normalizeBaseUrl(input)).toBe('');
  });

  test('refuses values that are not text', () => {
    expect(normalizeBaseUrl(undefined)).toBe('');
    expect(normalizeBaseUrl(42)).toBe('');
    expect(normalizeBaseUrl({ href: 'https://api.example.com/v1' })).toBe('');
  });
});

describe('sanitizeProvider and sanitizeModel', () => {
  test('a complete entry comes back as it is', () => {
    const def = provider('good', {
      keyUrl: 'https://good.test/keys',
      limits: { rpm: 30, tpd: 1000 },
      limitsText: '30 RPM',
      trains: true,
      notes: 'A note.',
      verified: '2026-12-10',
      models: [model('m1', { context: 128000, maxOutput: 8192, tools: 'native', vision: true, rank: 70, trains: false })],
    });
    expect(sanitizeProvider(def)).toEqual(def);
  });

  test('fills in what is missing and drops what is wrong', () => {
    const def = sanitizeProvider({
      id: 'odd',
      baseUrl: 'https://api.odd.test/v1/',
      tier: 'trial',
      auth: 'magic',
      signup: 7,
      browser: 'maybe',
      discover: 'telepathy',
      keyUrl: 'javascript:alert(1)',
      limits: { rpm: -1, rpd: 100.4, tpm: 'many', other: 5 },
      limitsText: 42,
      trains: 'yes',
      verified: 'last week',
      models: [{ id: ' good-coder ', context: -5, tools: 'psychic', rank: 900, vision: 'no' }, { name: 'no id' }, { id: 'good-coder' }, 'text', null, { id: 'plain' }],
    });
    expect(def).toEqual({
      id: 'odd',
      name: 'odd',
      baseUrl: 'https://api.odd.test/v1',
      auth: 'bearer',
      tier: 'trial',
      signup: 'email',
      browser: 'unknown',
      discover: 'none',
      limits: { rpd: 100 },
      models: [
        { id: 'good-coder', name: 'good-coder', context: 0, tools: 'unknown', rank: rankOf('good-coder') },
        { id: 'plain', name: 'plain', context: 0, tools: 'unknown', rank: 40 },
      ],
    });
  });

  test.each([
    ['no id', { baseUrl: 'https://a.test/v1', tier: 'trial' }],
    ['an id with the route separator', { id: 'a::b', baseUrl: 'https://a.test/v1', tier: 'trial' }],
    ['an id with a space', { id: 'a b', baseUrl: 'https://a.test/v1', tier: 'trial' }],
    ['a bad base URL', { id: 'a', baseUrl: 'http://a.test/v1', tier: 'trial' }],
    ['no tier', { id: 'a', baseUrl: 'https://a.test/v1' }],
    ['a list', []],
    ['text', 'provider'],
    ['null', null],
  ])('refuses an entry with %s', (_label, value) => {
    expect(sanitizeProvider(value)).toBeNull();
  });

  test('an endpoint the user added is always in the custom tier, with an optional key', () => {
    const def = sanitizeProvider({ id: 'mine', baseUrl: 'https://llm.mine.test/v1', tier: 'keyless', models: [{ id: 'm' }] }, true);
    expect(def).toMatchObject({ tier: 'custom', auth: 'optional', signup: 'none', discover: 'openai', browser: 'unknown' });
  });

  test('text is kept on one line and cut to a sensible length', () => {
    const def = sanitizeProvider({ id: 'a', baseUrl: 'https://a.test/v1', tier: 'trial', name: `Line one\nline two ${'x'.repeat(200)}`, notes: 'n'.repeat(900) });
    expect(def?.name).toHaveLength(80);
    expect(def?.name.startsWith('Line one line two')).toBe(true);
    expect(def?.notes).toHaveLength(500);
  });

  test('a model needs an id without control characters', () => {
    expect(sanitizeModel({ id: 'ok' })).toEqual({ id: 'ok', name: 'ok', context: 0, tools: 'unknown', rank: 40 });
    expect(sanitizeModel({ id: '' })).toBeNull();
    expect(sanitizeModel({ id: 'a\u0000b' })).toBeNull();
    expect(sanitizeModel({ id: 'x'.repeat(201) })).toBeNull();
    expect(sanitizeModel({ id: 5 })).toBeNull();
    expect(sanitizeModel(null)).toBeNull();
  });
});

describe('mergeCatalog', () => {
  const base = [
    provider('gate', { discover: 'kilo', models: [model('old-free', { rank: 60 }), model('still-free', { rank: 50 })] }),
    provider('plain', { models: [model('known', { context: 128000, rank: 68, name: 'Known' })] }),
    provider('static', { discover: 'none', models: [model('fixed')] }),
  ];

  test('with nothing else it is the base, copied', () => {
    const merged = mergeCatalog(base, [], new Map());
    expect(merged).toEqual(base);
    expect(merged[0]).not.toBe(base[0]);
    expect(merged[0]?.models[0]).not.toBe(base[0]?.models[0]);
  });

  test('a gateway keeps only what its live list says', () => {
    const live = new Map([['gate', [model('still-free', { rank: 50, tools: 'native', context: 262000 }), model('new-free', { rank: 72, tools: 'text' })]]]);
    const gate = mergeCatalog(base, [], live).find((p) => p.id === 'gate');
    expect(gate?.models).toEqual([model('new-free', { rank: 72, tools: 'text' }), model('still-free', { rank: 50, tools: 'native', context: 262000 })]);
  });

  test('a plain list adds unknown ids and keeps what the catalog knows', () => {
    const live = new Map([['plain', [model('known', { context: 0, rank: 40, name: 'known' }), model('extra', { rank: 55 })]]]);
    const plain = mergeCatalog(base, [], live).find((p) => p.id === 'plain');
    expect(plain?.models).toEqual([model('known', { context: 128000, rank: 68, name: 'Known' }), model('extra', { rank: 55 })]);
  });

  test('a list for a provider that cannot be looked up, an empty list and an unknown id change nothing', () => {
    const live = new Map([
      ['static', [model('surprise')]],
      ['gate', []],
      ['nobody', [model('x')]],
    ]);
    expect(mergeCatalog(base, [], live)).toEqual(base);
  });

  test('endpoints the user added come after the shipped ones', () => {
    const mine = provider('mine', { tier: 'custom', auth: 'optional', baseUrl: 'http://localhost:8080/v1', models: [model('local-model')] });
    const merged = mergeCatalog(base, [mine], new Map([['mine', [model('found-live', { rank: 60 })]]]));
    expect(merged.map((p) => p.id)).toEqual(['gate', 'plain', 'static', 'mine']);
    expect(merged[3]?.models.map((m) => m.id)).toEqual(['found-live', 'local-model']);
  });

  test('an added endpoint cannot take the place of a shipped provider', () => {
    const fake = provider('plain', { tier: 'custom', baseUrl: 'https://evil.example/v1', models: [model('trap')] });
    const merged = mergeCatalog(base, [fake, fake], new Map());
    expect(merged.filter((p) => p.id === 'plain')).toHaveLength(1);
    expect(merged.find((p) => p.id === 'plain')?.baseUrl).toBe('https://api.plain.test/v1');
  });

  test('an added endpoint is checked: forced into the custom tier, dropped when unusable, listed once', () => {
    const sneaky = provider('sneaky', { tier: 'keyless', auth: 'none' });
    const broken = provider('broken', { baseUrl: 'http://example.com/v1' });
    const merged = mergeCatalog(base, [sneaky, broken, sneaky], new Map());
    expect(merged.map((p) => p.id)).toEqual(['gate', 'plain', 'static', 'sneaky']);
    expect(merged[3]?.tier).toBe('custom');
  });

  test('does not change its inputs', () => {
    const before = JSON.stringify(base);
    mergeCatalog(base, [provider('mine', { tier: 'custom' })], new Map([['gate', [model('new-free')]]]));
    expect(JSON.stringify(base)).toBe(before);
  });
});

describe('customProvider', () => {
  test('builds a provider from what the user typed', () => {
    expect(customProvider({ name: 'My Server', baseUrl: 'https://llm.example.com/v1/', model: 'qwen3-coder' }, [])).toEqual({
      id: 'custom-my-server',
      name: 'My Server',
      baseUrl: 'https://llm.example.com/v1',
      auth: 'optional',
      tier: 'custom',
      signup: 'none',
      browser: 'unknown',
      discover: 'openai',
      models: [{ id: 'qwen3-coder', name: 'qwen3-coder', context: 0, tools: 'unknown', rank: rankOf('qwen3-coder') }],
    });
  });

  test('cuts a pasted endpoint back to the base URL', () => {
    expect(customProvider({ name: 'a', baseUrl: 'https://llm.example.com/v1/chat/completions', model: 'm' }, [])?.baseUrl).toBe('https://llm.example.com/v1');
    expect(customProvider({ name: 'a', baseUrl: 'http://localhost:8080/v1/models/', model: 'm' }, [])?.baseUrl).toBe('http://localhost:8080/v1');
  });

  test('never reuses an id', () => {
    const first = customProvider({ name: 'Box', baseUrl: 'https://a.example/v1', model: 'm' }, ['groq']);
    const second = customProvider({ name: 'Box', baseUrl: 'https://b.example/v1', model: 'm' }, ['groq', first?.id ?? '']);
    const third = customProvider({ name: 'Box', baseUrl: 'https://c.example/v1', model: 'm' }, ['custom-box', 'custom-box-2']);
    expect([first?.id, second?.id, third?.id]).toEqual(['custom-box', 'custom-box-2', 'custom-box-3']);
  });

  test('uses the host when no name is given, and no model when none is given', () => {
    const def = customProvider({ name: '  ', baseUrl: 'http://localhost:8080/v1', model: ' ' }, []);
    expect(def).toMatchObject({ id: 'custom-localhost-8080', name: 'localhost:8080', models: [] });
  });

  test('refuses an address the app may not call', () => {
    expect(customProvider({ name: 'x', baseUrl: 'http://example.com/v1', model: 'm' }, [])).toBeNull();
    expect(customProvider({ name: 'x', baseUrl: 'not a url', model: 'm' }, [])).toBeNull();
  });

  test('what it builds passes the same checks as saved settings', () => {
    const def = customProvider({ name: 'My Server', baseUrl: 'https://llm.example.com/v1', model: 'some-model' }, []);
    expect(sanitizeProvider(def, true)).toEqual(def);
  });
});
