#!/usr/bin/env node
/**
 * Builds web/src/data/catalog.json: the free providers the page can talk to.
 *
 * Sources:
 *   - the awesome-free-ai-apis list (data/providers.json, data/models.json): who offers what, on which terms
 *   - data/overlay.json: our own checks (which APIs answer a web page, which need no key, known limits, starting ranks)
 *
 * Usage:
 *   node tools/sync-catalog.mjs [path to awesome-free-ai-apis] [--out file] [--overlay file] [--check] [--verbose]
 *
 * The list is looked for at the given path, else $AFA_PATH, else ../awesome-free-ai-apis next to this repo,
 * else /home/claude/ritonchain/awesome-free-ai-apis.
 *
 * The output depends only on the two sources: no clock, no locale, no environment. Running it twice gives the
 * same bytes. Plain Node, no dependencies.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const DEFAULT_OUT = join(REPO, 'web', 'src', 'data', 'catalog.json');
const DEFAULT_OVERLAY = join(REPO, 'data', 'overlay.json');
const FALLBACK_LIST = '/home/claude/ritonchain/awesome-free-ai-apis';

export const SOURCE = 'RitOnchain/awesome-free-ai-apis';
export const DEFAULT_RANK = 40;
export const LIMITS_TEXT_MAX = 160;

const LIST_TIERS = ['permanent', 'renewable', 'trial'];
const TIER_ORDER = ['keyless', 'permanent', 'renewable', 'trial', 'local'];
const DISCOVER_KINDS = ['kilo', 'openrouter', 'openai', 'ollama', 'none'];
const LIMIT_KEYS = ['rpm', 'rph', 'rpd', 'tpm', 'tpd'];
const DROP_FLAGS = ['not-chat', 'base-url-unconfirmed'];

/* ────────────────────────────── small helpers ────────────────────────────── */

const text = (v) => (typeof v === 'string' ? v.trim() : '');
const record = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {});
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/** Code-unit order on lower-cased text. Not localeCompare: that depends on the ICU data Node was built with. */
function compareText(a, b) {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x < y) return -1;
  if (x > y) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** A base URL we can call as it stands: https, no {placeholder}, no credentials, no query. Trailing slashes removed. */
function plainHttpsUrl(value) {
  const raw = text(value);
  if (!raw || /[{}<>\s]/.test(raw)) return '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '';
  return raw.replace(/\/+$/, '');
}

/** Links are drawn by the UI, so anything that is not a plain https link is left out. */
function httpsLink(value) {
  const raw = text(value);
  if (!/^https:\/\/[^\s<>"']+$/.test(raw)) return '';
  try {
    return new URL(raw).protocol === 'https:' ? raw : '';
  } catch {
    return '';
  }
}

function loopbackUrl(value) {
  const raw = text(value);
  if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/[^\s{}<>?#]*)?$/.test(raw)) return '';
  return raw.replace(/\/+$/, '');
}

const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

/* ────────────────────────────── limits ────────────────────────────── */

/** A sentence with one of these does not state one number, so none of its numbers is taken. */
const HEDGE =
  /\b(?:varies|vary|varying|variable|adaptive|dynamic|dynamically|about|around|approx\w*|roughly|estimated|reported|third-party|unofficial|anonymous)\b|[~≈]/;

const NUMBER = String.raw`(\d{1,3}(?:,\d{3})+|\d+)`;
const FORMS = [
  { unit: 'rpm', re: new RegExp(`${NUMBER}\\s*rpm\\b`, 'g') },
  { unit: 'rpm', re: new RegExp(`${NUMBER}\\s*requests\\s*/\\s*min(?:ute)?\\b`, 'g') },
  { unit: 'rph', re: new RegExp(`${NUMBER}\\s*requests\\s*/\\s*hour\\b`, 'g') },
  { unit: 'rpd', re: new RegExp(`${NUMBER}\\s*requests\\s*/\\s*day\\b`, 'g') },
  { unit: 'tpm', re: new RegExp(`${NUMBER}\\s*(k)?\\s*tpm\\b`, 'g') },
];

/** True when the number that starts at `index` is the end of a range, a fraction, a price or an upper bound. */
function unclearBefore(lower, index) {
  const before = lower.slice(0, index);
  if (/[\d.,$€£\/<>+\-–—]$/.test(before)) return true;
  if (/\d\s*k?\s*(?:-|–|—|to)\s*$/.test(before)) return true;
  return /\b(?:up\s+to|under|over|below|above|nearly|almost|at\s+least|at\s+most|max|maximum|than|between)\s*$/.test(before);
}

function limitsOfText(value) {
  const lower = text(value).toLowerCase();
  const found = {};
  if (!lower || HEDGE.test(lower)) return found;
  const seen = {};
  for (const { unit, re } of FORMS) {
    re.lastIndex = 0;
    for (let m = re.exec(lower); m; m = re.exec(lower)) {
      const n = Number(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1);
      const clear = !unclearBefore(lower, m.index) && Number.isSafeInteger(n) && n >= 1;
      (seen[unit] ??= []).push(clear ? n : null);
    }
  }
  // Two figures for one unit ("15 RPM unverified; 120 RPM verified") do not say which one applies to us.
  for (const unit of Object.keys(seen)) {
    const values = seen[unit];
    if (values.length === 1 && values[0] !== null) found[unit] = values[0];
  }
  return found;
}

/**
 * Reads limits out of the list's free text, and only when the text leaves no doubt.
 * Accepted: "<n> RPM", "<n> requests/minute", "<n> requests/min", "<n> requests/hour", "<n> requests/day",
 * "<n>K TPM", "<n> TPM" (n may have thousands separators). A wrong limit would make the router wait for nothing,
 * so anything unclear is dropped and the router learns the limit from the provider's own 429 instead.
 */
export function parseLimits(rateLimit, quota) {
  const a = limitsOfText(rateLimit);
  const b = limitsOfText(quota);
  const out = {};
  for (const unit of LIMIT_KEYS) {
    const x = a[unit];
    const y = b[unit];
    if (x !== undefined && y !== undefined) {
      if (x === y) out[unit] = x;
    } else if (x !== undefined) out[unit] = x;
    else if (y !== undefined) out[unit] = y;
  }
  return out;
}

const EMPTY_LIMIT_TEXT = ['', 'not published', 'unspecified', 'not specified', 'none specified', 'none', 'n/a', 'unknown'];

/** The limits in words for the settings screen: both fields of the list, without the ones that say nothing. */
export function limitsText(rateLimit, quota) {
  const parts = [];
  for (const value of [rateLimit, quota]) {
    // The list has a few quotes that were escaped twice; the backslash is not part of the sentence.
    const part = text(value).replace(/\\(["'])/g, '$1').replace(/\s+/g, ' ');
    if (EMPTY_LIMIT_TEXT.includes(part.toLowerCase().replace(/\.$/, ''))) continue;
    if (!parts.includes(part)) parts.push(part);
  }
  const joined = parts.join(' · ');
  if (joined.length <= LIMITS_TEXT_MAX) return joined;
  return `${joined.slice(0, LIMITS_TEXT_MAX - 1).trimEnd()}…`;
}

/** Keeps the known keys, in a fixed order, when they hold a whole number of at least 1. */
function cleanLimits(value) {
  const src = record(value);
  const out = {};
  for (const key of LIMIT_KEYS) {
    const n = src[key];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 1) out[key] = n;
  }
  return out;
}

/* ────────────────────────────── ranks and exclusions ────────────────────────────── */

/** [pattern, rank] pairs from the overlay, lower-cased; malformed rows are left out. */
export function rankTable(value) {
  const out = [];
  if (!Array.isArray(value)) return out;
  for (const row of value) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || typeof row[1] !== 'number') continue;
    const pattern = row[0].trim().toLowerCase();
    if (!pattern || !Number.isFinite(row[1])) continue;
    out.push([pattern, Math.max(0, Math.min(100, Math.round(row[1])))]);
  }
  return out;
}

/** First pattern found in the lower-cased id wins. */
export function rankOf(id, table) {
  const lower = id.toLowerCase();
  for (const [pattern, rank] of table) if (lower.includes(pattern)) return rank;
  return DEFAULT_RANK;
}

export function isExcluded(id, patterns) {
  const lower = id.toLowerCase();
  return patterns.some((pattern) => lower.includes(pattern));
}

/* ────────────────────────────── the catalog ────────────────────────────── */

/**
 * @param {unknown[]} listProviders data/providers.json of the list
 * @param {unknown[]} listModels data/models.json of the list
 * @param {unknown} overlayValue data/overlay.json
 * @returns {{ catalog: object, dropped: { id: string, reason: string }[], warnings: string[] }}
 */
export function buildCatalog(listProviders, listModels, overlayValue) {
  const overlay = record(overlayValue);
  const browserChecks = record(overlay.browser);
  const keyless = record(overlay.keyless);
  const knownLimits = record(overlay.limits);
  const discoverKinds = record(overlay.discover);
  const trainsToo = record(overlay.trains);
  const rank = rankTable(overlay.rank);
  const exclude = strings(overlay.exclude_models)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const dropped = [];
  const warnings = [];

  // Chat models per provider. `listed` also counts models the list names without an id: they cannot be
  // requested, but they show the provider does serve chat.
  const chat = new Map();
  for (const value of Array.isArray(listModels) ? listModels : []) {
    const m = record(value);
    if (m.type !== 'chat') continue;
    const provider = text(m.provider);
    const id = text(m.id);
    if (!provider || isExcluded(id, exclude)) continue;
    let group = chat.get(provider);
    if (!group) chat.set(provider, (group = { listed: 0, byId: new Map() }));
    group.listed += 1;
    if (!id || group.byId.has(id)) continue;
    group.byId.set(id, {
      id,
      name: text(m.name) || id,
      context: typeof m.context === 'number' && Number.isFinite(m.context) && m.context > 0 ? Math.round(m.context) : 0,
      vision: m.vision === true,
    });
  }

  const providers = [];
  const noAutoWithoutKey = [];
  const seen = new Set();
  let latest = '';

  for (const value of Array.isArray(listProviders) ? listProviders : []) {
    const p = record(value);
    const id = text(p.id);
    if (isDate(p.verified) && p.verified > latest) latest = p.verified;
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const drop = (reason) => dropped.push({ id, reason });
    if (p.openai_compatible !== true) {
      drop('not OpenAI-compatible');
      continue;
    }
    const baseUrl = plainHttpsUrl(p.base_url);
    if (!baseUrl) {
      drop('no fixed https base URL');
      continue;
    }
    const flags = strings(p.flags);
    const badFlag = DROP_FLAGS.find((f) => flags.includes(f));
    if (badFlag) {
      drop(`flagged ${badFlag}`);
      continue;
    }
    const group = chat.get(id);
    if (!group || group.listed === 0) {
      drop('no chat model');
      continue;
    }

    const free = keyless[id] === undefined ? null : record(keyless[id]);
    const auth = free ? (free.auth === 'none' || free.auth === 'optional' ? free.auth : 'bearer') : 'bearer';
    const check = record(browserChecks[id]).chat;
    const browser = check === 'yes' || check === 'no' ? check : 'unknown';
    const wanted = (free && free.discover) ?? discoverKinds[id];
    const discover = DISCOVER_KINDS.includes(wanted) ? wanted : browser === 'yes' ? 'openai' : 'none';

    if (group.byId.size === 0 && discover === 'none') {
      drop('chat models listed without ids, and no way to look them up');
      continue;
    }

    let tier = LIST_TIERS.includes(p.tier) ? p.tier : 'trial';
    if (!LIST_TIERS.includes(p.tier)) warnings.push(`${id}: unknown tier ${JSON.stringify(p.tier)}, treated as trial`);
    if (free) tier = 'keyless';

    const trains = flags.includes('logs-prompts') || (free !== null && free.trains === true) || trainsToo[id] === true;

    const models = [...group.byId.values()]
      .map((m) => ({
        id: m.id,
        name: m.name,
        context: m.context,
        tools: 'unknown',
        vision: m.vision,
        rank: rankOf(m.id, rank),
        trains,
      }))
      .sort((a, b) => b.rank - a.rank || compareText(a.name, b.name) || compareText(a.id, b.id));

    const def = { id, name: text(p.name) || id, baseUrl, auth, tier };
    def.signup = free && auth !== 'bearer' ? 'none' : p.card === true ? 'card' : p.phone === true ? 'phone' : 'email';
    const keyUrl = httpsLink(p.key_url);
    if (keyUrl) def.keyUrl = keyUrl;
    def.browser = browser;

    let limits = {};
    if (knownLimits[id] !== undefined) limits = cleanLimits(knownLimits[id]);
    else if (free && free.limits !== undefined) limits = cleanLimits(free.limits);
    else limits = parseLimits(p.rate_limit, p.quota);
    if (Object.keys(limits).length > 0) def.limits = limits;

    const words = (free && text(free.limitsText)) || limitsText(p.rate_limit, p.quota);
    if (words) def.limitsText = words;

    def.discover = discover;
    def.models = models;
    if (trains) def.trains = true;
    const note = free ? text(free.note) : '';
    if (note) def.notes = note;
    if (isDate(p.verified)) def.verified = p.verified;

    if (free && free.autoRoute === false) noAutoWithoutKey.push(id);
    providers.push(def);
  }

  for (const value of Array.isArray(overlay.local) ? overlay.local : []) {
    const l = record(value);
    const id = text(l.id);
    const baseUrl = loopbackUrl(l.baseUrl);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (!baseUrl) {
      warnings.push(`${id}: a local provider must be on localhost, left out`);
      continue;
    }
    const def = { id, name: text(l.name) || id, baseUrl, auth: 'none', tier: 'local', signup: 'none' };
    const keyUrl = httpsLink(l.keyUrl);
    if (keyUrl) def.keyUrl = keyUrl;
    def.browser = 'yes';
    def.discover = DISCOVER_KINDS.includes(l.discover) ? l.discover : 'openai';
    def.models = [];
    const note = text(l.note);
    if (note) def.notes = note;
    providers.push(def);
  }

  providers.sort(
    (a, b) => TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier) || compareText(a.name, b.name) || compareText(a.id, b.id),
  );
  noAutoWithoutKey.sort(compareText);

  const catalog = {
    generated: latest || (isDate(overlay.checked) ? overlay.checked : ''),
    source: SOURCE,
    noAutoWithoutKey,
    exclude,
    rank,
    providers,
  };
  return { catalog, dropped, warnings };
}

export function serialize(catalog) {
  return `${JSON.stringify(catalog, null, 1)}\n`;
}

export function summarize(catalog) {
  const byTier = TIER_ORDER.map((tier) => `${catalog.providers.filter((p) => p.tier === tier).length} ${tier}`).join(', ');
  const models = catalog.providers.reduce((n, p) => n + p.models.length, 0);
  const web = catalog.providers.filter((p) => p.browser === 'yes' && p.tier !== 'local').length;
  return `${catalog.providers.length} providers (${byTier}), ${models} chat models, ${web} answer a web page, list verified ${catalog.generated || 'unknown'}`;
}

/* ────────────────────────────── command line ────────────────────────────── */

class UsageError extends Error {}

function readJson(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    throw new UsageError(`Cannot read ${file}.`);
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new UsageError(`${file} is not valid JSON.`);
  }
}

const hasList = (dir) => existsSync(join(dir, 'data', 'providers.json')) && existsSync(join(dir, 'data', 'models.json'));

function findList(given, env) {
  const asked = given || text(env.AFA_PATH);
  if (asked) {
    const dir = resolve(asked);
    if (!hasList(dir)) throw new UsageError(`No data/providers.json and data/models.json under ${dir}.`);
    return dir;
  }
  for (const dir of [resolve(REPO, '..', 'awesome-free-ai-apis'), FALLBACK_LIST]) if (hasList(dir)) return dir;
  throw new UsageError('The awesome-free-ai-apis list was not found. Pass its folder, or set AFA_PATH.');
}

function readArgs(argv) {
  const opts = { list: '', out: DEFAULT_OUT, overlay: DEFAULT_OVERLAY, check: false, verbose: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--out' || arg === '--overlay') {
      const next = argv[++i];
      if (!next) throw new UsageError(`${arg} needs a file path.`);
      opts[arg.slice(2)] = resolve(next);
    } else if (arg.startsWith('-')) throw new UsageError(`Unknown option ${arg}.`);
    else if (!opts.list) opts.list = arg;
    else throw new UsageError('Give one path to the list.');
  }
  return opts;
}

const USAGE = 'Usage: node tools/sync-catalog.mjs [path to awesome-free-ai-apis] [--out file] [--overlay file] [--check] [--verbose]';

/** Returns the process exit code. */
export function main(argv, env = process.env, print = console.log, printError = console.error) {
  try {
    const opts = readArgs(argv);
    if (opts.help) {
      print(USAGE);
      return 0;
    }
    const list = findList(opts.list, env);
    const providers = readJson(join(list, 'data', 'providers.json'));
    const models = readJson(join(list, 'data', 'models.json'));
    if (!Array.isArray(providers) || !Array.isArray(models)) throw new UsageError('The list files must each hold a JSON array.');
    const { catalog, dropped, warnings } = buildCatalog(providers, models, readJson(opts.overlay));
    const bytes = serialize(catalog);
    const near = relative(process.cwd(), opts.out);
    const shown = near && !near.startsWith('..') ? near : opts.out;

    for (const warning of warnings) printError(`warning: ${warning}`);
    if (opts.verbose) for (const d of dropped) printError(`left out ${d.id}: ${d.reason}`);

    if (opts.check) {
      const current = existsSync(opts.out) ? readFileSync(opts.out, 'utf8') : null;
      if (current === bytes) {
        print(`${shown} is up to date: ${summarize(catalog)}.`);
        return 0;
      }
      printError(`${shown} is out of date. Run: node tools/sync-catalog.mjs`);
      return 1;
    }
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, bytes);
    print(`Wrote ${shown}: ${summarize(catalog)}.`);
    return 0;
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    printError(err.message);
    printError(USAGE);
    return 2;
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = main(process.argv.slice(2));
