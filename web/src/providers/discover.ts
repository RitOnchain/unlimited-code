/**
 * Live model lists. The shipped catalog is a snapshot; a provider's own /models says what it serves right now,
 * and a gateway's says which of its models are free today.
 */
import type { ModelDef, ProviderDef } from '../contracts';
import { compareModels, isExcludedModel, rankOf, sanitizeModel } from './catalog';
import { readText, type FetchFn } from './http';
import type { KeyStorage } from './keys';

export const MODELS_STORAGE_KEY = 'uc.models.v1';
/** a saved list is used without asking again for this long */
export const MODELS_TTL_MS = 6 * 60 * 60 * 1000;

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_LIST_CHARS = 8_000_000;
const MAX_MODELS = 500;

export type DiscoverFailure =
  | 'network' // no answer: offline, blocked by CORS, not running, or too slow
  | 'auth' // the provider wants a key, or refused this one
  | 'http' // any other error status
  | 'format'; // the reply is not a model list

/** Why a model list could not be loaded. Never holds the key. */
export class DiscoverError extends Error {
  readonly reason: DiscoverFailure;
  readonly status?: number;
  constructor(reason: DiscoverFailure, status?: number) {
    super(`model list: ${reason}${status ? ` (HTTP ${status})` : ''}`);
    this.name = 'DiscoverError';
    this.reason = reason;
    this.status = status;
  }
}

export interface DiscoverOptions {
  signal?: AbortSignal;
  /** give up after this long; default 15 s */
  timeoutMs?: number;
}

/* ────────────────────────────── reading replies ────────────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const stringList = (value: unknown): string[] | null => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : null);
const positive = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined);

/** `{ data: [...] }` as OpenAI sends it; a bare list and `{ models: [...] }` are seen in the wild too. */
function entries(json: unknown): Record<string, unknown>[] {
  const list = Array.isArray(json) ? json : isRecord(json) ? (Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : null) : null;
  if (list === null) throw new DiscoverError('format');
  return list.filter(isRecord);
}

async function getJson(fetchFn: FetchFn, url: string, key: string | undefined, opts: DiscoverOptions): Promise<unknown> {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  opts.signal?.addEventListener('abort', onAbort);
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    // No headers unless a key must go along: a bare GET needs no CORS preflight, so more hosts answer it.
    const init: RequestInit = { method: 'GET', signal: controller.signal };
    if (key) init.headers = { Authorization: `Bearer ${key}` };
    let res: Response;
    try {
      res = await fetchFn(url, init);
    } catch {
      throw new DiscoverError('network');
    }
    if (!res.ok) {
      res.body?.cancel().catch(() => undefined);
      throw new DiscoverError(res.status === 401 || res.status === 403 ? 'auth' : 'http', res.status);
    }
    const text = await readText(res, MAX_LIST_CHARS);
    if (controller.signal.aborted) throw new DiscoverError('network');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new DiscoverError('format');
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** Sorted best first, without duplicates, and never more than a screen can sensibly list. */
function finish(models: ModelDef[]): ModelDef[] {
  const seen = new Set<string>();
  const out: ModelDef[] = [];
  for (const model of models) {
    const clean = sanitizeModel(model);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    out.push(clean);
  }
  return out.sort(compareModels).slice(0, MAX_MODELS);
}

/* ────────────────────────────── the four kinds ────────────────────────────── */

function isZeroPrice(value: unknown): boolean {
  if (typeof value === 'number') return value === 0;
  return typeof value === 'string' && value.trim() !== '' && Number(value) === 0;
}

/**
 * OpenRouter-shaped lists (OpenRouter itself, and Kilo, which adds `isFree` and `mayTrainOnYourPrompts`).
 * Only free models that answer with text are kept: this app never routes to a model that costs money.
 */
function gatewayModels(def: ProviderDef, json: unknown): ModelDef[] {
  const out: ModelDef[] = [];
  for (const entry of entries(json)) {
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    // "~" marks an alias that moves between models.
    if (!id || id.startsWith('~') || isExcludedModel(id)) continue;

    const pricing = record(entry.pricing);
    const free = def.discover === 'kilo' ? entry.isFree === true : id.endsWith(':free') || (isZeroPrice(pricing.prompt) && isZeroPrice(pricing.completion));
    if (!free) continue;

    const architecture = record(entry.architecture);
    const output = stringList(architecture.output_modalities);
    if (output !== null && !(output.length === 1 && output[0] === 'text')) continue;
    const input = stringList(architecture.input_modalities);
    const parameters = stringList(entry.supported_parameters);

    const model: ModelDef = {
      id,
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : id,
      context: positive(entry.context_length) ?? 0,
      tools: parameters === null ? 'unknown' : parameters.includes('tools') ? 'native' : 'text',
      vision: input !== null && input.includes('image'),
      rank: rankOf(id),
      trains: typeof entry.mayTrainOnYourPrompts === 'boolean' ? entry.mayTrainOnYourPrompts : def.trains === true,
    };
    const maxOutput = positive(record(entry.top_provider).max_completion_tokens);
    if (maxOutput !== undefined) model.maxOutput = maxOutput;
    out.push(model);
  }
  return finish(out);
}

const NOT_CHAT_TYPES = ['embedding', 'embeddings', 'image', 'audio', 'speech', 'tts', 'stt', 'transcription', 'transcribe', 'moderation', 'rerank', 'video'];

/**
 * A plain OpenAI-style list gives little more than ids. Models the catalog knows keep what it says about them;
 * ids it does not know are added with a rank worked out from the id.
 */
function openaiModels(def: ProviderDef, json: unknown): ModelDef[] {
  const known = new Set(def.models.map((m) => m.id));
  const out: ModelDef[] = [];
  for (const entry of entries(json)) {
    const id = typeof entry.id === 'string' ? entry.id.trim() : typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!id || known.has(id) || isExcludedModel(id)) continue;
    // Google lists "models/<id>" for an id it also accepts bare.
    if (id.startsWith('models/') && known.has(id.slice('models/'.length))) continue;
    if (typeof entry.type === 'string' && NOT_CHAT_TYPES.includes(entry.type.toLowerCase())) continue;
    if (entry.active === false) continue;
    known.add(id);
    const model: ModelDef = {
      id,
      name: id,
      context: positive(entry.context_length) ?? positive(entry.context_window) ?? positive(entry.max_model_len) ?? 0,
      tools: 'unknown',
      rank: rankOf(id),
    };
    const maxOutput = positive(entry.max_completion_tokens) ?? positive(entry.max_output_tokens);
    if (maxOutput !== undefined) model.maxOutput = maxOutput;
    if (def.trains === true) model.trains = true;
    out.push(model);
  }
  // The catalog's models always stay; a very long list only loses ids we know nothing about.
  const kept = finish(def.models.map((m) => ({ ...m })));
  return [...kept, ...finish(out).slice(0, Math.max(0, MAX_MODELS - kept.length))].sort(compareModels);
}

/** Ollama's own list (GET /api/tags): the models pulled onto this computer. */
function ollamaModels(json: unknown): ModelDef[] {
  if (!isRecord(json) || !Array.isArray(json.models)) throw new DiscoverError('format');
  const out: ModelDef[] = [];
  for (const entry of json.models) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!id || isExcludedModel(id)) continue;
    out.push({ id, name: id, context: 0, tools: 'unknown', rank: rankOf(id), trains: false });
  }
  return finish(out);
}

/**
 * Asks a provider which models it serves. Throws a DiscoverError when it cannot be reached or refuses.
 *   kilo, openrouter  the public list, free text models only (no key is sent)
 *   ollama            /api/tags on the server's origin, else its OpenAI-style /models
 *   openai            /models, with the key when there is one
 *   none              nothing to ask: the catalog's own list is returned
 */
export async function discoverModels(def: ProviderDef, key: string | undefined, fetchFn: FetchFn, opts: DiscoverOptions = {}): Promise<ModelDef[]> {
  const bearer = def.auth === 'none' ? undefined : key;
  switch (def.discover) {
    case 'kilo':
    case 'openrouter':
      return gatewayModels(def, await getJson(fetchFn, `${def.baseUrl}/models`, undefined, opts));
    case 'ollama': {
      let origin: string;
      try {
        origin = new URL(def.baseUrl).origin;
      } catch {
        throw new DiscoverError('format');
      }
      try {
        return ollamaModels(await getJson(fetchFn, `${origin}/api/tags`, undefined, opts));
      } catch (err) {
        // No answer at all means it is not running (or not open to this page): a second address would not answer either.
        if (err instanceof DiscoverError && err.reason === 'network') throw err;
        return openaiModels(def, await getJson(fetchFn, `${def.baseUrl}/models`, bearer, opts));
      }
    }
    case 'openai':
      return openaiModels(def, await getJson(fetchFn, `${def.baseUrl}/models`, bearer, opts));
    case 'none':
      return def.models.map((m) => ({ ...m }));
  }
}

/* ────────────────────────────── the saved lists ────────────────────────────── */

export interface CachedModels {
  models: ModelDef[];
  /** when the list was loaded, ms since the epoch */
  at: number;
  /** younger than MODELS_TTL_MS */
  fresh: boolean;
}

export interface ModelCache {
  /** The saved list for this provider, or null. A list saved for another base URL does not count. */
  read(def: ProviderDef): CachedModels | null;
  write(def: ProviderDef, models: readonly ModelDef[]): void;
  /** forgets one provider's list, or every list */
  clear(providerId?: string): void;
}

/** One storage entry holds every provider's last list. Losing it only costs a new request. */
export function createModelCache(storage: KeyStorage, now: () => number): ModelCache {
  const load = (): Map<string, Record<string, unknown>> => {
    const out = new Map<string, Record<string, unknown>>();
    try {
      const parsed: unknown = JSON.parse(storage.getItem(MODELS_STORAGE_KEY) ?? 'null');
      if (isRecord(parsed)) for (const [id, value] of Object.entries(parsed)) if (isRecord(value)) out.set(id, value);
    } catch {
      // unreadable or damaged: start empty
    }
    return out;
  };
  const save = (all: Map<string, Record<string, unknown>>): void => {
    try {
      if (all.size === 0) storage.removeItem(MODELS_STORAGE_KEY);
      else storage.setItem(MODELS_STORAGE_KEY, JSON.stringify(Object.fromEntries(all)));
    } catch {
      // storage full or blocked: the list is simply asked for again next time
    }
  };

  return {
    read(def) {
      const entry = load().get(def.id);
      if (!entry || entry.base !== def.baseUrl || typeof entry.at !== 'number' || !Array.isArray(entry.models)) return null;
      const models: ModelDef[] = [];
      for (const item of entry.models) {
        const model = sanitizeModel(item);
        if (model) models.push(model);
      }
      const age = now() - entry.at;
      return { models, at: entry.at, fresh: age >= 0 && age < MODELS_TTL_MS };
    },
    write(def, models) {
      const all = load();
      all.set(def.id, { at: now(), base: def.baseUrl, models: models.slice(0, MAX_MODELS) });
      save(all);
    },
    clear(providerId) {
      if (providerId === undefined) {
        save(new Map());
        return;
      }
      const all = load();
      if (all.delete(providerId)) save(all);
    },
  };
}
