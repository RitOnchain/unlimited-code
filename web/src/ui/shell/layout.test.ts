import { describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT, LAYOUT_KEY, LAYOUT_LIMITS, MIN_EDITOR, clampPanel, clampShare, loadLayout, parseLayout, saveLayout } from './layout';

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe('parseLayout', () => {
  it('uses the defaults when nothing was saved or it is not readable', () => {
    expect(parseLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('')).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('{not json')).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('[1,2,3]')).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('"wide"')).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('null')).toEqual(DEFAULT_LAYOUT);
  });

  it('keeps saved sizes that are in range', () => {
    expect(parseLayout('{"sidebar":300,"agent":500,"preview":0.4,"console":0.5}')).toEqual({ sidebar: 300, agent: 500, preview: 0.4, console: 0.5 });
  });

  it('pulls sizes back inside their limits', () => {
    expect(parseLayout('{"sidebar":5,"agent":9000,"preview":0.99,"console":0}')).toEqual({
      sidebar: LAYOUT_LIMITS.sidebar.min,
      agent: LAYOUT_LIMITS.agent.max,
      preview: LAYOUT_LIMITS.preview.max,
      console: LAYOUT_LIMITS.console.min,
    });
  });

  it('falls back part by part for missing or wrong values', () => {
    expect(parseLayout('{"sidebar":"300","agent":null,"preview":0.3}')).toEqual({ ...DEFAULT_LAYOUT, preview: 0.3 });
    expect(parseLayout('{"agent":480.6}')).toEqual({ ...DEFAULT_LAYOUT, agent: 481 });
    expect(parseLayout('{"sidebar":1e999}')).toEqual(DEFAULT_LAYOUT);
  });

  it('starts the agent panel at about 420 px, inside 360 to 640', () => {
    expect(DEFAULT_LAYOUT.agent).toBe(420);
    expect(LAYOUT_LIMITS.agent).toEqual({ min: 360, max: 640 });
  });
});

describe('saving and loading', () => {
  it('round-trips through storage under the versioned key', () => {
    const store = memoryStore();
    const sizes = { sidebar: 320, agent: 460, preview: 0.6, console: 0.4 };
    expect(saveLayout(sizes, store)).toBe(true);
    expect([...store.data.keys()]).toEqual([LAYOUT_KEY]);
    expect(LAYOUT_KEY).toBe('uc.layout.v1');
    expect(loadLayout(store)).toEqual(sizes);
  });

  it('never stores a size outside the limits', () => {
    const store = memoryStore();
    saveLayout({ sidebar: 9999, agent: 1, preview: 2, console: -1 }, store);
    expect(JSON.parse(store.data.get(LAYOUT_KEY)!)).toEqual({
      sidebar: LAYOUT_LIMITS.sidebar.max,
      agent: LAYOUT_LIMITS.agent.min,
      preview: LAYOUT_LIMITS.preview.max,
      console: LAYOUT_LIMITS.console.min,
    });
  });

  it('reads what an older run saved', () => {
    const store = memoryStore({ [LAYOUT_KEY]: '{"sidebar":240,"agent":400}' });
    expect(loadLayout(store)).toEqual({ ...DEFAULT_LAYOUT, sidebar: 240, agent: 400 });
  });

  it('works without storage and when storage throws', () => {
    expect(loadLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(saveLayout(DEFAULT_LAYOUT, null)).toBe(false);
    const broken = {
      getItem: (): string | null => {
        throw new Error('storage is off');
      },
      setItem: (): void => {
        throw new Error('quota');
      },
    };
    expect(loadLayout(broken)).toEqual(DEFAULT_LAYOUT);
    expect(saveLayout(DEFAULT_LAYOUT, broken)).toBe(false);
  });
});

describe('clampPanel', () => {
  it('keeps a dragged panel inside its own limits', () => {
    expect(clampPanel('sidebar', 100, 1440, 420)).toBe(LAYOUT_LIMITS.sidebar.min);
    expect(clampPanel('sidebar', 900, 1920, 420)).toBe(LAYOUT_LIMITS.sidebar.max);
    expect(clampPanel('agent', 100, 1440, 264)).toBe(360);
    expect(clampPanel('agent', 900, 1920, 264)).toBe(640);
    expect(clampPanel('agent', 501.4, 1920, 264)).toBe(501);
  });

  it('stops before the editor gets too narrow', () => {
    // 1100 wide, agent 420: the sidebar may take 1100 - 420 - 320 = 360
    expect(clampPanel('sidebar', 480, 1100, 420)).toBe(1100 - 420 - MIN_EDITOR);
    expect(clampPanel('agent', 640, 1100, 264)).toBe(1100 - 264 - MIN_EDITOR);
  });

  it('never goes under the minimum, even in a window that is too small for everything', () => {
    expect(clampPanel('sidebar', 480, 900, 640)).toBe(LAYOUT_LIMITS.sidebar.min);
    expect(clampPanel('agent', 640, 900, 480)).toBe(LAYOUT_LIMITS.agent.min);
  });
});

describe('clampShare', () => {
  it('keeps the preview and console shares in range', () => {
    expect(clampShare('preview', 0.5)).toBe(0.5);
    expect(clampShare('preview', 0.01)).toBe(0.25);
    expect(clampShare('preview', 5)).toBe(0.75);
    expect(clampShare('console', Number.NaN)).toBe(DEFAULT_LAYOUT.console);
  });
});
