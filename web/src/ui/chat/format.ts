/** Small text formatters shared by the chat and settings screens. No DOM and no clock of their own. */

const trimZero = (s: string): string => (s.endsWith('.0') ? s.slice(0, -2) : s);

const whole = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0);

/** A token count for the meter: 620 -> "620", 1480 -> "1.5k", 21340 -> "21k", 1250000 -> "1.3M". */
export function formatTokens(n: number): string {
  const v = whole(n);
  if (v < 1000) return String(v);
  if (v < 9950) return `${trimZero((v / 1000).toFixed(1))}k`;
  if (v < 999_500) return `${Math.round(v / 1000)}k`;
  if (v < 9_950_000) return `${trimZero((v / 1_000_000).toFixed(1))}M`;
  return `${Math.round(v / 1_000_000)}M`;
}

/** A context window as people say it: 8000 -> "8K", 262144 -> "262K", 1000000 -> "1M". "" when unknown. */
export function formatContextSize(n: number): string {
  const v = whole(n);
  if (v === 0) return '';
  if (v < 1000) return String(v);
  if (v < 999_500) return `${Math.round(v / 1000)}K`;
  return `${trimZero((v / 1_000_000).toFixed(1))}M`;
}

const two = (n: number): string => String(n).padStart(2, '0');

/** Time left, rounded up to a whole second: 42000 -> "0:42", 65000 -> "1:05", 3723000 -> "1:02:03". */
export function formatCountdown(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.ceil(ms / 1000)) : 0;
  const hours = Math.floor(total / 3600);
  if (hours >= 48) return `${Math.round(hours / 24)} days`;
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`;
}

/** How long a step took: 12 -> "12 ms", 1600 -> "1.6 s", 65000 -> "1 min 5 s". */
export function formatDuration(ms: number): string {
  const v = whole(ms);
  if (v < 1000) return `${v} ms`;
  if (v < 9950) return `${trimZero((v / 1000).toFixed(1))} s`;
  const seconds = Math.round(v / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "just now", "5 min ago", "2 h ago", "3 d ago", then a date such as "12 Dec" or "12 Dec 2025". */
export function relativeTime(then: number, now: number): string {
  if (!Number.isFinite(then) || !Number.isFinite(now)) return '';
  const seconds = Math.floor((now - then) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.max(1, Math.floor(seconds / 60));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} d ago`;
  const date = new Date(then);
  const label = `${date.getDate()} ${MONTHS[date.getMonth()]!}`;
  return date.getFullYear() === new Date(now).getFullYear() ? label : `${label} ${date.getFullYear()}`;
}

/** plural(1, 'file') -> "1 file", plural(4, 'file') -> "4 files", plural(2, 'search', 'searches') -> "2 searches". */
export function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** 0.8 -> "80%". */
export function percent(ratio: number): string {
  return `${Math.round((Number.isFinite(ratio) ? ratio : 0) * 100)}%`;
}

/** The last part of a path, for chips and tight rows. */
export function baseName(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? path : path.slice(cut + 1);
}
