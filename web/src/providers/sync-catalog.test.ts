import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Limits, ProviderDef } from '../contracts';
import { baseCatalog, EXCLUDE_PATTERNS, NO_AUTO_WITHOUT_KEY, RANK_TABLE, rankOf } from './catalog';

/** What tools/sync-catalog.mjs exports. It is plain JavaScript outside the web folder, so it is loaded by path. */
interface SyncTool {
  parseLimits(rateLimit: unknown, quota: unknown): Limits;
  limitsText(rateLimit: unknown, quota: unknown): string;
  buildCatalog(
    providers: unknown[],
    models: unknown[],
    overlay: unknown,
  ): { catalog: Catalog; dropped: { id: string; reason: string }[]; warnings: string[] };
  serialize(catalog: unknown): string;
  main(argv: string[], env?: Record<string, string | undefined>, print?: (line: string) => void, printError?: (line: string) => void): number;
}

interface Catalog {
  generated: string;
  source: string;
  noAutoWithoutKey: string[];
  exclude: string[];
  rank: [string, number][];
  providers: ProviderDef[];
}

const TOOL = fileURLToPath(new URL('../../../tools/sync-catalog.mjs', import.meta.url));
const COMMITTED = fileURLToPath(new URL('../data/catalog.json', import.meta.url));

let tool: SyncTool;
let dir: string;

beforeAll(async () => {
  tool = (await import(/* @vite-ignore */ pathToFileURL(TOOL).href)) as SyncTool;
  dir = mkdtempSync(join(tmpdir(), 'uc-sync-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/* ────────────────────────────── a small list and overlay ────────────────────────────── */

const provider = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  name: id.toUpperCase(),
  tier: 'permanent',
  key_url: `https://${id}.test/keys`,
  base_url: `https://api.${id}.test/v1`,
  rate_limit: 'Not published',
  quota: 'Not published',
  card: false,
  phone: false,
  openai_compatible: true,
  verified: '2026-12-01',
  flags: [],
  ...extra,
});

const model = (providerId: string, id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  provider: providerId,
  name: id,
  id,
  type: 'chat',
  context: 128000,
  vision: false,
  ...extra,
});

const PROVIDERS: Record<string, unknown>[] = [
  provider('zeta', { base_url: 'https://api.zeta.test/v1/', rate_limit: '30 RPM', quota: '500 requests/day' }),
  provider('alpha', { tier: 'trial', card: true, verified: '2026-12-09' }),
  provider('beta', { tier: 'renewable', phone: true }),
  provider('logs', { flags: ['logs-prompts'] }),
  provider('free-gate', { rate_limit: '200 requests/hour per IP (anonymous use allowed)' }),
  provider('capped', { rate_limit: '2 RPM per IP; 400 RPM with a key' }),
  provider('walled', {}),
  provider('known-limits', { rate_limit: '30 RPM' }),
  provider('idless-web', {}),
  provider('idless-dark', {}),
  provider('not-compatible', { openai_compatible: false }),
  provider('placeholder', { base_url: 'https://api.placeholder.test/accounts/{account_id}/v1' }),
  provider('plain-http', { base_url: 'http://api.plain-http.test/v1' }),
  provider('no-url', { base_url: '' }),
  provider('not-chat', { flags: ['not-chat'] }),
  provider('unconfirmed', { flags: ['base-url-unconfirmed', 'limited-time'] }),
  provider('no-models', {}),
  provider('only-excluded', {}),
];

const MODELS: Record<string, unknown>[] = [
  model('zeta', 'plain-model', { name: 'Plain' }),
  model('zeta', 'Big-Coder-1', { name: 'Coder', context: null, vision: true }),
  model('zeta', 'plain-model', { name: 'Duplicate of plain' }),
  model('zeta', 'zeta-embed-1', { name: 'Embedding typed as chat' }),
  model('zeta', 'zeta-image', { type: 'image' }),
  model('zeta', 'apple', { name: 'Apple' }),
  model('alpha', 'alpha-1'),
  model('beta', 'beta-1'),
  model('logs', 'logs-1'),
  model('free-gate', 'gate-1'),
  model('capped', 'capped-1'),
  model('walled', 'walled-1'),
  model('known-limits', 'known-1'),
  model('idless-web', ''),
  model('idless-dark', ''),
  model('not-compatible', 'x'),
  model('placeholder', 'x'),
  model('plain-http', 'x'),
  model('no-url', 'x'),
  model('not-chat', 'x'),
  model('unconfirmed', 'x'),
  model('only-excluded', 'only-guard-1'),
  model('only-excluded', 'only-speech', { type: 'speech' }),
];

const OVERLAY = {
  checked: '2026-12-24',
  browser: {
    zeta: { chat: 'yes' },
    alpha: { chat: 'no' },
    'free-gate': { chat: 'yes' },
    capped: { chat: 'yes' },
    walled: { chat: 'no' },
    'idless-web': { chat: 'yes' },
    'known-limits': { chat: 'yes' },
  },
  keyless: {
    'free-gate': { auth: 'optional', discover: 'kilo', limits: { rph: 200 }, limitsText: '200 requests an hour, no account needed', note: 'No key needed.', trains: true },
    capped: { auth: 'optional', discover: 'openai', note: 'One request per model without a key.', autoRoute: false },
    walled: { auth: 'none', discover: 'openai', note: 'Works through the bridge.' },
  },
  limits: { 'known-limits': { rpm: 12, tpd: 5000 } },
  discover: { beta: 'openrouter' },
  rank: [
    ['coder', 76],
    ['plain', 55],
  ],
  exclude_models: ['guard', 'embed'],
  local: [
    { id: 'ollama', name: 'Ollama (on this computer)', baseUrl: 'http://localhost:11434/v1', discover: 'ollama', keyUrl: 'https://ollama.com', note: 'Local.' },
    { id: 'elsewhere', name: 'Not local', baseUrl: 'https://models.elsewhere.test/v1', discover: 'openai' },
  ],
};

const build = (): Catalog => tool.buildCatalog(PROVIDERS, MODELS, OVERLAY).catalog;
const find = (catalog: Catalog, id: string): ProviderDef => {
  const def = catalog.providers.find((p) => p.id === id);
  if (!def) throw new Error(`${id} is not in the catalog`);
  return def;
};

/* ────────────────────────────── limits ────────────────────────────── */

describe('parseLimits', () => {
  const accepted: [string, string, Limits][] = [
    ['30 RPM', '', { rpm: 30 }],
    ['20 requests/minute', '', { rpm: 20 }],
    ['60 requests/min and 5 concurrent requests per end user', '', { rpm: 60 }],
    ['200 requests/hour per IP on free models', '', { rph: 200 }],
    ['', '500 requests/day', { rpd: 500 }],
    ['30 RPM', '1,000 requests/day', { rpm: 30, rpd: 1000 }],
    ['8K TPM', '', { tpm: 8000 }],
    ['6000 TPM', '', { tpm: 6000 }],
    ['30 rpm', '', { rpm: 30 }],
    ['30 RPM', '30 RPM', { rpm: 30 }],
    ['1,000 RPM, 1M input tokens/min, 100K output tokens/min (Free Tier)', 'No daily cap: one-time 100M token grant', { rpm: 1000 }],
    ['Free key: 100 RPM, 100K TPM (embeddings); IP limit 10,000 req/60s', 'Token-based', { rpm: 100, tpm: 100000 }],
    ['5 RPM, 30K uncached / 90K total TPM, 1M tokens per hour and per day (Free Trial)', '1M tokens/day', { rpm: 5 }],
    ['10 requests/minute per key; max 4,096 output tokens per request', '', { rpm: 10 }],
    ['5 requests/minute (free models)', '50 requests/day per account shared across free models, reset 07:00 WIB', { rpm: 5, rpd: 50 }],
    ['20 requests/minute', '50 requests/day (up to 1000 with $10 topup)', { rpm: 20, rpd: 50 }],
    ['60 requests/min and 1,800/hour per account (100/min, 3,000/hour per IP)', 'Free allowance, resets on a rolling 7-day period', { rpm: 60 }],
  ];
  test.each(accepted)('reads %j + %j', (rateLimit, quota, expected) => {
    expect(tool.parseLimits(rateLimit, quota)).toEqual(expected);
  });

  const refused: [string, string][] = [
    ['Tier 1 (free): 20-200 RPM', 'Tier 1: 50-500 free-model requests/day (varies by model)'],
    ['20 to 200 RPM', ''],
    ['20–200 RPM', ''],
    ['About 30 RPM per account (video 2 RPM), per third-party listings', 'Not published'],
    ['~40 RPM (varies per model, not published)', ''],
    ['~1 request/second (Flash models)', '~1,000 requests/day (Flash tier)'],
    ['Varies by model', '10,000 neurons/day'],
    ['30 RPM; 8K TPM on most chat models (varies by model)', '1,000 requests/day and 200K tokens/day on gpt-oss / Qwen (varies by model)'],
    ['15 RPM (Basic unverified); 120 RPM (Basic verified); may vary by model', ''],
    ['20 RPM per account, 30 RPM per API key, 120 RPM per IP, 8 concurrent requests per key', ''],
    ['10 RPM (no payment method) / up to 6,000 RPM (with card + credits)', 'Credit-based'],
    ['Up to 500 RPM and 1M TPM for the listed models (not guaranteed)', ''],
    ['Tier 0: adaptive (60 RPM from Tier 1)', 'Credit-based'],
    ['Anonymous: 10/min, 30/hr per IP; with free key: 240/min, 10,000/hr', 'Anonymous: 100 requests/day per IP'],
    ['2 RPM per IP per model (anonymous, free); 400 RPM with a key (pay-as-you-go)', 'Unspecified'],
    ['2.5 RPM', ''],
    ['0 RPM', ''],
    ['1,00 RPM', ''],
    ['120 calls/minute per key for each kind of call', ''],
    ['100 managed requests per day', '5,000 requests per month'],
    ['', '1M tokens/day'],
    ['1M TPM', ''],
    ['Not published', 'Not published'],
    ['30 RPM', '60 RPM'],
    ['', ''],
  ];
  test.each(refused)('takes nothing from %j + %j', (rateLimit, quota) => {
    expect(tool.parseLimits(rateLimit, quota)).toEqual({});
  });

  test('copes with values that are not text', () => {
    expect(tool.parseLimits(null, undefined)).toEqual({});
    expect(tool.parseLimits(30, { rpm: 30 })).toEqual({});
  });
});

describe('limitsText', () => {
  test('joins both fields and leaves out the ones that say nothing', () => {
    expect(tool.limitsText('20 requests/minute', '1,000 API calls/month (trial key)')).toBe('20 requests/minute · 1,000 API calls/month (trial key)');
    expect(tool.limitsText('Not published', 'Unspecified')).toBe('');
    expect(tool.limitsText('30 RPM', 'Not published')).toBe('30 RPM');
    expect(tool.limitsText('not published.', '100 free calls/day')).toBe('100 free calls/day');
    expect(tool.limitsText('', '')).toBe('');
    expect(tool.limitsText(null, undefined)).toBe('');
    expect(tool.limitsText('Credit-based', 'Credit-based')).toBe('Credit-based');
    expect(tool.limitsText('Not published (trial)', '')).toBe('Not published (trial)');
  });

  test('cuts long text to 160 characters', () => {
    const long = tool.limitsText('a'.repeat(100), 'b'.repeat(100));
    expect(long).toHaveLength(160);
    expect(long.endsWith('…')).toBe(true);
    expect(tool.limitsText('a'.repeat(80), 'b'.repeat(77))).toHaveLength(160);
  });

  test('removes a backslash left in front of a quote', () => {
    expect(tool.limitsText('Not published (\\"beta\\" only)', '')).toBe('Not published ("beta" only)');
  });
});

/* ────────────────────────────── which providers and models are kept ────────────────────────────── */

describe('buildCatalog', () => {
  test('keeps only providers a page can use for chat', () => {
    const { catalog, dropped } = tool.buildCatalog(PROVIDERS, MODELS, OVERLAY);
    expect(catalog.providers.map((p) => p.id)).toEqual([
      'capped',
      'free-gate',
      'walled',
      'idless-web',
      'known-limits',
      'logs',
      'zeta',
      'beta',
      'alpha',
      'ollama',
    ]);
    expect(Object.fromEntries(dropped.map((d) => [d.id, d.reason]))).toEqual({
      'idless-dark': 'chat models listed without ids, and no way to look them up',
      'not-compatible': 'not OpenAI-compatible',
      placeholder: 'no fixed https base URL',
      'plain-http': 'no fixed https base URL',
      'no-url': 'no fixed https base URL',
      'not-chat': 'flagged not-chat',
      unconfirmed: 'flagged base-url-unconfirmed',
      'no-models': 'no chat model',
      'only-excluded': 'no chat model',
    });
  });

  test('sorts by tier, then by name', () => {
    expect(build().providers.map((p) => p.tier)).toEqual([
      'keyless',
      'keyless',
      'keyless',
      'permanent',
      'permanent',
      'permanent',
      'permanent',
      'renewable',
      'trial',
      'local',
    ]);
  });

  test('fills in every field of a plain provider', () => {
    expect(find(build(), 'zeta')).toEqual({
      id: 'zeta',
      name: 'ZETA',
      baseUrl: 'https://api.zeta.test/v1',
      auth: 'bearer',
      tier: 'permanent',
      signup: 'email',
      keyUrl: 'https://zeta.test/keys',
      browser: 'yes',
      limits: { rpm: 30, rpd: 500 },
      limitsText: '30 RPM · 500 requests/day',
      discover: 'openai',
      models: [
        { id: 'Big-Coder-1', name: 'Coder', context: 0, tools: 'unknown', vision: true, rank: 76, trains: false },
        { id: 'plain-model', name: 'Plain', context: 128000, tools: 'unknown', vision: false, rank: 55, trains: false },
        { id: 'apple', name: 'Apple', context: 128000, tools: 'unknown', vision: false, rank: 40, trains: false },
      ],
      verified: '2026-12-01',
    });
  });

  test('models: chat only, no excluded ids, no duplicates, best rank first', () => {
    const ids = find(build(), 'zeta').models.map((m) => m.id);
    expect(ids).toEqual(['Big-Coder-1', 'plain-model', 'apple']);
  });

  test('sign-up and tier follow the list, and the overlay for keyless providers', () => {
    const catalog = build();
    expect(find(catalog, 'alpha')).toMatchObject({ tier: 'trial', signup: 'card', browser: 'no', discover: 'none', auth: 'bearer' });
    expect(find(catalog, 'beta')).toMatchObject({ tier: 'renewable', signup: 'phone', browser: 'unknown', discover: 'openrouter' });
    expect(find(catalog, 'free-gate')).toMatchObject({
      tier: 'keyless',
      auth: 'optional',
      signup: 'none',
      discover: 'kilo',
      limits: { rph: 200 },
      limitsText: '200 requests an hour, no account needed',
      notes: 'No key needed.',
      trains: true,
    });
    expect(find(catalog, 'walled')).toMatchObject({ tier: 'keyless', auth: 'none', signup: 'none', browser: 'no', notes: 'Works through the bridge.' });
  });

  test('a provider that trains marks its models too', () => {
    const catalog = build();
    expect(find(catalog, 'logs').trains).toBe(true);
    expect(find(catalog, 'logs').models.every((m) => m.trains === true)).toBe(true);
    expect(find(catalog, 'free-gate').models.every((m) => m.trains === true)).toBe(true);
    expect(find(catalog, 'zeta').trains).toBeUndefined();
  });

  test('limits: the overlay wins, then the text, and unclear text gives none', () => {
    const catalog = build();
    expect(find(catalog, 'known-limits').limits).toEqual({ rpm: 12, tpd: 5000 });
    expect(find(catalog, 'capped').limits).toBeUndefined();
    expect(find(catalog, 'alpha').limits).toBeUndefined();
    expect(find(catalog, 'alpha').limitsText).toBeUndefined();
  });

  test('keyless entries that must not be used without a key are listed apart', () => {
    const catalog = build();
    expect(catalog.noAutoWithoutKey).toEqual(['capped']);
    expect(find(catalog, 'capped').notes).toBe('One request per model without a key.');
  });

  test('a provider whose models have no ids stays only when its list can be looked up', () => {
    const catalog = build();
    expect(find(catalog, 'idless-web')).toMatchObject({ discover: 'openai', models: [] });
    expect(catalog.providers.some((p) => p.id === 'idless-dark')).toBe(false);
  });

  test('adds local providers, and only ones on this computer', () => {
    const { catalog, warnings } = tool.buildCatalog(PROVIDERS, MODELS, OVERLAY);
    expect(find(catalog, 'ollama')).toEqual({
      id: 'ollama',
      name: 'Ollama (on this computer)',
      baseUrl: 'http://localhost:11434/v1',
      auth: 'none',
      tier: 'local',
      signup: 'none',
      keyUrl: 'https://ollama.com',
      browser: 'yes',
      discover: 'ollama',
      models: [],
      notes: 'Local.',
    });
    expect(catalog.providers.some((p) => p.id === 'elsewhere')).toBe(false);
    expect(warnings.join('\n')).toContain('elsewhere');
  });

  test('carries the date of the list, the rank table and the exclusions', () => {
    const catalog = build();
    expect(catalog.generated).toBe('2026-12-09');
    expect(catalog.source).toBe('RitOnchain/awesome-free-ai-apis');
    expect(catalog.rank).toEqual([
      ['coder', 76],
      ['plain', 55],
    ]);
    expect(catalog.exclude).toEqual(['guard', 'embed']);
  });

  test('an unknown tier is treated as a trial and reported', () => {
    const { catalog, warnings } = tool.buildCatalog([provider('odd', { tier: 'forever' })], [model('odd', 'm')], OVERLAY);
    expect(find(catalog, 'odd').tier).toBe('trial');
    expect(warnings.join('\n')).toContain('odd');
  });

  test('a link that is not https is left out', () => {
    const { catalog } = tool.buildCatalog([provider('odd', { key_url: 'javascript:alert(1)' })], [model('odd', 'm')], {});
    expect(find(catalog, 'odd').keyUrl).toBeUndefined();
  });

  test('survives input that is not a list', () => {
    const empty = tool.buildCatalog([null, 3, 'x', {}], [null, {}], null).catalog;
    expect(empty.providers).toEqual([]);
    expect(empty.generated).toBe('');
  });
});

/* ────────────────────────────── determinism ────────────────────────────── */

describe('output', () => {
  const writeList = (root: string, providers: unknown[], models: unknown[]): void => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'providers.json'), JSON.stringify(providers));
    writeFileSync(join(root, 'data', 'models.json'), JSON.stringify(models));
  };

  test('running twice gives the same bytes, in this process and as a command', () => {
    const list = join(dir, 'list');
    const overlay = join(dir, 'overlay.json');
    writeList(list, PROVIDERS, MODELS);
    writeFileSync(overlay, JSON.stringify(OVERLAY));

    const lines: string[] = [];
    const warnings: string[] = [];
    const first = join(dir, 'first.json');
    const second = join(dir, 'second.json');
    expect(tool.main([list, '--out', first, '--overlay', overlay], {}, (l) => lines.push(l), (l) => warnings.push(l))).toBe(0);
    expect(tool.main([list, '--out', second, '--overlay', overlay], {}, (l) => lines.push(l), (l) => warnings.push(l))).toBe(0);
    const third = join(dir, 'third.json');
    const printed = execFileSync(process.execPath, [TOOL, '--out', third, '--overlay', overlay], {
      env: { ...process.env, AFA_PATH: list },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const bytes = readFileSync(first);
    expect(readFileSync(second).equals(bytes)).toBe(true);
    expect(readFileSync(third).equals(bytes)).toBe(true);
    expect(bytes.toString('utf8')).toBe(tool.serialize(build()));

    expect(printed.trim().split('\n')).toHaveLength(1);
    expect(printed).toBe(`Wrote ${third}: 10 providers (3 keyless, 4 permanent, 1 renewable, 1 trial, 1 local), 10 chat models, 5 answer a web page, list verified 2026-12-09.\n`);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('10 providers');
    expect(warnings[0]).toBe('warning: elsewhere: a local provider must be on localhost, left out');
  });

  test('does not depend on the order of the list', () => {
    const backwards = tool.buildCatalog([...PROVIDERS].reverse(), MODELS, OVERLAY).catalog;
    expect(tool.serialize(backwards)).toBe(tool.serialize(build()));
  });

  test('is JSON with a one-space indent and a final newline', () => {
    const text = tool.serialize(build());
    expect(text.startsWith('{\n "generated": "2026-12-09",\n "source": ')).toBe(true);
    expect(text.endsWith('}\n')).toBe(true);
    expect(JSON.parse(text)).toEqual(build());
  });

  test('--check tells whether a file is up to date', () => {
    const list = join(dir, 'check-list');
    const overlay = join(dir, 'check-overlay.json');
    const out = join(dir, 'check.json');
    writeList(list, PROVIDERS, MODELS);
    writeFileSync(overlay, JSON.stringify(OVERLAY));
    const quiet = (): void => undefined;
    expect(tool.main([list, '--out', out, '--overlay', overlay, '--check'], {}, quiet, quiet)).toBe(1);
    expect(tool.main([list, '--out', out, '--overlay', overlay], {}, quiet, quiet)).toBe(0);
    expect(tool.main([list, '--out', out, '--overlay', overlay, '--check'], {}, quiet, quiet)).toBe(0);
    writeFileSync(out, `${readFileSync(out, 'utf8')} `);
    expect(tool.main([list, '--out', out, '--overlay', overlay, '--check'], {}, quiet, quiet)).toBe(1);
  });

  test('says what is wrong when the list is missing', () => {
    const errors: string[] = [];
    expect(tool.main([join(dir, 'nowhere')], {}, () => undefined, (l) => errors.push(l))).toBe(2);
    expect(errors[0]).toContain('No data/providers.json');
    expect(tool.main(['--nope'], {}, () => undefined, (l) => errors.push(l))).toBe(2);
  });
});

/* ────────────────────────────── the file that ships ────────────────────────────── */

describe('the committed catalog.json', () => {
  const catalog = JSON.parse(readFileSync(COMMITTED, 'utf8')) as Catalog;
  const tierOrder = ['keyless', 'permanent', 'renewable', 'trial', 'local'];
  const byId = (id: string): ProviderDef => find(catalog, id);

  test('is exactly what the generator writes', () => {
    expect(readFileSync(COMMITTED, 'utf8')).toBe(tool.serialize(catalog));
  });

  test('has a date, a source and providers in order', () => {
    expect(catalog.generated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(catalog.source).toBe('RitOnchain/awesome-free-ai-apis');
    expect(catalog.providers.length).toBeGreaterThan(40);
    const order = catalog.providers.map((p) => `${tierOrder.indexOf(p.tier)}|${p.name.toLowerCase()}`);
    expect(order).toEqual([...order].sort());
    expect(new Set(catalog.providers.map((p) => p.id)).size).toBe(catalog.providers.length);
  });

  test('every provider can be called as it stands', () => {
    for (const p of catalog.providers) {
      expect(p.baseUrl, p.id).not.toMatch(/[{}\s]|\/$/);
      if (p.tier === 'local') {
        expect(p.baseUrl, p.id).toMatch(/^http:\/\/localhost:\d+\/v1$/);
        expect(p).toMatchObject({ auth: 'none', signup: 'none', browser: 'yes', models: [] });
      } else {
        expect(p.baseUrl, p.id).toMatch(/^https:\/\//);
        expect(p.models.length > 0 || p.discover !== 'none', p.id).toBe(true);
      }
      expect(['none', 'optional', 'bearer'], p.id).toContain(p.auth);
      expect(tierOrder, p.id).toContain(p.tier);
      expect(['none', 'email', 'phone', 'card'], p.id).toContain(p.signup);
      expect(['yes', 'no', 'unknown'], p.id).toContain(p.browser);
      expect(['kilo', 'openrouter', 'openai', 'ollama', 'none'], p.id).toContain(p.discover);
      if (p.keyUrl !== undefined) expect(p.keyUrl, p.id).toMatch(/^https:\/\//);
      if (p.limitsText !== undefined) expect(p.limitsText.length, p.id).toBeLessThanOrEqual(160);
      expect(p.tier === 'keyless', p.id).toBe(p.auth !== 'bearer' && p.tier !== 'local');
      if (p.tier === 'keyless') expect(p.signup, p.id).toBe('none');
    }
  });

  test('every model is a chat model with a usable id, best rank first', () => {
    for (const p of catalog.providers) {
      const ids = p.models.map((m) => m.id);
      expect(new Set(ids).size, p.id).toBe(ids.length);
      for (const m of p.models) {
        expect(m.id.trim(), p.id).toBe(m.id);
        expect(m.id.length, p.id).toBeGreaterThan(0);
        expect(catalog.exclude.some((pattern) => m.id.toLowerCase().includes(pattern)), `${p.id} ${m.id}`).toBe(false);
        expect(m.tools).toBe('unknown');
        expect(m.rank, `${p.id} ${m.id}`).toBe(rankOf(m.id));
        expect(Number.isInteger(m.context) && m.context >= 0, `${p.id} ${m.id}`).toBe(true);
        expect(m.trains, `${p.id} ${m.id}`).toBe(p.trains === true);
      }
      const ranks = p.models.map((m) => m.rank);
      expect(ranks, p.id).toEqual([...ranks].sort((a, b) => b - a));
    }
  });

  test('holds what the live checks found', () => {
    expect(byId('kilo-ai-gateway')).toMatchObject({
      baseUrl: 'https://ai-gateway.kilo.ai/api/v1',
      tier: 'keyless',
      auth: 'optional',
      signup: 'none',
      browser: 'yes',
      discover: 'kilo',
      limits: { rph: 200 },
      trains: true,
    });
    expect(byId('ovh-ai-endpoints')).toMatchObject({ tier: 'keyless', auth: 'optional', browser: 'yes' });
    expect(catalog.noAutoWithoutKey).toContain('ovh-ai-endpoints');
    expect(byId('blockrun')).toMatchObject({ tier: 'keyless', auth: 'none', browser: 'no' });
    expect(byId('groq')).toMatchObject({ tier: 'permanent', auth: 'bearer', browser: 'yes', signup: 'email' });
    expect(byId('openrouter').discover).toBe('openrouter');
    expect(byId('nvidia-nim').browser).toBe('no');
    expect(byId('ollama').discover).toBe('ollama');
    expect(byId('lmstudio').discover).toBe('openai');
  });

  test('leaves out what a page cannot use', () => {
    const ids = catalog.providers.map((p) => p.id);
    for (const gone of ['cloudflare-workers-ai', 'mixedbread', 'beatapi', 'wallaby', 'replicate', 'voyage-ai', 'krafton-raon']) expect(ids).not.toContain(gone);
  });

  test('is what the app loads, field for field', () => {
    expect(baseCatalog()).toEqual(catalog.providers);
    expect(RANK_TABLE).toEqual(catalog.rank);
    expect(EXCLUDE_PATTERNS).toEqual(catalog.exclude);
    expect([...NO_AUTO_WITHOUT_KEY]).toEqual(catalog.noAutoWithoutKey);
  });
});
