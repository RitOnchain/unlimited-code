import { describe, expect, it } from 'vitest';
import { baseName, formatContextSize, formatCountdown, formatDuration, formatTokens, percent, plural, relativeTime } from './format';

describe('formatTokens', () => {
  it('writes small counts in full', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(620)).toBe('620');
    expect(formatTokens(999)).toBe('999');
  });

  it('uses one decimal under ten thousand and none above', () => {
    expect(formatTokens(1000)).toBe('1k');
    expect(formatTokens(1480)).toBe('1.5k');
    expect(formatTokens(5240)).toBe('5.2k');
    expect(formatTokens(9949)).toBe('9.9k');
    expect(formatTokens(9950)).toBe('10k');
    expect(formatTokens(12800)).toBe('13k');
    expect(formatTokens(21340)).toBe('21k');
    expect(formatTokens(60000)).toBe('60k');
    expect(formatTokens(256000)).toBe('256k');
  });

  it('never prints "1000k"', () => {
    expect(formatTokens(999_499)).toBe('999k');
    expect(formatTokens(999_500)).toBe('1M');
    expect(formatTokens(1_000_000)).toBe('1M');
    expect(formatTokens(1_250_000)).toBe('1.3M');
    expect(formatTokens(12_400_000)).toBe('12M');
  });

  it('treats bad input as nothing', () => {
    expect(formatTokens(-5)).toBe('0');
    expect(formatTokens(Number.NaN)).toBe('0');
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBe('0');
    expect(formatTokens(12.6)).toBe('13');
  });
});

describe('formatContextSize', () => {
  it('names a window the way model lists do', () => {
    expect(formatContextSize(8000)).toBe('8K');
    expect(formatContextSize(131072)).toBe('131K');
    expect(formatContextSize(256000)).toBe('256K');
    expect(formatContextSize(262144)).toBe('262K');
    expect(formatContextSize(1_000_000)).toBe('1M');
    expect(formatContextSize(1_048_576)).toBe('1M');
    expect(formatContextSize(2_500_000)).toBe('2.5M');
  });

  it('is empty when the size is unknown', () => {
    expect(formatContextSize(0)).toBe('');
    expect(formatContextSize(Number.NaN)).toBe('');
  });
});

describe('formatCountdown', () => {
  it('shows minutes and seconds', () => {
    expect(formatCountdown(42_000)).toBe('0:42');
    expect(formatCountdown(65_000)).toBe('1:05');
    expect(formatCountdown(600_000)).toBe('10:00');
  });

  it('rounds up, so the last second is never shown as zero too early', () => {
    expect(formatCountdown(41_001)).toBe('0:42');
    expect(formatCountdown(1)).toBe('0:01');
    expect(formatCountdown(1000)).toBe('0:01');
  });

  it('stops at zero', () => {
    expect(formatCountdown(0)).toBe('0:00');
    expect(formatCountdown(-3000)).toBe('0:00');
    expect(formatCountdown(Number.NaN)).toBe('0:00');
  });

  it('adds hours, and switches to days for very long waits', () => {
    expect(formatCountdown(3_723_000)).toBe('1:02:03');
    expect(formatCountdown(47 * 3_600_000)).toBe('47:00:00');
    expect(formatCountdown(72 * 3_600_000)).toBe('3 days');
  });
});

describe('formatDuration', () => {
  it('picks a unit that reads well', () => {
    expect(formatDuration(0)).toBe('0 ms');
    expect(formatDuration(12)).toBe('12 ms');
    expect(formatDuration(999)).toBe('999 ms');
    expect(formatDuration(1000)).toBe('1 s');
    expect(formatDuration(1600)).toBe('1.6 s');
    expect(formatDuration(9949)).toBe('9.9 s');
    expect(formatDuration(9950)).toBe('10 s');
    expect(formatDuration(42_000)).toBe('42 s');
    expect(formatDuration(60_000)).toBe('1 min');
    expect(formatDuration(65_000)).toBe('1 min 5 s');
    expect(formatDuration(3_600_000)).toBe('1 h');
    expect(formatDuration(3_720_000)).toBe('1 h 2 min');
  });
});

describe('relativeTime', () => {
  const now = new Date(2026, 11, 24, 12, 0, 0).getTime();
  const ago = (ms: number): string => relativeTime(now - ms, now);

  it('says "just now" for the last moments and for clocks that disagree', () => {
    expect(ago(0)).toBe('just now');
    expect(ago(44_000)).toBe('just now');
    expect(ago(-60_000)).toBe('just now');
  });

  it('counts minutes, hours and days', () => {
    expect(ago(45_000)).toBe('1 min ago');
    expect(ago(5 * 60_000)).toBe('5 min ago');
    expect(ago(59 * 60_000)).toBe('59 min ago');
    expect(ago(60 * 60_000)).toBe('1 h ago');
    expect(ago(2 * 3_600_000)).toBe('2 h ago');
    expect(ago(23 * 3_600_000)).toBe('23 h ago');
    expect(ago(24 * 3_600_000)).toBe('1 d ago');
    expect(ago(6 * 86_400_000)).toBe('6 d ago');
  });

  it('shows a date after a week, with the year when it differs', () => {
    expect(ago(12 * 86_400_000)).toBe('12 Dec');
    expect(relativeTime(new Date(2025, 2, 3).getTime(), now)).toBe('3 Mar 2025');
  });

  it('is empty for a time that is not a number', () => {
    expect(relativeTime(Number.NaN, now)).toBe('');
  });
});

describe('plural, percent, baseName', () => {
  it('adds an "s" or uses the given plural', () => {
    expect(plural(1, 'file')).toBe('1 file');
    expect(plural(4, 'file')).toBe('4 files');
    expect(plural(0, 'file')).toBe('0 files');
    expect(plural(2, 'search', 'searches')).toBe('2 searches');
  });

  it('rounds a ratio to a whole percent', () => {
    expect(percent(0.8)).toBe('80%');
    expect(percent(0.356)).toBe('36%');
    expect(percent(Number.NaN)).toBe('0%');
  });

  it('keeps the last part of a path', () => {
    expect(baseName('src/util/format.js')).toBe('format.js');
    expect(baseName('README.md')).toBe('README.md');
    expect(baseName('')).toBe('');
  });
});
