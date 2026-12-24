/**
 * What the screen is doing: phone or desktop layout, and whether the on-screen keyboard is up.
 *
 * Phones differ in what happens when the keyboard opens. Android shrinks the page (index.html asks for
 * interactive-widget=resizes-content), iOS keeps the page and shrinks only the visual viewport, often scrolling it too.
 * Both end in the same place here: the app is sized to the part of the screen that can be seen.
 */
import { signal } from '@preact/signals';

/** under this width the app shows one pane at a time */
export const PHONE_QUERY = '(max-width: 899px)';

export const isPhone = signal(false);
/** a text field has focus and the keyboard has taken a good part of the screen */
export const keyboardOpen = signal(false);

/** how much of the height has to go before it counts as a keyboard (browser bars come and go with less) */
const KEYBOARD_MIN = 140;

export interface ViewportReading {
  /** a text field, a text area or an editor has focus */
  editing: boolean;
  /** the height that can be seen now, in px */
  visible: number;
  /** the tallest the window has been at this width */
  full: number;
  /** pinch zoom factor; above 1 the visible height says nothing about a keyboard */
  zoom: number;
}

export function keyboardShown(reading: ViewportReading): boolean {
  if (!reading.editing || reading.zoom > 1.05) return false;
  return reading.full - reading.visible >= KEYBOARD_MIN;
}

/** Remembers the tallest height seen for the current width; a new width (rotation, resize) starts over. */
export function trackFullHeight(state: { width: number; full: number }, width: number, height: number): { width: number; full: number } {
  if (width !== state.width) return { width, full: height };
  return height > state.full ? { width, full: height } : state;
}

export function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  if (target instanceof HTMLInputElement) {
    return !target.readOnly && !target.disabled && !['button', 'checkbox', 'radio', 'range', 'file', 'submit', 'reset', 'color', 'image'].includes(target.type);
  }
  return false;
}

/** iPhone and iPad zoom the page when a text field under 16 px gets focus; the editor uses this to stay at 16 px there. */
export function isIOS(nav: Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'> = navigator): boolean {
  return /iPad|iPhone|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
}

export function isMac(nav: Pick<Navigator, 'userAgent' | 'platform'> = navigator): boolean {
  return /Mac|iPhone|iPad|iPod/.test(nav.platform || nav.userAgent);
}

/** "Ctrl+P" on Windows and Linux, "⌘P" on a Mac. */
export function shortcutLabel(key: string, opts: { shift?: boolean } = {}, mac = typeof navigator !== 'undefined' && isMac()): string {
  if (mac) return `${opts.shift ? '⇧' : ''}⌘${key.toUpperCase()}`;
  return `Ctrl+${opts.shift ? 'Shift+' : ''}${key.toUpperCase()}`;
}

/**
 * Starts watching the window. Call once from the app root; returns the function that stops it.
 * While the keyboard is open it sets --app-h and --app-top on <html>, which the root layout uses.
 */
export function watchViewport(): () => void {
  const media = matchMedia(PHONE_QUERY);
  const visual = window.visualViewport;
  const root = document.documentElement;
  let seen = { width: window.innerWidth, full: visual?.height ?? window.innerHeight };
  let frame = 0;

  const measure = (): void => {
    frame = 0;
    const visible = visual?.height ?? window.innerHeight;
    seen = trackFullHeight(seen, window.innerWidth, Math.max(visible, window.innerHeight));
    const open = keyboardShown({ editing: isEditable(document.activeElement), visible, full: seen.full, zoom: visual?.scale ?? 1 });
    keyboardOpen.value = open;
    if (open) {
      root.style.setProperty('--app-h', `${Math.round(visible)}px`);
      root.style.setProperty('--app-top', `${Math.round(visual?.offsetTop ?? 0)}px`);
    } else {
      root.style.removeProperty('--app-h');
      root.style.removeProperty('--app-top');
    }
  };
  const schedule = (): void => {
    if (!frame) frame = requestAnimationFrame(measure);
  };
  const onMedia = (): void => {
    isPhone.value = media.matches;
  };

  onMedia();
  measure();
  media.addEventListener('change', onMedia);
  window.addEventListener('resize', schedule);
  visual?.addEventListener('resize', schedule);
  visual?.addEventListener('scroll', schedule);
  document.addEventListener('focusin', schedule);
  document.addEventListener('focusout', schedule);
  return () => {
    if (frame) cancelAnimationFrame(frame);
    media.removeEventListener('change', onMedia);
    window.removeEventListener('resize', schedule);
    visual?.removeEventListener('resize', schedule);
    visual?.removeEventListener('scroll', schedule);
    document.removeEventListener('focusin', schedule);
    document.removeEventListener('focusout', schedule);
    root.style.removeProperty('--app-h');
    root.style.removeProperty('--app-top');
  };
}
