/** What the settings screen says about a provider: its status chip, its order in the list, its use so far. Pure. */
import type { ErrorClass, ProviderDef, ProviderTier, ProviderUsage } from '../../contracts';
import type { ProviderView } from '../../state/store';
import { formatTokens, plural } from '../chat/format';

export type StatusKind = 'ready' | 'needs-key' | 'local-off' | 'selfhost' | 'unavailable' | 'off';

export interface ProviderStatus {
  kind: StatusKind;
  /** the words on the chip */
  label: string;
  /** one more sentence, shown when the card is open */
  detail?: string;
}

export const SELF_HOST_NOTE = 'This provider does not answer web pages. It works when you self-host.';

/**
 * Switched off wins over everything. Then: ready (and why), a local server that is not running,
 * a provider only the self-host bridge can reach, and last a provider that only needs a key.
 */
export function providerStatus(view: Pick<ProviderView, 'def' | 'hasKey' | 'enabled' | 'ready'>): ProviderStatus {
  const { def } = view;
  if (!view.enabled) return { kind: 'off', label: 'Off' };
  if (view.ready) {
    if (def.tier === 'local') return { kind: 'ready', label: 'Ready: on this computer' };
    return { kind: 'ready', label: view.hasKey ? 'Ready: your key' : 'Ready: no key needed' };
  }
  if (def.tier === 'local') {
    return { kind: 'local-off', label: 'On this computer: not running', detail: 'Start it on this computer, then press Test.' };
  }
  if (def.browser === 'no') return { kind: 'selfhost', label: 'Needs self-hosting', detail: SELF_HOST_NOTE };
  if (def.auth === 'none') return { kind: 'unavailable', label: 'Not available right now' };
  return { kind: 'needs-key', label: 'Needs a free key' };
}

/** How much effort the sign-up takes, in words. */
export function signupWords(signup: ProviderDef['signup']): string {
  switch (signup) {
    case 'none':
      return 'No sign-up needed';
    case 'email':
      return 'Email only';
    case 'phone':
      return 'Needs a phone check';
    case 'card':
      return 'Needs a card on file';
  }
}

export function tierWords(tier: ProviderTier): string {
  switch (tier) {
    case 'keyless':
      return 'No key needed';
    case 'permanent':
      return 'Free tier';
    case 'renewable':
      return 'Free credits that renew';
    case 'trial':
      return 'One-time trial credits';
    case 'local':
      return 'Runs on this computer';
    case 'custom':
      return 'Added by you';
  }
}

/** "37 requests this hour · 112 today · 412k tokens today", or null when nothing was sent yet. */
export function usageWords(usage: ProviderUsage | undefined): string | null {
  if (!usage) return null;
  const parts: string[] = [];
  if (usage.hour > 0) parts.push(`${plural(usage.hour, 'request')} this hour`);
  if (usage.day > 0 && usage.day !== usage.hour) parts.push(usage.hour > 0 ? `${usage.day} today` : `${plural(usage.day, 'request')} today`);
  if (usage.tokensDay > 0) parts.push(`${formatTokens(usage.tokensDay)} tokens today`);
  return parts.length ? parts.join(' · ') : null;
}

/** Why a provider is resting, in a few words. null when there is nothing worth saying. */
export function errorWords(cls: ErrorClass | undefined): string | null {
  switch (cls) {
    case 'rate_short':
      return 'It hit a short-term limit';
    case 'rate_long':
      return 'It hit its daily limit';
    case 'auth':
      return 'The key was refused';
    case 'payment':
      return 'The provider asked for payment';
    case 'model_gone':
      return 'A model is no longer offered';
    case 'overloaded':
      return 'The provider is overloaded';
    case 'server':
      return 'The provider had an error';
    case 'network':
      return 'No answer. It may be offline or blocked';
    case 'bad_request':
      return 'The provider refused the request';
    default:
      return null;
  }
}

export type ProviderFilter = 'all' | 'ready' | 'needs-key' | 'selfhost' | 'local';

export const PROVIDER_FILTERS: { id: ProviderFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'ready', label: 'Ready' },
  { id: 'needs-key', label: 'Needs a key' },
  { id: 'selfhost', label: 'Self-host only' },
  { id: 'local', label: 'On this computer' },
];

/** Does this provider pass the quick filter and the search words? The words match its name, its id or one of its models. */
export function matchesProvider(view: Pick<ProviderView, 'def' | 'hasKey' | 'enabled' | 'ready'>, filter: ProviderFilter, query: string): boolean {
  const { def } = view;
  if (filter === 'ready' && providerStatus(view).kind !== 'ready') return false;
  if (filter === 'needs-key' && providerStatus(view).kind !== 'needs-key') return false;
  if (filter === 'selfhost' && def.browser !== 'no') return false;
  if (filter === 'local' && def.tier !== 'local') return false;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [def.name, def.id, ...def.models.flatMap((m) => [m.name, m.id])].join('\n').toLowerCase();
  return words.every((w) => hay.includes(w));
}

const TIER_ORDER: ProviderTier[] = ['keyless', 'permanent', 'renewable', 'trial', 'local', 'custom'];

const bestRank = (def: ProviderDef): number => def.models.reduce((best, m) => Math.max(best, m.rank), 0);

/** Lower comes first: ready, then a quick email sign-up, a local server to start, harder sign-ups, self-host only, off. */
export function providerRank(view: Pick<ProviderView, 'def' | 'hasKey' | 'enabled' | 'ready'>): number {
  const status = providerStatus(view);
  switch (status.kind) {
    case 'ready':
      return 0;
    case 'needs-key':
      return view.def.browser === 'yes' && (view.def.signup === 'email' || view.def.signup === 'none') ? 1 : 3;
    case 'local-off':
      return 2;
    case 'unavailable':
      return 4;
    case 'selfhost':
      return 5;
    case 'off':
      return 6;
  }
}

/** The useful order for the list. Stable, and it does not change the array it is given. */
export function sortProviders<T extends Pick<ProviderView, 'def' | 'hasKey' | 'enabled' | 'ready'>>(views: readonly T[]): T[] {
  return [...views].sort(
    (a, b) =>
      providerRank(a) - providerRank(b) ||
      TIER_ORDER.indexOf(a.def.tier) - TIER_ORDER.indexOf(b.def.tier) ||
      bestRank(b.def) - bestRank(a.def) ||
      a.def.name.localeCompare(b.def.name),
  );
}

/** Checks the "Add your own endpoint" form. Returns the first problem as a sentence, or null when it is fine. */
export function endpointProblem(input: { name: string; baseUrl: string; model: string }): string | null {
  if (!input.name.trim()) return 'Give the endpoint a name.';
  const raw = input.baseUrl.trim();
  if (!raw) return 'Enter the base URL, for example http://localhost:1234/v1.';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'That base URL is not a web address. It should start with http:// or https://.';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'The base URL should start with http:// or https://.';
  if (url.username || url.password) return 'Leave the key out of the URL. Put it in the key field.';
  if (!input.model.trim()) return 'Enter the model id the server expects.';
  return null;
}

/** A check older than this many days may no longer match what the provider offers. */
export const CHECK_STALE_DAYS = 30;

/** Days from a YYYY-MM-DD date to the UTC day of `today`. null when the date is not a real calendar date. */
function daysSince(date: string, today: Date): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parts = date.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const then = Date.UTC(year, month - 1, day);
  const back = new Date(then);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
  const now = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.floor((now - then) / 86_400_000);
}

/** "Checked 2026-12-10", with a warning when that check is older than CHECK_STALE_DAYS. null when there is no usable date. */
export function checkedWords(verified: string | undefined, today: Date = new Date()): string | null {
  if (!verified) return null;
  const days = daysSince(verified, today);
  if (days === null) return null;
  if (days > CHECK_STALE_DAYS) return `Checked ${verified} (over ${CHECK_STALE_DAYS} days ago, may be out of date)`;
  return `Checked ${verified}`;
}

/** The base URL as the client wants it: trimmed, no trailing slash. */
export function cleanBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}
