import { describe, expect, it } from 'vitest';
import { timeAgo } from './time';

describe('timeAgo', () => {
  const now = 1_800_000_000_000;
  const ago = (ms: number) => timeAgo(now - ms, now);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  it('says how long ago in plain words', () => {
    expect(ago(0)).toBe('just now');
    expect(ago(40_000)).toBe('just now');
    expect(ago(minute)).toBe('1 minute ago');
    expect(ago(12 * minute)).toBe('12 minutes ago');
    expect(ago(hour)).toBe('1 hour ago');
    expect(ago(5 * hour)).toBe('5 hours ago');
    expect(ago(day)).toBe('yesterday');
    expect(ago(6 * day)).toBe('6 days ago');
    expect(ago(45 * day)).toBe('2 months ago');
    expect(ago(400 * day)).toBe('1 year ago');
    expect(ago(900 * day)).toBe('2 years ago');
  });

  it('treats a time in the future as now', () => {
    expect(timeAgo(now + hour, now)).toBe('just now');
  });
});
