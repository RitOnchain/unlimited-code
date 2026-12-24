/**
 * The sizes of the desktop panels: how wide the sidebar and the agent panel are, and how the editor area is
 * shared with the preview. They are kept in localStorage so the layout comes back the way it was left.
 */

export interface LayoutSizes {
  /** px */
  sidebar: number;
  /** px */
  agent: number;
  /** share of the editor area the preview takes, 0 to 1 */
  preview: number;
  /** share of the preview pane the console takes when it is open, 0 to 1 */
  console: number;
}

export const LAYOUT_KEY = 'uc.layout.v1';

export const LAYOUT_LIMITS = {
  sidebar: { min: 200, max: 480 },
  agent: { min: 360, max: 640 },
  preview: { min: 0.25, max: 0.75 },
  console: { min: 0.15, max: 0.7 },
} as const;

export const DEFAULT_LAYOUT: LayoutSizes = { sidebar: 264, agent: 420, preview: 0.5, console: 0.35 };

/** the editor never gets narrower than this while the panels beside it are dragged */
export const MIN_EDITOR = 320;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

function sane(value: unknown, part: keyof LayoutSizes): number {
  const limit = LAYOUT_LIMITS[part];
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_LAYOUT[part];
  const clamped = clamp(value, limit.min, limit.max);
  return part === 'sidebar' || part === 'agent' ? Math.round(clamped) : clamped;
}

/** Reads what was saved. Anything missing, broken or out of range falls back to the default or the nearest limit. */
export function parseLayout(raw: string | null | undefined): LayoutSizes {
  let saved: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) saved = parsed as Record<string, unknown>;
    } catch {
      // not JSON: use the defaults
    }
  }
  return {
    sidebar: sane(saved.sidebar, 'sidebar'),
    agent: sane(saved.agent, 'agent'),
    preview: sane(saved.preview, 'preview'),
    console: sane(saved.console, 'console'),
  };
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStore(): Store | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    // storage can be switched off (private windows, blocked cookies)
    return null;
  }
}

export function loadLayout(store: Store | null = defaultStore()): LayoutSizes {
  try {
    return parseLayout(store?.getItem(LAYOUT_KEY));
  } catch {
    return { ...DEFAULT_LAYOUT };
  }
}

/** Returns false when the sizes could not be kept (storage full or switched off). The layout still works. */
export function saveLayout(sizes: LayoutSizes, store: Store | null = defaultStore()): boolean {
  try {
    if (!store) return false;
    store.setItem(LAYOUT_KEY, JSON.stringify(parseLayout(JSON.stringify(sizes))));
    return true;
  } catch {
    return false;
  }
}

/**
 * The width a side panel may take while it is dragged: inside its own limits, and never so wide that the editor
 * drops under MIN_EDITOR. `total` is the width of the row and `other` the width of the panel on the far side.
 */
export function clampPanel(part: 'sidebar' | 'agent', wanted: number, total: number, other: number): number {
  const limit = LAYOUT_LIMITS[part];
  const room = Math.max(limit.min, Math.min(limit.max, total - other - MIN_EDITOR));
  return Math.round(clamp(wanted, limit.min, room));
}

export function clampShare(part: 'preview' | 'console', wanted: number): number {
  const limit = LAYOUT_LIMITS[part];
  return clamp(Number.isFinite(wanted) ? wanted : DEFAULT_LAYOUT[part], limit.min, limit.max);
}
