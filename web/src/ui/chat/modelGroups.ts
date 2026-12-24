/** How the model picker orders and filters the ready routes. Pure. */
import type { ProviderDef, RouteInfo } from '../../contracts';

/** How a provider is reached: without a key, with the user's key, or on this computer. */
export type Access = 'none' | 'key' | 'local';

export interface RouteGroup {
  provider: string;
  name: string;
  access: Access | null;
  routes: RouteInfo[];
}

export const ACCESS_WORDS: Record<Access, string> = { none: 'No key needed', key: 'Your key', local: 'On this computer' };

export function accessOf(view: { def: Pick<ProviderDef, 'tier'>; hasKey: boolean } | undefined): Access | null {
  if (!view) return null;
  if (view.def.tier === 'local') return 'local';
  return view.hasKey ? 'key' : 'none';
}

const ACCESS_ORDER: (Access | null)[] = ['none', 'key', 'local', null];

/**
 * Ready routes, grouped by provider. Providers that need no key come first, then the ones using the user's key,
 * then models on this computer; inside each class the provider with the best model leads. The routes of a group
 * keep the order they came in, which is best first.
 */
export function groupRoutes(routes: readonly RouteInfo[], views: readonly { def: Pick<ProviderDef, 'id' | 'tier'>; hasKey: boolean }[], query = ''): RouteGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const groups = new Map<string, RouteGroup>();
  for (const route of routes) {
    if (!route.ready) continue;
    const hay = `${route.modelName}\n${route.model}\n${route.providerName}`.toLowerCase();
    if (!words.every((w) => hay.includes(w))) continue;
    let group = groups.get(route.provider);
    if (!group) {
      group = { provider: route.provider, name: route.providerName, access: accessOf(views.find((v) => v.def.id === route.provider)), routes: [] };
      groups.set(route.provider, group);
    }
    group.routes.push(route);
  }
  const best = (g: RouteGroup): number => g.routes.reduce((top, r) => Math.max(top, r.rank), 0);
  return [...groups.values()].sort((a, b) => ACCESS_ORDER.indexOf(a.access) - ACCESS_ORDER.indexOf(b.access) || best(b) - best(a) || a.name.localeCompare(b.name));
}
