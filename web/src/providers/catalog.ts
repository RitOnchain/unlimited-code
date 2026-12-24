/**
 * The provider catalog: what tools/sync-catalog.mjs wrote, plus the endpoints the user added and the model lists
 * found live. Everything that enters here from outside (the generated file, saved settings, a provider's reply)
 * is checked field by field, so the rest of the app can trust a ProviderDef.
 */
import type { Limits, ModelDef, ProviderDef, ProviderTier, ToolSupport } from '../contracts';
import catalogJson from '../data/catalog.json';

export const DEFAULT_RANK = 40;

const TIERS: readonly ProviderTier[] = ['keyless', 'permanent', 'renewable', 'trial', 'local', 'custom'];
const AUTHS: readonly ProviderDef['auth'][] = ['none', 'optional', 'bearer'];
const SIGNUPS: readonly ProviderDef['signup'][] = ['none', 'email', 'phone', 'card'];
const BROWSERS: readonly ProviderDef['browser'][] = ['yes', 'no', 'unknown'];
const DISCOVERS: readonly ProviderDef['discover'][] = ['kilo', 'openrouter', 'openai', 'ollama', 'none'];
const TOOLS: readonly ToolSupport[] = ['native', 'text', 'unknown'];
const LIMIT_KEYS: readonly (keyof Limits)[] = ['rpm', 'rph', 'rpd', 'tpm', 'tpd'];

const MAX_ID = 200;
const MAX_MODELS = 2000;

/* ────────────────────────────── checking values ────────────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find((item) => item === value);
}

/** Visible text on one line, trimmed and cut to `max`. '' when the value is not text. */
function line(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max);
}

/** An id as a provider gave it: no control characters or spaces around it, and not absurdly long. */
function idOf(value: unknown): string {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (id.length === 0 || id.length > MAX_ID || /[\u0000-\u001f\u007f]/.test(id)) return '';
  return id;
}

function wholeNumber(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.round(value);
  return n >= min && n <= max ? n : undefined;
}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/** 10.x, 172.16-31.x, 192.168.x and .local names: a model server on the user's own network. */
function isPrivateHost(host: string): boolean {
  if (LOOPBACK_HOSTS.includes(host) || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const parts = host.split('.').map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (parts.length !== 4 || parts.some((p) => p < 0 || p > 255)) return false;
  const a = parts[0] ?? -1;
  const b = parts[1] ?? -1;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * A base URL the app may call: https anywhere, plain http only on this computer or the local network (a key sent
 * over plain http to the internet could be read on the way). No credentials, query or fragment. Trailing slashes
 * are removed. '' when refused.
 */
export function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (raw.length === 0 || raw.length > 500 || /[\s{}<>\\]/.test(raw)) return '';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }
  if (url.username || url.password || url.search || url.hash) return '';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateHost(url.hostname))) return '';
  return raw.replace(/\/+$/, '');
}

function httpsLink(value: unknown): string {
  const raw = line(value, 500);
  if (!/^https:\/\/[^\s<>"']+$/.test(raw)) return '';
  try {
    return new URL(raw).protocol === 'https:' ? raw : '';
  } catch {
    return '';
  }
}

function limitsOf(value: unknown): Limits | undefined {
  if (!isRecord(value)) return undefined;
  const out: Limits = {};
  let any = false;
  for (const key of LIMIT_KEYS) {
    const n = wholeNumber(value[key], 1, Number.MAX_SAFE_INTEGER);
    if (n !== undefined) {
      out[key] = n;
      any = true;
    }
  }
  return any ? out : undefined;
}

/* ────────────────────────────── ranks and exclusions ────────────────────────────── */

function rankRows(value: unknown): (readonly [string, number])[] {
  const out: (readonly [string, number])[] = [];
  if (!Array.isArray(value)) return out;
  for (const row of value) {
    if (!Array.isArray(row)) continue;
    const pattern: unknown = row[0];
    const rank = wholeNumber(row[1], 0, 100);
    if (typeof pattern === 'string' && pattern.length > 0 && rank !== undefined) out.push([pattern.toLowerCase(), rank]);
  }
  return out;
}

const source: unknown = catalogJson;
const sourceRecord: Record<string, unknown> = isRecord(source) ? source : {};

/** [pattern, rank] rows: the first pattern found in a lower-cased model id gives its rank. */
export const RANK_TABLE: readonly (readonly [string, number])[] = rankRows(sourceRecord.rank);

/** Model ids holding one of these (lower-cased) are not chat models: embeddings, speech, guards and the like. */
export const EXCLUDE_PATTERNS: readonly string[] = Array.isArray(sourceRecord.exclude)
  ? sourceRecord.exclude.filter((p): p is string => typeof p === 'string' && p.length > 0).map((p) => p.toLowerCase())
  : [];

/** Providers that answer without a key but too rarely to rely on: used only once a key is saved. */
export const NO_AUTO_WITHOUT_KEY: ReadonlySet<string> = new Set(
  Array.isArray(sourceRecord.noAutoWithoutKey) ? sourceRecord.noAutoWithoutKey.filter((id): id is string => typeof id === 'string') : [],
);

/** the list's latest check date, YYYY-MM-DD */
export const CATALOG_GENERATED: string = line(sourceRecord.generated, 10);
export const CATALOG_SOURCE: string = line(sourceRecord.source, 100);

/** How well a model does as a coding agent, 0-100, from its id alone. */
export function rankOf(modelId: string): number {
  const lower = modelId.toLowerCase();
  for (const [pattern, rank] of RANK_TABLE) if (lower.includes(pattern)) return rank;
  return DEFAULT_RANK;
}

export function isExcludedModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return EXCLUDE_PATTERNS.some((pattern) => lower.includes(pattern));
}

/* ────────────────────────────── models and providers ────────────────────────────── */

/** Best first: rank high to low, then name, then id. Code-unit order, so it is the same everywhere. */
export function compareModels(a: ModelDef, b: ModelDef): number {
  if (a.rank !== b.rank) return b.rank - a.rank;
  const x = a.name.toLowerCase();
  const y = b.name.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Returns a clean ModelDef, or null when the value has no usable id. */
export function sanitizeModel(value: unknown): ModelDef | null {
  if (!isRecord(value)) return null;
  const id = idOf(value.id);
  if (!id) return null;
  const model: ModelDef = {
    id,
    name: line(value.name, 120) || id,
    context: wholeNumber(value.context, 0, 100_000_000) ?? 0,
    tools: oneOf(value.tools, TOOLS) ?? 'unknown',
    rank: wholeNumber(value.rank, 0, 100) ?? rankOf(id),
  };
  const maxOutput = wholeNumber(value.maxOutput, 1, 100_000_000);
  if (maxOutput !== undefined) model.maxOutput = maxOutput;
  if (typeof value.vision === 'boolean') model.vision = value.vision;
  if (typeof value.trains === 'boolean') model.trains = value.trains;
  return model;
}

function modelsOf(value: unknown): ModelDef[] {
  const out: ModelDef[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(value)) return out;
  for (const item of value) {
    const model = sanitizeModel(item);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    out.push(model);
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

/**
 * Returns a clean ProviderDef, or null when it has no usable id or base URL.
 * `custom` is for endpoints the user added: the tier is always "custom", and a key is optional unless the entry says otherwise.
 */
export function sanitizeProvider(value: unknown, custom = false): ProviderDef | null {
  if (!isRecord(value)) return null;
  const id = idOf(value.id);
  // "::" separates provider and model in a route key, so a provider id may not hold it.
  if (!id || id.includes('::') || /\s/.test(id)) return null;
  const baseUrl = normalizeBaseUrl(value.baseUrl);
  if (!baseUrl) return null;
  const tier = custom ? 'custom' : oneOf(value.tier, TIERS);
  if (!tier) return null;

  const def: ProviderDef = {
    id,
    name: line(value.name, 80) || id,
    baseUrl,
    auth: oneOf(value.auth, AUTHS) ?? (custom ? 'optional' : 'bearer'),
    tier,
    signup: oneOf(value.signup, SIGNUPS) ?? (custom ? 'none' : 'email'),
    browser: oneOf(value.browser, BROWSERS) ?? 'unknown',
    discover: oneOf(value.discover, DISCOVERS) ?? (custom ? 'openai' : 'none'),
    models: modelsOf(value.models),
  };
  const keyUrl = httpsLink(value.keyUrl);
  if (keyUrl) def.keyUrl = keyUrl;
  const limits = limitsOf(value.limits);
  if (limits) def.limits = limits;
  const limitsText = line(value.limitsText, 200);
  if (limitsText) def.limitsText = limitsText;
  if (value.trains === true) def.trains = true;
  const notes = line(value.notes, 500);
  if (notes) def.notes = notes;
  if (typeof value.verified === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.verified)) def.verified = value.verified;
  return def;
}

function cloneProvider(def: ProviderDef): ProviderDef {
  const copy: ProviderDef = { ...def, models: def.models.map((m) => ({ ...m })) };
  if (def.limits) copy.limits = { ...def.limits };
  return copy;
}

let parsed: ProviderDef[] | null = null;

/** The providers shipped with the app, keyless first. A fresh copy on every call, so callers may change it. */
export function baseCatalog(): ProviderDef[] {
  if (parsed === null) {
    parsed = [];
    const seen = new Set<string>();
    for (const item of Array.isArray(sourceRecord.providers) ? sourceRecord.providers : []) {
      const def = sanitizeProvider(item);
      if (!def || def.tier === 'custom' || seen.has(def.id)) continue;
      seen.add(def.id);
      parsed.push(def);
    }
  }
  return parsed.map(cloneProvider);
}

/** model lists found live, by provider id */
export type DiscoveredModels = ReadonlyMap<string, readonly ModelDef[]>;

/**
 * Puts the three sources together:
 *   - `base`: the shipped catalog.
 *   - `custom`: endpoints the user added. They never replace a shipped provider: an entry that reuses a shipped id
 *     is left out, so a saved key can only ever go to the host it was saved for.
 *   - `discovered`: model lists found live, by provider id. For gateways and local servers the live list replaces
 *     the shipped one (it says what is free or installed right now). For a plain "openai" list the shipped models
 *     stay as they are (their context and rank are known) and ids we did not know are added after them.
 */
export function mergeCatalog(base: readonly ProviderDef[], custom: readonly ProviderDef[], discovered: DiscoveredModels): ProviderDef[] {
  const out: ProviderDef[] = [];
  const seen = new Set<string>();
  for (const def of base) {
    if (seen.has(def.id)) continue;
    seen.add(def.id);
    out.push(cloneProvider(def));
  }
  for (const item of custom) {
    const def = sanitizeProvider(item, true);
    if (!def || seen.has(def.id)) continue;
    seen.add(def.id);
    out.push(def);
  }
  for (const def of out) {
    if (def.discover === 'none') continue;
    const found = modelsOf(discovered.get(def.id));
    if (found.length === 0) continue;
    if (def.discover === 'openai') {
      const known = new Set(def.models.map((m) => m.id));
      def.models = [...def.models, ...found.filter((m) => !known.has(m.id))];
    } else {
      def.models = found;
    }
    def.models.sort(compareModels);
  }
  return out;
}

export interface CustomProviderInput {
  name: string;
  baseUrl: string;
  /** the model id to send; more are found with "refresh models" when the endpoint lists them */
  model: string;
}

/**
 * Builds the ProviderDef for an endpoint the user typed in. Returns null when the address cannot be used
 * (see normalizeBaseUrl). `taken` holds the ids already in use; the new id never collides with them.
 */
export function customProvider(input: CustomProviderInput, taken: Iterable<string>): ProviderDef | null {
  // People paste the full endpoint as often as the base, so a trailing /chat/completions or /models is cut off.
  const typed = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/i, '') : '';
  const baseUrl = normalizeBaseUrl(typed);
  if (!baseUrl) return null;
  let host = '';
  try {
    host = new URL(baseUrl).host;
  } catch {
    return null;
  }
  const name = line(input.name, 80) || host;
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'endpoint';
  const used = new Set(taken);
  let id = `custom-${slug}`;
  for (let n = 2; used.has(id); n++) id = `custom-${slug}-${n}`;
  const modelId = idOf(input.model);
  const models: ModelDef[] = modelId ? [{ id: modelId, name: modelId, context: 0, tools: 'unknown', rank: rankOf(modelId) }] : [];
  return { id, name, baseUrl, auth: 'optional', tier: 'custom', signup: 'none', browser: 'unknown', discover: 'openai', models };
}
