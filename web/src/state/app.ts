/**
 * What the wiring files share: the live objects behind the store (the open workspace, its agent, the provider
 * hub, the runtime) and the two helpers every action uses, `toast` and `attempt`.
 *
 * Actions never throw. A failure becomes a toast with a plain sentence, and the UI reads the store to see
 * whether the thing worked.
 */
import type { Agent, Runtime, Workspace } from '../contracts';
import { ProviderError } from '../contracts';
import type { Hub } from '../providers';
import * as s from './store';

export interface AppContext {
  ws: Workspace | null;
  agent: Agent | null;
  hub: Hub | null;
  runtime: Runtime | null;
  /** set when the page was opened from the self-host bridge */
  bridge: { origin: string; token: string } | null;
}

export const app: AppContext = { ws: null, agent: null, hub: null, runtime: null, bridge: null };

/* ───────── toasts ───────── */

const TOAST_MS = { info: 4000, warn: 6000, error: 8000 } as const;
const MAX_TOASTS = 4;
let toastSeq = 0;

export function toast(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
  const shown = s.ui.toasts.value;
  // the same sentence twice in a row is noise
  if (shown.some((t) => t.text === text)) return;
  const id = `t${++toastSeq}`;
  s.ui.toasts.value = [...shown.slice(-(MAX_TOASTS - 1)), { id, level, text }];
  setTimeout(() => dismissToast(id), TOAST_MS[level]);
}

export function dismissToast(id: string): void {
  s.ui.toasts.value = s.ui.toasts.value.filter((t) => t.id !== id);
}

/* ───────── errors ───────── */

const PROVIDER_SENTENCES: Record<ProviderError['cls'], string> = {
  rate_short: 'That provider is busy right now. Try again in a moment.',
  rate_long: "That provider's free allowance is used up for now.",
  auth: 'The key was refused. Check it in Settings.',
  payment: 'That provider wants payment for this model.',
  model_gone: 'That model is no longer offered.',
  context: 'The conversation is too long for that model.',
  overloaded: 'That provider is overloaded right now.',
  server: 'That provider is having trouble right now.',
  network: 'No answer from that provider. Check your connection.',
  bad_request: 'That provider did not accept the request.',
  filtered: "The provider's content filter blocked the reply.",
  aborted: 'Stopped.',
};

export function isAbort(e: unknown): boolean {
  return (e instanceof DOMException && e.name === 'AbortError') || (e instanceof ProviderError && e.cls === 'aborted');
}

/** A sentence a person can act on. Never a stack, never a key. */
export function explain(e: unknown): string {
  if (e instanceof ProviderError) return PROVIDER_SENTENCES[e.cls];
  if (e instanceof Error && e.message !== '') return e.message.length > 300 ? `${e.message.slice(0, 300)}…` : e.message;
  return 'Something went wrong.';
}

/**
 * Runs one action body. Returns true when it finished, false when it failed (after a toast) or was cancelled.
 * `sorry` says what did not happen, as a whole sentence; the reason is added after it.
 */
export async function attempt(sorry: string, body: () => Promise<void> | void): Promise<boolean> {
  try {
    await body();
    return true;
  } catch (e) {
    if (isAbort(e)) return false;
    const why = explain(e);
    toast(why === sorry || sorry === '' ? why : `${sorry} ${why}`, 'error');
    return false;
  }
}

/** Calls `fn` once things have been quiet for `ms`. */
export function debounce(fn: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      fn();
    }, ms);
  };
}
