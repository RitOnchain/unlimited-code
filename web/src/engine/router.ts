/**
 * The never-ending router: which free route answers the next request, and when a resting one is free again.
 * It holds no clock and makes no network calls. ENGINE.md section 8.
 */
import type { ErrorClass, Limits, PickResult, ProviderUsage, RouteInfo, Usage } from '../contracts';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** how long a wrong key rests a provider; cleared when the key changes */
const UNTIL_FIXED = 365 * DAY;
const MAX_TIMES = 5000;

interface RouteState {
  cooldownUntil: number;
  /** failures in a row */
  fails: number;
}

interface ProviderState {
  cooldownUntil: number;
  /** when each request of the last 24 hours was sent, oldest first */
  times: number[];
  /** [time, tokens] of each answered request of the last 24 hours, oldest first */
  tokens: [number, number][];
  lastError?: ErrorClass;
}

export interface RouterSnapshot {
  v: 1;
  routes: Record<string, RouteState>;
  providers: Record<string, ProviderState>;
}

export interface PickNeed {
  /** estimated size of the request */
  inputTokens: number;
  /** a route key the user chose; when it can be used it is the only candidate */
  pinned?: string;
  /** the route in use, preferred while it is free */
  current?: string;
  /** route keys to leave out for now */
  exclude?: string[];
}

const NO_ROUTE = 'No model is set up. Add a free key or start a local model.';
const TOO_LONG = 'This conversation is too long for the models that are set up.';

const backoff = (base: number, fails: number, cap: number): number => Math.min(cap, base * 2 ** Math.min(20, Math.max(0, fails - 1)));

const nextUtcMidnight = (now: number): number => (Math.floor(now / DAY) + 1) * DAY;

export class Router {
  private readonly now: () => number;
  private routes: RouteInfo[] = [];
  private readonly routeState = new Map<string, RouteState>();
  private readonly providerState = new Map<string, ProviderState>();

  constructor(now: () => number) {
    this.now = now;
  }

  /** Replaces the list of routes. State of routes that stay is kept. */
  setRoutes(routes: RouteInfo[]): void {
    this.routes = routes.slice();
    const keep = new Set(routes.map((r) => r.key));
    for (const key of [...this.routeState.keys()]) {
      if (!keep.has(key)) this.routeState.delete(key);
    }
  }

  pick(need: PickNeed): PickResult {
    const now = this.now();
    const exclude = new Set(need.exclude ?? []);
    const ready = this.routes.filter((r) => r.ready);
    const fits = (r: RouteInfo): boolean => r.context === 0 || r.context >= need.inputTokens + 1024;
    let candidates = ready.filter((r) => !exclude.has(r.key) && fits(r));
    if (need.pinned !== undefined) {
      const pinned = candidates.find((r) => r.key === need.pinned);
      if (pinned !== undefined) candidates = [pinned];
    }
    if (candidates.length === 0) {
      return { kind: 'none', reason: ready.length === 0 ? NO_ROUTE : TOO_LONG };
    }

    const freeAt = new Map<string, number>();
    for (const r of candidates) freeAt.set(r.key, this.freeAt(r, need.inputTokens, now));
    const free = candidates.filter((r) => freeAt.get(r.key)! <= now);

    if (free.length > 0) {
      free.sort((a, b) => {
        const ca = a.key === need.current ? 0 : 1;
        const cb = b.key === need.current ? 0 : 1;
        if (ca !== cb) return ca - cb;
        if (a.rank !== b.rank) return b.rank - a.rank;
        const fa = this.route(a.key).fails;
        const fb = this.route(b.key).fails;
        if (fa !== fb) return fa - fb;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });
      return { kind: 'go', route: free[0]! };
    }

    let best = candidates[0]!;
    for (const r of candidates) {
      const t = freeAt.get(r.key)!;
      const bt = freeAt.get(best.key)!;
      if (t < bt || (t === bt && r.rank > best.rank)) best = r;
    }
    return { kind: 'wait', route: best, waitMs: Math.max(250, freeAt.get(best.key)! - now) };
  }

  reportSuccess(key: string, usage: Usage): void {
    const now = this.now();
    this.route(key).fails = 0;
    const p = this.provider(providerOf(key));
    p.lastError = undefined;
    p.times.push(now);
    p.tokens.push([now, Math.max(0, usage.input) + Math.max(0, usage.output)]);
    this.trim(p, now);
  }

  /** Records a failure and returns how long the route now rests, in ms. */
  reportFailure(key: string, cls: ErrorClass, retryAfterMs?: number): number {
    const now = this.now();
    const r = this.route(key);
    const p = this.provider(providerOf(key));
    if (cls === 'aborted' || cls === 'context' || cls === 'filtered') {
      if (cls !== 'aborted') p.lastError = cls;
      return 0;
    }
    r.fails += 1;
    p.lastError = cls;
    let cooldown = 0;
    let wholeProvider = false;

    if (cls === 'rate_short') {
      cooldown = retryAfterMs ?? backoff(15 * SECOND, r.fails, 5 * MINUTE);
      wholeProvider = retryAfterMs !== undefined;
    } else if (cls === 'rate_long') {
      cooldown = retryAfterMs !== undefined ? Math.min(retryAfterMs, 31 * DAY) : nextUtcMidnight(now) - now;
      wholeProvider = retryAfterMs !== undefined;
    } else if (cls === 'auth' || cls === 'payment') {
      cooldown = UNTIL_FIXED;
      wholeProvider = true;
    } else if (cls === 'model_gone') {
      cooldown = DAY;
    } else if (cls === 'overloaded' || cls === 'server') {
      cooldown = backoff(10 * SECOND, r.fails, 10 * MINUTE);
    } else if (cls === 'network') {
      cooldown = backoff(20 * SECOND, r.fails, 10 * MINUTE);
      wholeProvider = true;
    } else {
      cooldown = r.fails >= 3 ? 5 * MINUTE : 0; // bad_request
    }

    if (cls !== 'network') {
      p.times.push(now); // a refused request still counts against most limits
      this.trim(p, now);
    }
    r.cooldownUntil = Math.max(r.cooldownUntil, now + cooldown);
    if (wholeProvider) p.cooldownUntil = Math.max(p.cooldownUntil, now + cooldown);
    return cooldown;
  }

  /** After a key changes: forget the provider's failures so it gets a fresh try. */
  resetProvider(provider: string): void {
    const p = this.provider(provider);
    p.cooldownUntil = 0;
    p.lastError = undefined;
    for (const r of this.routes) {
      if (r.provider !== provider) continue;
      const s = this.route(r.key);
      s.cooldownUntil = 0;
      s.fails = 0;
    }
  }

  usage(): ProviderUsage[] {
    const now = this.now();
    const seen = new Set<string>();
    const out: ProviderUsage[] = [];
    for (const route of this.routes) {
      if (seen.has(route.provider)) continue;
      seen.add(route.provider);
      const p = this.provider(route.provider);
      this.trim(p, now);
      let minute = 0;
      let hour = 0;
      for (const t of p.times) {
        if (t > now - HOUR) hour++;
        if (t > now - MINUTE) minute++;
      }
      let tokensDay = 0;
      for (const [, n] of p.tokens) tokensDay += n;

      let cooldownMs = Math.max(0, p.cooldownUntil - now);
      if (cooldownMs === 0) {
        // the provider itself is fine; it still rests when every one of its usable routes does
        let soonest = Number.POSITIVE_INFINITY;
        let any = false;
        for (const r of this.routes) {
          if (r.provider !== route.provider || !r.ready) continue;
          any = true;
          soonest = Math.min(soonest, Math.max(0, this.route(r.key).cooldownUntil - now));
        }
        if (any && soonest !== Number.POSITIVE_INFINITY) cooldownMs = soonest;
      }
      // a full request window rests the provider just as a cooldown does
      const byLimits = Math.max(0, limitFreeAt(p, route.limits, 0, now) - now);
      if (byLimits > cooldownMs) cooldownMs = byLimits;
      const row: ProviderUsage = { provider: route.provider, minute, hour, day: p.times.length, tokensDay, cooldownMs };
      if (p.lastError !== undefined) row.lastError = p.lastError;
      out.push(row);
    }
    return out;
  }

  snapshot(): RouterSnapshot {
    const routes: Record<string, RouteState> = {};
    for (const [key, s] of this.routeState) routes[key] = { cooldownUntil: s.cooldownUntil, fails: s.fails };
    const providers: Record<string, ProviderState> = {};
    for (const [id, p] of this.providerState) {
      const copy: ProviderState = { cooldownUntil: p.cooldownUntil, times: p.times.slice(), tokens: p.tokens.map(([t, n]) => [t, n]) };
      if (p.lastError !== undefined) copy.lastError = p.lastError;
      providers[id] = copy;
    }
    return { v: 1, routes, providers };
  }

  /** Loads a snapshot. Anything that does not look right is skipped. */
  restore(snapshot: RouterSnapshot): void {
    if (typeof snapshot !== 'object' || snapshot === null || snapshot.v !== 1) return;
    this.routeState.clear();
    this.providerState.clear();
    for (const [key, s] of Object.entries(snapshot.routes ?? {})) {
      if (typeof s?.cooldownUntil !== 'number' || typeof s.fails !== 'number') continue;
      this.routeState.set(key, { cooldownUntil: s.cooldownUntil, fails: s.fails });
    }
    for (const [id, p] of Object.entries(snapshot.providers ?? {})) {
      if (typeof p?.cooldownUntil !== 'number' || !Array.isArray(p.times) || !Array.isArray(p.tokens)) continue;
      const state: ProviderState = {
        cooldownUntil: p.cooldownUntil,
        times: p.times.filter((t) => typeof t === 'number'),
        tokens: p.tokens.filter((e) => Array.isArray(e) && typeof e[0] === 'number' && typeof e[1] === 'number').map(([t, n]) => [t, n]),
      };
      if (p.lastError !== undefined) state.lastError = p.lastError;
      this.providerState.set(id, state);
    }
  }

  /** The earliest time this route may be used: after its own rest, its provider's rest, and every known limit. */
  private freeAt(route: RouteInfo, inputTokens: number, now: number): number {
    const p = this.provider(route.provider);
    this.trim(p, now);
    return Math.max(this.route(route.key).cooldownUntil, p.cooldownUntil, limitFreeAt(p, route.limits, inputTokens, now));
  }

  private route(key: string): RouteState {
    let s = this.routeState.get(key);
    if (s === undefined) {
      s = { cooldownUntil: 0, fails: 0 };
      this.routeState.set(key, s);
    }
    return s;
  }

  private provider(id: string): ProviderState {
    let p = this.providerState.get(id);
    if (p === undefined) {
      p = { cooldownUntil: 0, times: [], tokens: [] };
      this.providerState.set(id, p);
    }
    return p;
  }

  /** Drops what is older than a day, and keeps the lists bounded. */
  private trim(p: ProviderState, now: number): void {
    const old = now - DAY;
    let drop = 0;
    while (drop < p.times.length && p.times[drop]! <= old) drop++;
    if (p.times.length - drop > MAX_TIMES) drop = p.times.length - MAX_TIMES;
    if (drop > 0) p.times.splice(0, drop);
    drop = 0;
    while (drop < p.tokens.length && p.tokens[drop]![0] <= old) drop++;
    if (p.tokens.length - drop > MAX_TIMES) drop = p.tokens.length - MAX_TIMES;
    if (drop > 0) p.tokens.splice(0, drop);
  }
}

/** The provider id of a route key ("provider::model"). */
export function providerOf(key: string): string {
  const i = key.indexOf('::');
  return i === -1 ? key : key.slice(0, i);
}

/** When the provider's counts are back under every known limit. `now` when they already are. */
function limitFreeAt(p: ProviderState, limits: Limits, inputTokens: number, now: number): number {
  let at = now;

  const requests = (window: number, limit: number | undefined): void => {
    if (limit === undefined || limit <= 0) return;
    let count = 0;
    for (let i = p.times.length - 1; i >= 0 && p.times[i]! > now - window; i--) count++;
    if (count < limit) return;
    // the request that has to leave the window is the limit-th newest one
    const leaves = p.times[p.times.length - limit]!;
    at = Math.max(at, leaves + window);
  };
  requests(MINUTE, limits.rpm);
  requests(HOUR, limits.rph);
  requests(DAY, limits.rpd);

  const tokens = (window: number, limit: number | undefined, extra: number): void => {
    if (limit === undefined || limit <= 0) return;
    let first = p.tokens.length;
    let sum = 0;
    while (first > 0 && p.tokens[first - 1]![0] > now - window) {
      first--;
      sum += p.tokens[first]![1];
    }
    if (sum === 0 || sum + extra <= limit) return;
    // let the oldest entries leave the window until the request fits
    let i = first;
    while (i < p.tokens.length && sum + extra > limit) {
      sum -= p.tokens[i]![1];
      at = Math.max(at, p.tokens[i]![0] + window);
      i++;
    }
  };
  tokens(MINUTE, limits.tpm, inputTokens);
  tokens(DAY, limits.tpd, inputTokens);
  return at;
}
