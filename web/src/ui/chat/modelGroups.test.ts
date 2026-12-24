import { describe, expect, it } from 'vitest';
import type { RouteInfo } from '../../contracts';
import { accessOf, groupRoutes } from './modelGroups';

const route = (provider: string, model: string, rank: number, over: Partial<RouteInfo> = {}): RouteInfo => ({
  key: `${provider}::${model}`,
  provider,
  model,
  providerName: provider.toUpperCase(),
  modelName: model,
  rank,
  context: 128000,
  maxOutput: 8192,
  tools: 'native',
  limits: {},
  ready: true,
  trains: false,
  ...over,
});

const views = [
  { def: { id: 'kilo', tier: 'keyless' as const }, hasKey: false },
  { def: { id: 'groq', tier: 'permanent' as const }, hasKey: true },
  { def: { id: 'ollama', tier: 'local' as const }, hasKey: false },
];

describe('accessOf', () => {
  it('tells how a provider is reached', () => {
    expect(accessOf(views[0])).toBe('none');
    expect(accessOf(views[1])).toBe('key');
    expect(accessOf(views[2])).toBe('local');
    expect(accessOf(undefined)).toBeNull();
  });

  it('says "your key" for a keyless provider that has a key saved', () => {
    expect(accessOf({ def: { tier: 'keyless' }, hasKey: true })).toBe('key');
  });
});

describe('groupRoutes', () => {
  const routes = [route('groq', 'big', 90), route('kilo', 'auto', 78), route('kilo', 'flint', 76), route('ollama', 'qwen', 60), route('groq', 'small', 40)];

  it('puts the providers that need no key on top, then your keys, then this computer', () => {
    expect(groupRoutes(routes, views).map((g) => g.provider)).toEqual(['kilo', 'groq', 'ollama']);
    expect(groupRoutes(routes, views).map((g) => g.access)).toEqual(['none', 'key', 'local']);
  });

  it('keeps the routes of a provider together, best first', () => {
    const groups = groupRoutes(routes, views);
    expect(groups[0]!.routes.map((r) => r.model)).toEqual(['auto', 'flint']);
    expect(groups[1]!.routes.map((r) => r.model)).toEqual(['big', 'small']);
  });

  it('orders providers of the same kind by their best model', () => {
    const more = [route('a', 'm1', 50), route('b', 'm2', 70)];
    const noKeys = [
      { def: { id: 'a', tier: 'keyless' as const }, hasKey: false },
      { def: { id: 'b', tier: 'keyless' as const }, hasKey: false },
    ];
    expect(groupRoutes(more, noKeys).map((g) => g.provider)).toEqual(['b', 'a']);
  });

  it('leaves out routes that are not ready', () => {
    expect(groupRoutes([route('kilo', 'auto', 78, { ready: false })], views)).toEqual([]);
  });

  it('filters by model name, model id or provider name, every word', () => {
    expect(groupRoutes(routes, views, 'flint').flatMap((g) => g.routes.map((r) => r.model))).toEqual(['flint']);
    expect(groupRoutes(routes, views, 'GROQ').flatMap((g) => g.routes.map((r) => r.model))).toEqual(['big', 'small']);
    expect(groupRoutes(routes, views, 'groq big').flatMap((g) => g.routes.map((r) => r.model))).toEqual(['big']);
    expect(groupRoutes(routes, views, 'nothing')).toEqual([]);
  });

  it('still lists a route whose provider is not in the list, last', () => {
    const groups = groupRoutes([...routes, route('mystery', 'm', 99)], views);
    expect(groups.at(-1)).toMatchObject({ provider: 'mystery', access: null });
  });
});
