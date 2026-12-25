import { describe, expect, it } from 'vitest';
import type { ProviderDef } from '../../contracts';
import {
  CHECK_STALE_DAYS,
  SELF_HOST_NOTE,
  checkedWords,
  cleanBaseUrl,
  endpointProblem,
  errorWords,
  matchesProvider,
  providerRank,
  providerStatus,
  signupWords,
  sortProviders,
  tierWords,
  usageWords,
} from './providerStatus';

const def = (over: Partial<ProviderDef> = {}): ProviderDef => ({
  id: 'p',
  name: 'P',
  baseUrl: 'https://p.example/v1',
  auth: 'bearer',
  tier: 'permanent',
  signup: 'email',
  browser: 'yes',
  discover: 'openai',
  models: [],
  ...over,
});

const view = (over: Partial<ProviderDef> = {}, state: { hasKey?: boolean; enabled?: boolean; ready?: boolean } = {}) => ({
  def: def(over),
  hasKey: state.hasKey ?? false,
  enabled: state.enabled ?? true,
  ready: state.ready ?? false,
});

describe('providerStatus', () => {
  it('says why a provider is ready', () => {
    expect(providerStatus(view({ tier: 'keyless', auth: 'optional' }, { ready: true }))).toEqual({ kind: 'ready', label: 'Ready: no key needed' });
    expect(providerStatus(view({}, { ready: true, hasKey: true }))).toEqual({ kind: 'ready', label: 'Ready: your key' });
    expect(providerStatus(view({ tier: 'local', auth: 'none' }, { ready: true }))).toEqual({ kind: 'ready', label: 'Ready: on this computer' });
  });

  it('prefers "your key" when a keyless provider also has a key saved', () => {
    expect(providerStatus(view({ tier: 'keyless', auth: 'optional' }, { ready: true, hasKey: true })).label).toBe('Ready: your key');
  });

  it('asks for a key when that is all that is missing', () => {
    expect(providerStatus(view())).toEqual({ kind: 'needs-key', label: 'Needs a free key' });
    expect(providerStatus(view({ auth: 'optional', tier: 'keyless' })).kind).toBe('needs-key');
    expect(providerStatus(view({ browser: 'unknown' })).kind).toBe('needs-key');
  });

  it('says a provider needs self-hosting when it does not answer web pages', () => {
    expect(providerStatus(view({ browser: 'no' }))).toEqual({ kind: 'selfhost', label: 'Needs self-hosting', detail: SELF_HOST_NOTE });
    expect(providerStatus(view({ browser: 'no' }, { hasKey: true })).kind).toBe('selfhost');
  });

  it('shows a blocked provider as ready once something makes it reachable', () => {
    expect(providerStatus(view({ browser: 'no' }, { ready: true, hasKey: true })).label).toBe('Ready: your key');
  });

  it('says a local server is not running', () => {
    const status = providerStatus(view({ tier: 'local', auth: 'none', signup: 'none' }));
    expect(status.kind).toBe('local-off');
    expect(status.label).toBe('On this computer: not running');
  });

  it('lets "off" win over everything else', () => {
    expect(providerStatus(view({}, { enabled: false, ready: true, hasKey: true }))).toEqual({ kind: 'off', label: 'Off' });
    expect(providerStatus(view({ browser: 'no' }, { enabled: false })).kind).toBe('off');
    expect(providerStatus(view({ tier: 'local' }, { enabled: false })).kind).toBe('off');
  });

  it('has a plain answer for a keyless provider that is not ready', () => {
    expect(providerStatus(view({ auth: 'none', tier: 'keyless' })).kind).toBe('unavailable');
  });
});

describe('words', () => {
  it('describes the sign-up effort', () => {
    expect(signupWords('none')).toBe('No sign-up needed');
    expect(signupWords('email')).toBe('Email only');
    expect(signupWords('phone')).toBe('Needs a phone check');
    expect(signupWords('card')).toBe('Needs a card on file');
  });

  it('never calls a tier unlimited', () => {
    for (const tier of ['keyless', 'permanent', 'renewable', 'trial', 'local', 'custom'] as const) {
      expect(tierWords(tier)).not.toMatch(/unlimited|forever/i);
      expect(tierWords(tier).length).toBeGreaterThan(3);
    }
  });

  it('sums up the use so far', () => {
    expect(usageWords(undefined)).toBeNull();
    expect(usageWords({ provider: 'p', minute: 0, hour: 0, day: 0, tokensDay: 0, cooldownMs: 0 })).toBeNull();
    expect(usageWords({ provider: 'p', minute: 2, hour: 37, day: 112, tokensDay: 412000, cooldownMs: 0 })).toBe('37 requests this hour · 112 today · 412k tokens today');
    expect(usageWords({ provider: 'p', minute: 1, hour: 1, day: 1, tokensDay: 0, cooldownMs: 0 })).toBe('1 request this hour');
    expect(usageWords({ provider: 'p', minute: 0, hour: 0, day: 9, tokensDay: 0, cooldownMs: 0 })).toBe('9 requests today');
  });

  it('explains a rest in a few words, or stays quiet', () => {
    expect(errorWords('rate_short')).toBe('It hit a short-term limit');
    expect(errorWords('auth')).toBe('The key was refused');
    expect(errorWords('aborted')).toBeNull();
    expect(errorWords(undefined)).toBeNull();
  });
});

describe('matchesProvider', () => {
  const kilo = view({ id: 'kilo-ai-gateway', name: 'Kilo AI Gateway', tier: 'keyless', auth: 'optional', models: [{ id: 'kilo-auto/free', name: 'Auto Free', context: 256000, tools: 'native', rank: 78 }] }, { ready: true });
  const groq = view({ id: 'groq', name: 'Groq' });
  const nim = view({ id: 'nvidia-nim', name: 'NVIDIA NIM', browser: 'no', signup: 'phone' });
  const ollama = view({ id: 'ollama', name: 'Ollama (on this computer)', tier: 'local', auth: 'none' });

  it('applies the quick filters', () => {
    const pass = (filter: Parameters<typeof matchesProvider>[1]) => [kilo, groq, nim, ollama].filter((v) => matchesProvider(v, filter, '')).map((v) => v.def.id);
    expect(pass('all')).toEqual(['kilo-ai-gateway', 'groq', 'nvidia-nim', 'ollama']);
    expect(pass('ready')).toEqual(['kilo-ai-gateway']);
    expect(pass('needs-key')).toEqual(['groq']);
    expect(pass('selfhost')).toEqual(['nvidia-nim']);
    expect(pass('local')).toEqual(['ollama']);
  });

  it('searches the name, the id and the model names', () => {
    expect(matchesProvider(kilo, 'all', 'kilo')).toBe(true);
    expect(matchesProvider(kilo, 'all', 'GATEWAY')).toBe(true);
    expect(matchesProvider(kilo, 'all', 'auto free')).toBe(true);
    expect(matchesProvider(kilo, 'all', 'kilo-auto')).toBe(true);
    expect(matchesProvider(kilo, 'all', 'groq')).toBe(false);
    expect(matchesProvider(kilo, 'all', '   ')).toBe(true);
  });

  it('needs every word to match, and both the filter and the words', () => {
    expect(matchesProvider(kilo, 'all', 'kilo nope')).toBe(false);
    expect(matchesProvider(kilo, 'needs-key', 'kilo')).toBe(false);
  });
});

describe('sortProviders', () => {
  const list = [
    view({ id: 'off', name: 'A off' }, { enabled: false, ready: true, hasKey: true }),
    view({ id: 'selfhost', name: 'B blocked', browser: 'no' }),
    view({ id: 'phone', name: 'C phone', signup: 'phone' }),
    view({ id: 'local', name: 'D local', tier: 'local', auth: 'none' }),
    view({ id: 'email-trial', name: 'E trial', tier: 'trial' }),
    view({ id: 'email', name: 'F email' }),
    view({ id: 'keyed', name: 'G keyed' }, { ready: true, hasKey: true }),
    view({ id: 'keyless', name: 'H keyless', tier: 'keyless', auth: 'optional' }, { ready: true }),
  ];

  it('puts ready first, then a quick email sign-up, and switched-off last', () => {
    expect(sortProviders(list).map((v) => v.def.id)).toEqual(['keyless', 'keyed', 'email', 'email-trial', 'local', 'phone', 'selfhost', 'off']);
  });

  it('does not change the list it was given', () => {
    const before = list.map((v) => v.def.id);
    sortProviders(list);
    expect(list.map((v) => v.def.id)).toEqual(before);
  });

  it('breaks ties by the best model, then by name', () => {
    const model = (rank: number) => [{ id: 'm', name: 'M', context: 0, tools: 'native' as const, rank }];
    const tied = [view({ id: 'z', name: 'Zed' }), view({ id: 'a', name: 'Abc' }), view({ id: 'm', name: 'Mid', models: model(70) })];
    expect(sortProviders(tied).map((v) => v.def.id)).toEqual(['m', 'a', 'z']);
  });

  it('ranks an unknown browser answer below a known good one', () => {
    expect(providerRank(view({ browser: 'unknown' }))).toBeGreaterThan(providerRank(view({ browser: 'yes' })));
  });
});

describe('checkedWords', () => {
  const day = (y: number, m: number, d: number): Date => new Date(Date.UTC(y, m - 1, d));

  it('shows the date of a recent check without a warning', () => {
    expect(checkedWords('2026-12-10', day(2026, 12, 24))).toBe('Checked 2026-12-10');
    expect(checkedWords('2026-12-24', day(2026, 12, 24))).toBe('Checked 2026-12-24');
    expect(checkedWords('2027-01-01', day(2026, 12, 24))).toBe('Checked 2027-01-01');
  });

  it('warns when the check is older than the limit', () => {
    expect(checkedWords('2026-12-10', day(2026, 12, 10 + CHECK_STALE_DAYS))).toBe('Checked 2026-12-10');
    expect(checkedWords('2026-12-10', day(2026, 12, 11 + CHECK_STALE_DAYS))).toBe(
      `Checked 2026-12-10 (over ${CHECK_STALE_DAYS} days ago, may be out of date)`,
    );
    expect(checkedWords('2026-12-10', day(2027, 1, 20))).toMatch(/may be out of date/);
  });

  it('returns null when there is no usable date', () => {
    expect(checkedWords(undefined, day(2026, 12, 24))).toBeNull();
    expect(checkedWords('', day(2026, 12, 24))).toBeNull();
    expect(checkedWords('last week', day(2026, 12, 24))).toBeNull();
    expect(checkedWords('2026-02-31', day(2026, 12, 24))).toBeNull();
    expect(checkedWords('2026-12-10', day(2026, 12, 24))).not.toBeNull();
  });
});

describe('own endpoint form', () => {
  const ok = { name: 'My server', baseUrl: 'http://localhost:1234/v1', model: 'qwen3-coder' };

  it('accepts a complete entry', () => {
    expect(endpointProblem(ok)).toBeNull();
    expect(endpointProblem({ ...ok, baseUrl: ' https://llm.example.com/v1/ ' })).toBeNull();
  });

  it('names the first thing that is missing', () => {
    expect(endpointProblem({ ...ok, name: '  ' })).toMatch(/name/);
    expect(endpointProblem({ ...ok, baseUrl: '' })).toMatch(/base URL/);
    expect(endpointProblem({ ...ok, model: '' })).toMatch(/model id/);
  });

  it('refuses anything that is not an http or https address', () => {
    expect(endpointProblem({ ...ok, baseUrl: 'localhost:1234' })).toMatch(/http/);
    expect(endpointProblem({ ...ok, baseUrl: 'javascript:alert(1)' })).toMatch(/http/);
    expect(endpointProblem({ ...ok, baseUrl: 'file:///etc/passwd' })).toMatch(/http/);
    expect(endpointProblem({ ...ok, baseUrl: 'not a url' })).toMatch(/web address/);
  });

  it('keeps a key out of the URL', () => {
    expect(endpointProblem({ ...ok, baseUrl: 'https://user:secret@llm.example.com/v1' })).toMatch(/key field/);
  });

  it('trims the base URL the way the client expects', () => {
    expect(cleanBaseUrl(' https://llm.example.com/v1/ ')).toBe('https://llm.example.com/v1');
    expect(cleanBaseUrl('http://localhost:1234/v1')).toBe('http://localhost:1234/v1');
  });
});
