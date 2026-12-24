/**
 * The provider hub: the one object the rest of the app talks to about models.
 *
 * It knows which providers exist (catalog, the user's own endpoints, lists found live), which of them can be used
 * right now (a key, no key needed, a local server that is running), and feeds those routes to the engine's
 * router. It keeps what must survive a reload: keys, cooldowns and usage, model lists, and what each model
 * turned out to need.
 */
import type { ChatClient, ModelDef, PickResult, ProviderDef, ProviderHub, ProviderUsage, RouteInfo, RouteRef, Usage } from '../contracts';
import { ProviderError, routeKey } from '../contracts';
import { Router, type RouterSnapshot } from '../engine';
import { baseCatalog, mergeCatalog, NO_AUTO_WITHOUT_KEY, sanitizeProvider } from './catalog';
import { createChatClient, FLAG_NO_STREAM_OPTIONS, type ProxyRequest } from './client';
import { createModelCache, DiscoverError, discoverModels } from './discover';
import { defaultFetch, type FetchFn } from './http';
import { createKeyStore, KeyError, type KeyStorage } from './keys';

export const ROUTER_STORAGE_KEY = 'uc.router.v1';
export const CAPS_STORAGE_KEY = 'uc.caps.v1';

const SAVE_EVERY_MS = 1000;
const LOCAL_TIMEOUT_MS = 2000;
const TEST_PROMPT = 'Reply with the single word: ok';
/** how many models a test tries when the first ones are no longer served */
const TEST_MODELS = 3;

export type BridgeProxy = (init: ProxyRequest) => Promise<Response>;

export interface HubSettings {
  disabledProviders: readonly string[];
  customProviders: readonly ProviderDef[];
}

export interface HubDeps {
  storage: KeyStorage;
  fetch?: FetchFn;
  now?: () => number;
  /** Read once, when the hub is made. Later changes come through setEnabled and setCustom. */
  getSettings?(): HubSettings;
}

export interface ProviderState {
  def: ProviderDef;
  /** a key is saved for it (never the key itself) */
  hasKey: boolean;
  enabled: boolean;
  /** can answer a request now: switched on, reachable, and a key is saved or none is needed */
  ready: boolean;
  /** requests, tokens and rest time, once the provider has routes */
  usage?: ProviderUsage;
}

/** The outcome of something the user asked for, as a sentence to show. Never holds a key. */
export interface HubResult {
  ok: boolean;
  text: string;
}

export interface Hub extends ProviderHub {
  providers(): ProviderState[];
  /** Saves a key. Throws a KeyError (a plain sentence, never the key) when it cannot be used. */
  setKey(id: string, key: string): void;
  clearKey(id: string): void;
  /** Takes the ids that are switched off (Settings.disabledProviders). */
  setEnabled(disabledIds: readonly string[]): void;
  /** Takes the user's own endpoints (Settings.customProviders). */
  setCustom(defs: readonly ProviderDef[]): void;
  /**
   * The bridge's way to reach providers that refuse web pages, or null when there is no bridge.
   * `hosts` are the hosts the bridge may call; leave it out when it may call any catalog host.
   */
  setBridgeProxy(fn: BridgeProxy | null, hosts?: readonly string[]): void;
  /** Loads one provider's live model list, or every ready provider's when no id is given. */
  refreshModels(id?: string): Promise<HubResult>;
  /** One small real request. */
  test(id: string): Promise<HubResult>;
  /** Looks for model servers on this computer (2 s each). Resolves with the ids found running. */
  detectLocal(): Promise<string[]>;
  /**
   * Background work for a fresh page: refreshes old model lists and, unless `local` is false, looks for model
   * servers on this computer. Never throws.
   * A public https page that calls localhost makes the browser ask the visitor for permission to reach their local
   * network. So the hosted page passes `local: false`, and looks only when the visitor asks (Test or Refresh on a
   * local provider). A page that is itself served from this computer can look freely.
   */
  start(options?: { local?: boolean }): Promise<void>;
  /** Called when providers, routes, usage or cooldowns may have changed. Returns the way to stop listening. */
  onChange(listener: () => void): () => void;
  /** Writes cooldowns and usage now. Call it when the page is being hidden. */
  flush(): void;
  /** Forgets every key, cooldown, model list and remembered setting. */
  eraseAll(): void;
  /** Stops timers. The hub must not be used afterwards. */
  dispose(): void;
}

interface Caps {
  /** route key -> the tool protocol that works */
  modes: Record<string, 'native' | 'text'>;
  /** "p:<provider>" or "r:<route key>" -> flags learned from refused requests */
  flags: Record<string, string[]>;
  /** provider id -> the origin its key was saved for */
  origins: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function urlPart(baseUrl: string, part: 'origin' | 'hostname'): string {
  try {
    return new URL(baseUrl)[part];
  } catch {
    return '';
  }
}

function duration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} minutes`;
  if (s < 129600) return `${Math.round(s / 3600)} hours`;
  return `${Math.round(s / 86400)} days`;
}

export function createHub(deps: HubDeps): Hub {
  const storage = deps.storage;
  const fetchFn = deps.fetch ?? defaultFetch;
  const now = deps.now ?? Date.now;
  const keys = createKeyStore(storage);
  const cache = createModelCache(storage, now);
  const router = new Router(now);
  const base = baseCatalog();
  const baseIds = new Set(base.map((p) => p.id));
  const listeners = new Set<() => void>();

  let custom: ProviderDef[] = [];
  let disabled = new Set<string>();
  let bridge: BridgeProxy | null = null;
  let bridgeHosts: Set<string> | null = null;
  const discovered = new Map<string, ModelDef[]>();
  /** local servers that answered the last time we looked */
  const running = new Set<string>();
  let started = false;
  let disposed = false;

  /* What follows is rebuilt from the sources above whenever one of them changes. */
  let states: ProviderState[] = [];
  let routeList: RouteInfo[] = [];
  const defsById = new Map<string, ProviderDef>();
  const modelsByKey = new Map<string, ModelDef>();
  /** the providers as shipped or typed in, before live lists are merged in */
  const staticById = new Map<string, ProviderDef>();
  /**
   * Routes left out of automatic picks: models that a provider's own list names and our list of free models does
   * not. They may cost money, so they are used only when the user chooses one.
   */
  const pinOnly = new Set<string>();

  /* ───────── what is remembered ───────── */

  const caps: Caps = { modes: {}, flags: {}, origins: {} };
  try {
    const saved: unknown = JSON.parse(storage.getItem(CAPS_STORAGE_KEY) ?? 'null');
    if (isRecord(saved)) {
      if (isRecord(saved.modes)) for (const [k, v] of Object.entries(saved.modes)) if (v === 'native' || v === 'text') caps.modes[k] = v;
      if (isRecord(saved.flags)) for (const [k, v] of Object.entries(saved.flags)) if (Array.isArray(v)) caps.flags[k] = v.filter((f): f is string => typeof f === 'string');
      if (isRecord(saved.origins)) for (const [k, v] of Object.entries(saved.origins)) if (typeof v === 'string') caps.origins[k] = v;
    }
  } catch {
    // unreadable: every model starts from its defaults again
  }
  const saveCaps = (): void => {
    try {
      storage.setItem(CAPS_STORAGE_KEY, JSON.stringify(caps));
    } catch {
      // not saved: the same lesson is learned again after a reload
    }
  };

  try {
    const saved: unknown = JSON.parse(storage.getItem(ROUTER_STORAGE_KEY) ?? 'null');
    if (isRecord(saved)) router.restore(saved as unknown as RouterSnapshot);
  } catch {
    // unreadable: cooldowns and usage start empty
  }

  let lastSave = Number.NEGATIVE_INFINITY;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let unsaved = false;
  const saveNow = (): void => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    unsaved = false;
    lastSave = now();
    try {
      storage.setItem(ROUTER_STORAGE_KEY, JSON.stringify(router.snapshot()));
    } catch {
      // storage full or blocked: routing still works, it just starts fresh after a reload
    }
  };
  /** At most one write a second: a busy turn reports many times, and a snapshot is not small. */
  const save = (): void => {
    if (disposed) return;
    unsaved = true;
    const wait = lastSave + SAVE_EVERY_MS - now();
    if (wait <= 0) saveNow();
    else if (saveTimer === undefined) saveTimer = setTimeout(saveNow, Math.min(wait, SAVE_EVERY_MS));
  };

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // a listener's failure is its own
      }
    }
  };

  /* ───────── keys ───────── */

  /**
   * The key to send to this provider, if any. A key goes only to the origin it was saved for, so an endpoint
   * that is later pointed somewhere else does not inherit it.
   */
  const keyFor = (def: ProviderDef): string | undefined => {
    if (def.auth === 'none') return undefined;
    const key = keys.get(def.id);
    if (key === undefined) return undefined;
    const bound = caps.origins[def.id];
    if (bound === undefined) return baseIds.has(def.id) ? key : undefined;
    return bound === urlPart(def.baseUrl, 'origin') ? key : undefined;
  };

  /* ───────── providers and routes ───────── */

  const viaBridge = (def: ProviderDef): boolean => def.browser === 'no' && bridge !== null && (bridgeHosts === null || bridgeHosts.has(urlPart(def.baseUrl, 'hostname')));

  const rebuild = (): void => {
    staticById.clear();
    for (const def of mergeCatalog(base, custom, new Map())) staticById.set(def.id, def);
    const defs = mergeCatalog(base, custom, discovered);

    defsById.clear();
    modelsByKey.clear();
    pinOnly.clear();
    states = [];
    routeList = [];
    for (const def of defs) {
      defsById.set(def.id, def);
      const hasKey = keyFor(def) !== undefined;
      const enabled = !disabled.has(def.id);
      const usable = def.tier === 'local' ? running.has(def.id) : def.auth === 'none' || (def.auth === 'optional' && !NO_AUTO_WITHOUT_KEY.has(def.id)) || hasKey;
      const ready = enabled && usable && (def.browser !== 'no' || viaBridge(def));
      states.push({ def, hasKey, enabled, ready });

      const listed = new Set((staticById.get(def.id)?.models ?? []).map((m) => m.id));
      for (const model of def.models) {
        const key = routeKey({ provider: def.id, model: model.id });
        modelsByKey.set(key, model);
        if (def.discover === 'openai' && listed.size > 0 && !listed.has(model.id)) pinOnly.add(key);
        routeList.push({
          provider: def.id,
          model: model.id,
          key,
          providerName: def.name,
          modelName: model.name,
          rank: model.rank,
          context: model.context,
          maxOutput: model.maxOutput ?? 0,
          tools: model.tools,
          limits: def.limits ?? {},
          ready,
          trains: model.trains ?? def.trains === true,
        });
      }
    }
    routeList.sort((a, b) => Number(b.ready) - Number(a.ready) || b.rank - a.rank || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    router.setRoutes(routeList);
  };

  const changed = (): void => {
    rebuild();
    notify();
  };

  /* ───────── the chat client ───────── */

  // Whether a host takes stream_options is a property of the host; the other flags belong to one model.
  const flagKey = (route: RouteRef, name: string): string => (name === FLAG_NO_STREAM_OPTIONS ? `p:${route.provider}` : `r:${routeKey(route)}`);

  const toolMode = (route: RouteRef): 'native' | 'text' => {
    const key = routeKey(route);
    return caps.modes[key] ?? (modelsByKey.get(key)?.tools === 'text' ? 'text' : 'native');
  };
  const setToolMode = (route: RouteRef, mode: 'native' | 'text'): void => {
    const key = routeKey(route);
    if (caps.modes[key] === mode) return;
    caps.modes[key] = mode;
    saveCaps();
  };

  const client: ChatClient = createChatClient({
    resolve(route) {
      const def = defsById.get(route.provider);
      if (!def) throw new ProviderError('model_gone', route, { detail: 'This provider is not set up.' });
      const key = keyFor(def);
      if (def.auth === 'bearer' && key === undefined) throw new ProviderError('auth', route, { detail: 'No key is saved for this provider.' });
      return { baseUrl: def.baseUrl, ...(key === undefined ? {} : { key }), ...(viaBridge(def) ? { viaProxy: true } : {}) };
    },
    fetch: fetchFn,
    proxy: (init) => (bridge ? bridge(init) : Promise.reject(new TypeError('no bridge'))),
    now,
    caps: {
      toolMode,
      setToolMode,
      flag: (route, name) => caps.flags[flagKey(route, name)]?.includes(name) === true,
      setFlag(route, name) {
        const key = flagKey(route, name);
        const list = caps.flags[key] ?? [];
        if (list.includes(name)) return;
        caps.flags[key] = [...list, name];
        saveCaps();
      },
    },
  });

  /* ───────── model lists ───────── */

  /** Providers that refuse web pages are asked through the bridge. */
  const fetchFor = (def: ProviderDef): FetchFn => {
    const proxy = bridge;
    if (proxy === null || !viaBridge(def)) return fetchFn;
    return (url, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, name) => {
        headers[name] = value;
      });
      return proxy({ url, method: init?.method ?? 'GET', headers, body: '', signal: init?.signal ?? new AbortController().signal });
    };
  };

  const discoverText = (def: ProviderDef, err: unknown): string => {
    if (!(err instanceof DiscoverError)) return 'The model list could not be loaded.';
    if (err.reason === 'auth') return keyFor(def) === undefined ? 'This provider needs a key to list its models.' : 'The key was rejected.';
    if (err.reason === 'network') {
      if (def.tier === 'local') return 'It is not running, or it does not allow this page to call it.';
      return 'No answer. The provider may be down, or it does not allow web pages to call it.';
    }
    if (err.reason === 'format') return 'The provider answered, but not with a model list.';
    return `The provider refused the request (HTTP ${err.status ?? 0}).`;
  };

  const refreshOne = async (id: string, timeoutMs?: number): Promise<HubResult> => {
    const def = staticById.get(id);
    if (!def) return { ok: false, text: 'Unknown provider.' };
    if (def.discover === 'none') return { ok: true, text: `This provider has no live model list. The built-in list has ${def.models.length} models.` };
    if (def.browser === 'no' && !viaBridge(def)) return { ok: false, text: 'This provider does not answer web pages. It works through the self-host bridge.' };
    try {
      const models = await discoverModels(def, keyFor(def), fetchFor(def), timeoutMs === undefined ? {} : { timeoutMs });
      if (disposed) return { ok: false, text: 'Stopped.' };
      discovered.set(id, models);
      if (def.tier === 'local') running.add(id);
      else cache.write(def, models);
      changed();
      return { ok: true, text: models.length === 1 ? 'Found 1 model.' : `Found ${models.length} models.` };
    } catch (err) {
      if (!disposed && def.tier === 'local' && running.delete(id)) {
        discovered.delete(id);
        changed();
      }
      return { ok: false, text: discoverText(def, err) };
    }
  };

  const refreshModels = async (id?: string): Promise<HubResult> => {
    if (id !== undefined) return refreshOne(id);
    const ids = states.filter((s) => s.ready && s.def.discover !== 'none' && s.def.tier !== 'local').map((s) => s.def.id);
    const results = await Promise.all(ids.map((one) => refreshOne(one)));
    const failed = results.filter((r) => !r.ok).length;
    if (ids.length === 0) return { ok: true, text: 'No provider that is set up has a live model list.' };
    return failed === 0 ? { ok: true, text: `Model lists refreshed for ${ids.length} providers.` } : { ok: false, text: `${failed} of ${ids.length} model lists could not be loaded.` };
  };

  let detecting: Promise<string[]> | null = null;
  const detectLocal = (): Promise<string[]> => {
    if (detecting === null) {
      const locals = base.filter((p) => p.tier === 'local' && !disabled.has(p.id));
      detecting = Promise.all(locals.map((p) => refreshOne(p.id, LOCAL_TIMEOUT_MS)))
        .then(() => locals.map((p) => p.id).filter((id) => running.has(id)))
        .finally(() => {
          detecting = null;
        });
    }
    return detecting;
  };

  /** Puts the saved lists to use, and says which providers should be asked again. */
  const loadSavedLists = (): string[] => {
    const stale: string[] = [];
    for (const def of staticById.values()) {
      if (def.discover === 'none' || def.tier === 'local') continue;
      const saved = cache.read(def);
      if (saved !== null && saved.models.length > 0) discovered.set(def.id, saved.models);
      if (saved === null || !saved.fresh) stale.push(def.id);
    }
    return stale;
  };

  /* ───────── the hub ───────── */

  const failureText = (def: ProviderDef, err: ProviderError): string => {
    switch (err.cls) {
      case 'auth':
        return keyFor(def) === undefined ? 'This provider needs a key.' : 'The key was rejected.';
      case 'payment':
        return 'The provider asks for payment. The free allowance may be used up.';
      case 'rate_short':
        return err.retryAfterMs === undefined ? 'It answered, but its rate limit is reached. Try again in a moment.' : `It answered, but its rate limit is reached. Try again in ${duration(err.retryAfterMs)}.`;
      case 'rate_long':
        return err.retryAfterMs === undefined ? 'The free allowance is used up for now.' : `The free allowance is used up. It comes back in about ${duration(err.retryAfterMs)}.`;
      case 'overloaded':
        return 'The provider is busy. Try again in a moment.';
      case 'server':
        return 'The provider had an error. Try again in a moment.';
      case 'network':
        if (def.tier === 'local') return 'It is not running, or it does not allow this page to call it.';
        return 'No answer. The provider may be down, or it does not allow web pages to call it.';
      case 'filtered':
        return 'The reply was blocked by a content filter.';
      case 'aborted':
        return 'The test was stopped.';
      default:
        return 'The provider refused the request.';
    }
  };

  const hub: Hub = {
    client,

    routes: () => routeList.map((r) => ({ ...r, limits: { ...r.limits } })),

    pick(need): PickResult {
      const exclude = need.exclude ? [...need.exclude] : [];
      for (const key of pinOnly) if (key !== need.pinned) exclude.push(key);
      return router.pick({ ...need, exclude });
    },

    reportSuccess(route: RouteRef, usage: Usage): void {
      router.reportSuccess(routeKey(route), usage);
      save();
      notify();
    },

    reportFailure(route: RouteRef, err: ProviderError): number {
      const key = routeKey(route);
      const def = defsById.get(route.provider);
      let cls = err.cls;
      let retryAfterMs = err.retryAfterMs;
      if (def) {
        const detail = (err.detail ?? '').toLowerCase();
        // A gateway passing on trouble from the host behind one model: the gateway and its other models are fine.
        const upstream = (def.discover === 'kilo' || def.discover === 'openrouter') && (detail.includes('upstream') || detail.includes('provider returned error'));
        // No key went out, so no key can be wrong: this model is just not open to us.
        const keyless = def.auth !== 'bearer' && keyFor(def) === undefined;
        if ((cls === 'auth' || cls === 'payment') && (keyless || upstream || pinOnly.has(key))) cls = 'model_gone';
        // The router rests the whole provider when a rate limit comes with a wait. Here only this route should rest.
        if (upstream && (cls === 'rate_short' || cls === 'rate_long')) retryAfterMs = undefined;
      }
      const cooldown = router.reportFailure(key, cls, retryAfterMs);
      save();
      notify();
      return cooldown;
    },

    toolMode,
    setToolMode,

    usage: (): ProviderUsage[] => router.usage(),

    providers() {
      const usage = new Map(router.usage().map((u) => [u.provider, u]));
      return states.map((s) => {
        const row = usage.get(s.def.id);
        return row === undefined ? { ...s } : { ...s, usage: row };
      });
    },

    setKey(id, key) {
      const def = defsById.get(id);
      if (!def) throw new KeyError('Choose a provider first.');
      if (def.auth === 'none') throw new KeyError('This provider takes no key.');
      keys.set(id, key);
      caps.origins[id] = urlPart(def.baseUrl, 'origin');
      saveCaps();
      router.resetProvider(id);
      // A list asked for with another key, or with none, may not be this account's list.
      if (def.discover === 'openai') {
        cache.clear(id);
        discovered.delete(id);
      }
      save();
      changed();
      if (started && def.discover !== 'none') void refreshOne(id);
    },

    clearKey(id) {
      keys.clear(id);
      delete caps.origins[id];
      saveCaps();
      router.resetProvider(id);
      if (defsById.get(id)?.discover === 'openai') {
        cache.clear(id);
        discovered.delete(id);
      }
      save();
      changed();
    },

    setEnabled(disabledIds) {
      disabled = new Set(disabledIds);
      changed();
    },

    setCustom(defs) {
      const next: ProviderDef[] = [];
      for (const item of defs) {
        const def = sanitizeProvider(item, true);
        if (def && !baseIds.has(def.id) && !next.some((d) => d.id === def.id)) next.push(def);
      }
      // An endpoint that is gone takes its key and its list with it.
      for (const old of custom) {
        if (next.some((d) => d.id === old.id)) continue;
        keys.clear(old.id);
        delete caps.origins[old.id];
        cache.clear(old.id);
        discovered.delete(old.id);
      }
      custom = next;
      saveCaps();
      changed();
    },

    setBridgeProxy(fn, hosts) {
      bridge = fn;
      bridgeHosts = fn !== null && hosts !== undefined ? new Set(hosts.map((h) => h.toLowerCase())) : null;
      changed();
    },

    refreshModels,

    async test(id) {
      const state = states.find((s) => s.def.id === id);
      if (!state) return { ok: false, text: 'Unknown provider.' };
      const def = state.def;
      if (!state.enabled) return { ok: false, text: 'This provider is switched off.' };
      if (def.browser === 'no' && !viaBridge(def)) return { ok: false, text: 'This provider does not answer web pages. It works through the self-host bridge.' };
      if (def.auth === 'bearer' && !state.hasKey) return { ok: false, text: 'Add a key first.' };
      if (def.models.length === 0 && def.discover !== 'none') {
        const listed = await refreshOne(id, def.tier === 'local' ? LOCAL_TIMEOUT_MS : undefined);
        if (!listed.ok) return listed;
      }
      const models = (defsById.get(id)?.models ?? []).slice(0, TEST_MODELS);
      if (models.length === 0) return { ok: false, text: 'No models are known for this provider yet.' };

      for (const model of models) {
        const route: RouteRef = { provider: id, model: model.id };
        const begun = now();
        try {
          let usage: Usage = { input: 0, output: 0 };
          for await (const event of client.stream({ route, messages: [{ role: 'user', content: TEST_PROMPT }], toolMode: toolMode(route) })) {
            if (event.type === 'usage') usage = event.usage;
          }
          hub.reportSuccess(route, usage);
          return { ok: true, text: `Works. Answered in ${((now() - begun) / 1000).toFixed(1)} s with ${model.id}.` };
        } catch (err) {
          if (!(err instanceof ProviderError)) return { ok: false, text: 'The test could not be run.' };
          hub.reportFailure(route, err);
          if (err.cls !== 'model_gone') return { ok: false, text: failureText(def, err) };
        }
      }
      return { ok: false, text: 'The models tried are no longer served. Refresh the model list.' };
    },

    detectLocal,

    async start(options = {}) {
      if (started || disposed) return;
      started = true;
      const stale = loadSavedLists();
      changed();
      const ready = new Set(states.filter((s) => s.ready).map((s) => s.def.id));
      const local = options.local === false ? [] : [detectLocal()];
      await Promise.all([...local, ...stale.filter((id) => ready.has(id)).map((id) => refreshOne(id))]);
    },

    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    flush() {
      if (unsaved) saveNow();
    },

    eraseAll() {
      clearTimeout(saveTimer);
      saveTimer = undefined;
      unsaved = false;
      try {
        keys.clearAll();
      } catch {
        // a storage that refuses to be changed never took a key either
      }
      cache.clear();
      for (const key of [CAPS_STORAGE_KEY, ROUTER_STORAGE_KEY]) {
        try {
          storage.removeItem(key);
        } catch {
          // nothing more can be done about a storage that refuses
        }
      }
      caps.modes = {};
      caps.flags = {};
      caps.origins = {};
      discovered.clear();
      running.clear();
      router.restore({ v: 1, routes: {}, providers: {} });
      changed();
    },

    dispose() {
      disposed = true;
      clearTimeout(saveTimer);
      saveTimer = undefined;
      listeners.clear();
    },
  };

  /* ───────── a new hub: saved state first, no network until start() ───────── */

  const settings = deps.getSettings?.();
  if (settings) {
    disabled = new Set(settings.disabledProviders);
    for (const item of settings.customProviders) {
      const def = sanitizeProvider(item, true);
      if (def && !baseIds.has(def.id) && !custom.some((d) => d.id === def.id)) custom.push(def);
    }
  }
  rebuild();
  loadSavedLists();
  rebuild();
  return hub;
}
