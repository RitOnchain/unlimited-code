import { describe, expect, test } from 'vitest';
import { SANDBOX } from '../contracts';
import { createRuntime } from './index';
import { MAX_LOG_TEXT, newToken, readFrameMessage, readMessage, scriptLiteral } from './messages';
import { SANDBOX_ATTRS } from './sandbox';

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const from = (extra: Record<string, unknown>): Record<string, unknown> => ({ source: 'uc-preview', token: TOKEN, ...extra });

describe('readMessage', () => {
  test('reads a console line', () => {
    const before = Date.now();
    const result = readMessage(from({ level: 'warn', text: 'careful' }), TOKEN);
    expect(result).toMatchObject({ kind: 'log', log: { level: 'warn', text: 'careful' } });
    if (result?.kind === 'log') expect(result.log.time).toBeGreaterThanOrEqual(before);
    for (const level of ['log', 'info', 'warn', 'error']) {
      expect(readMessage(from({ level, text: 'x' }), TOKEN)).toMatchObject({ kind: 'log', log: { level } });
    }
  });

  test('reads a request to open another page, with the path cleaned', () => {
    expect(readMessage(from({ open: 'about.html' }), TOKEN)).toEqual({ kind: 'open', path: 'about.html' });
    expect(readMessage(from({ open: '/docs/./guide/../index.html' }), TOKEN)).toEqual({ kind: 'open', path: 'docs/index.html' });
    expect(readMessage(from({ open: '' }), TOKEN)).toEqual({ kind: 'open', path: '' });
    for (const bad of ['../outside.html', 'a/../../b.html', 'C:\\x.html', '~/x', 'a\u0000b', 'x'.repeat(2000)]) {
      expect(readMessage(from({ open: bad }), TOKEN), bad).toBeNull();
    }
  });

  test('drops anything without the right token', () => {
    const line = { level: 'log', text: 'hi' };
    expect(readMessage({ source: 'uc-preview', token: 'wrong', ...line }, TOKEN)).toBeNull();
    expect(readMessage({ source: 'uc-preview', ...line }, TOKEN)).toBeNull();
    expect(readMessage({ source: 'uc-preview', token: 7, ...line }, TOKEN)).toBeNull();
    expect(readMessage({ source: 'uc-preview', token: [TOKEN], ...line }, TOKEN)).toBeNull();
    expect(readMessage({ source: 'uc-preview', token: TOKEN.toUpperCase(), ...line }, TOKEN)).toBeNull();
    expect(readMessage({ source: 'uc-preview', token: '', ...line }, '')).toBeNull();
    expect(readMessage({ source: 'someone-else', token: TOKEN, ...line }, TOKEN)).toBeNull();
    expect(readMessage({ token: TOKEN, ...line }, TOKEN)).toBeNull();
  });

  test('drops anything that is not shaped like one of its messages', () => {
    for (const data of [null, undefined, 0, 'log', true, [], [from({ level: 'log', text: 'x' })], () => 1]) {
      expect(readMessage(data, TOKEN)).toBeNull();
    }
    expect(readMessage(from({}), TOKEN)).toBeNull();
    expect(readMessage(from({ level: 'fatal', text: 'x' }), TOKEN)).toBeNull();
    expect(readMessage(from({ level: 'log' }), TOKEN)).toBeNull();
    expect(readMessage(from({ level: 'log', text: 42 }), TOKEN)).toBeNull();
    expect(readMessage(from({ level: 'log', text: { toString: () => 'x' } }), TOKEN)).toBeNull();
    expect(readMessage(from({ level: ['log'], text: 'x' }), TOKEN)).toBeNull();
    expect(readMessage(from({ open: 42 }), TOKEN)).toBeNull();
    expect(readMessage(from({ open: ['a.html'] }), TOKEN)).toBeNull();
    expect(readMessage({ source: 'uc-sandbox', ready: true }, TOKEN)).toBeNull();
  });

  test('cuts long text at 2,000 characters', () => {
    const result = readMessage(from({ level: 'log', text: 'x'.repeat(50_000) }), TOKEN);
    expect(result?.kind === 'log' && result.log.text.length).toBe(MAX_LOG_TEXT);
    expect(result?.kind === 'log' && result.log.text.endsWith('…')).toBe(true);
    const exact = readMessage(from({ level: 'log', text: 'y'.repeat(2000) }), TOKEN);
    expect(exact?.kind === 'log' && exact.log.text).toBe('y'.repeat(2000));
  });

  test('keeps the frame\'s own signals to the runners', () => {
    for (const event of ['start', 'loaded', 'done']) {
      expect(readFrameMessage(from({ event }), TOKEN)).toEqual({ kind: 'event', event });
      expect(readMessage(from({ event }), TOKEN)).toBeNull();
    }
    expect(readFrameMessage(from({ event: 'other' }), TOKEN)).toBeNull();
    expect(readFrameMessage(from({ level: 'error', text: 'boom', uncaught: true }), TOKEN)).toMatchObject({ kind: 'log', uncaught: true });
    expect(readFrameMessage(from({ level: 'error', text: 'boom', uncaught: 'yes' }), TOKEN)).toMatchObject({ uncaught: false });
  });

  test('is what createRuntime hands out', () => {
    const runtime = createRuntime();
    expect(runtime.readMessage(from({ level: 'info', text: 'ok' }), TOKEN)).toMatchObject({ kind: 'log' });
    expect(runtime.readMessage(from({ level: 'info', text: 'ok' }), 'other')).toBeNull();
    expect(Object.keys(runtime).sort()).toEqual(['buildPreview', 'checkPage', 'readMessage', 'runScript']);
  });
});

describe('the sandbox', () => {
  test('never allows the frame to share this site\'s origin', () => {
    expect(SANDBOX_ATTRS.sandbox).toBe(SANDBOX);
    const allowed = SANDBOX_ATTRS.sandbox.split(/\s+/);
    expect(allowed).toContain('allow-scripts');
    expect(allowed).not.toContain('allow-same-origin');
    expect(allowed).not.toContain('allow-top-navigation');
    expect(allowed).not.toContain('allow-popups-to-escape-sandbox');
    expect(SANDBOX_ATTRS.referrerpolicy).toBe('no-referrer');
  });

  test('tokens are long, random and never repeat', () => {
    const tokens = new Set(Array.from({ length: 200 }, newToken));
    expect(tokens.size).toBe(200);
    for (const token of tokens) expect(token).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('scriptLiteral', () => {
  test('cannot end a script element or a string early', () => {
    const nasty = { text: '</script><script>alert(1)</script>', comment: '<!-- x -->', lines: 'a\u2028b\u2029c', quote: '"\\' };
    const literal = scriptLiteral(nasty);
    expect(literal).not.toContain('<');
    expect(literal).not.toContain('\u2028');
    expect(literal).not.toContain('\u2029');
    expect(JSON.parse(literal)).toEqual(nasty);
  });
});
