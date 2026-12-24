/** Small hooks and helpers shared by the chat and settings screens. */
import { h } from 'preact';
import type { Component, FunctionComponent } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

/**
 * Skips a render when `same` says the props did not change. Transcript rows use it so that a streamed
 * chunk redraws only the row it belongs to. (Kept local on purpose: preact/compat's memo comes with
 * compat's global patches, which would change how every input in the app behaves.)
 */
export function memo<P extends object>(Inner: FunctionComponent<P>, same: (prev: P, next: P) => boolean): FunctionComponent<P> {
  function Memo(this: Component<P>, props: P) {
    this.shouldComponentUpdate = (next) => !same(this.props as P, next as P);
    return h(Inner as FunctionComponent<object>, props);
  }
  Memo.displayName = `Memo(${Inner.displayName ?? Inner.name})`;
  return Memo as unknown as FunctionComponent<P>;
}

/** The time now, refreshed on a timer while `active`. For countdowns and "2 h ago". */
export function useNow(active: boolean, everyMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [active, everyMs]);
  return now;
}

/** Follows a media query, e.g. "(max-width: 640px)". */
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const list = matchMedia(query);
    const update = (): void => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}

/**
 * Tracks a store action while it runs, for a busy state on its button. Actions settle even when the thing
 * failed (the store shows the reason), so there is nothing to catch here.
 */
export function usePending(): [boolean, (work: Promise<unknown> | void) => void] {
  const [count, setCount] = useState(0);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  const track = (work: Promise<unknown> | void): void => {
    if (!work || typeof work.then !== 'function') return;
    setCount((n) => n + 1);
    const done = (): void => {
      if (alive.current) setCount((n) => n - 1);
    };
    work.then(done, done);
  };
  return [count > 0, track];
}

/** Copies text for the person. Falls back to the old way where the clipboard API is not allowed. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the old way
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

let ids = 0;
/** A unique id for wiring a label to its control. */
export function useId(prefix: string): string {
  return useRef(`${prefix}-${++ids}`).current;
}
