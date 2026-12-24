import { describe, expect, it } from 'vitest';
import { isIOS, isMac, keyboardShown, shortcutLabel, trackFullHeight } from './viewport';

describe('keyboardShown', () => {
  it('is true when a text field has focus and the screen got much shorter', () => {
    expect(keyboardShown({ editing: true, visible: 420, full: 760, zoom: 1 })).toBe(true);
    expect(keyboardShown({ editing: true, visible: 318, full: 568, zoom: 1 })).toBe(true);
  });

  it('is false without a focused text field, however short the screen is', () => {
    expect(keyboardShown({ editing: false, visible: 420, full: 760, zoom: 1 })).toBe(false);
  });

  it('is false when only the browser bars moved', () => {
    expect(keyboardShown({ editing: true, visible: 664, full: 753, zoom: 1 })).toBe(false);
    expect(keyboardShown({ editing: true, visible: 760, full: 760, zoom: 1 })).toBe(false);
  });

  it('is false while the page is pinch-zoomed', () => {
    expect(keyboardShown({ editing: true, visible: 380, full: 760, zoom: 2 })).toBe(false);
  });
});

describe('trackFullHeight', () => {
  it('remembers the tallest height at one width', () => {
    let seen = { width: 390, full: 664 };
    seen = trackFullHeight(seen, 390, 753);
    expect(seen).toEqual({ width: 390, full: 753 });
    expect(trackFullHeight(seen, 390, 400)).toBe(seen);
  });

  it('starts over when the width changes, as on rotation', () => {
    expect(trackFullHeight({ width: 390, full: 753 }, 844, 340)).toEqual({ width: 844, full: 340 });
  });
});

describe('platform checks', () => {
  it('spots iPhone and iPad, also an iPad that says it is a Mac', () => {
    expect(isIOS({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', platform: 'iPhone', maxTouchPoints: 5 })).toBe(true);
    expect(isIOS({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 })).toBe(true);
    expect(isIOS({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 })).toBe(false);
    expect(isIOS({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', platform: 'Linux armv81', maxTouchPoints: 5 })).toBe(false);
  });

  it('writes shortcuts the way the platform does', () => {
    expect(isMac({ userAgent: '', platform: 'MacIntel' })).toBe(true);
    expect(isMac({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64' })).toBe(false);
    expect(shortcutLabel('p', {}, true)).toBe('⌘P');
    expect(shortcutLabel('p', {}, false)).toBe('Ctrl+P');
    expect(shortcutLabel('f', { shift: true }, true)).toBe('⇧⌘F');
    expect(shortcutLabel('f', { shift: true }, false)).toBe('Ctrl+Shift+F');
  });
});
