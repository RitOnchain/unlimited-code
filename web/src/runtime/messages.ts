/**
 * What a sandboxed frame may say to the app, and the one place where it is read.
 *
 * A frame runs project code, so everything it posts is untrusted: the shape is checked field by field, text is
 * cut to a fixed length, and a path goes through the engine before anyone uses it. A message without the secret
 * token of the document it claims to come from is dropped.
 */
import type { RuntimeLog, WsPath } from '../contracts';
import { normalizePath } from '../engine';

/** Marks our messages among whatever else a page posts. */
export const MESSAGE_SOURCE = 'uc-preview';
export const MAX_LOG_TEXT = 2000;
const MAX_PATH = 1024;

export type FrameMessage =
  | { kind: 'log'; log: RuntimeLog; uncaught: boolean }
  | { kind: 'open'; path: WsPath }
  /** start: the frame's own script is running. loaded: the page finished loading. done: a script run has ended. */
  | { kind: 'event'; event: 'start' | 'loaded' | 'done' };

const LEVELS: readonly string[] = ['log', 'info', 'warn', 'error'];
const EVENTS: readonly string[] = ['start', 'loaded', 'done'];

function cut(text: string): string {
  return text.length > MAX_LOG_TEXT ? `${text.slice(0, MAX_LOG_TEXT - 1)}…` : text;
}

/** Everything a frame can send, for the runners in this folder. Null for anything else, or a wrong token. */
export function readFrameMessage(data: unknown, token: string, now: number = Date.now()): FrameMessage | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (d.source !== MESSAGE_SOURCE || typeof d.token !== 'string' || token === '' || d.token !== token) return null;
  if (typeof d.level === 'string' && typeof d.text === 'string') {
    if (!LEVELS.includes(d.level)) return null;
    return { kind: 'log', log: { level: d.level as RuntimeLog['level'], text: cut(d.text), time: now }, uncaught: d.uncaught === true };
  }
  if (typeof d.open === 'string') {
    if (d.open.length > MAX_PATH) return null;
    const clean = normalizePath(d.open);
    return clean.ok ? { kind: 'open', path: clean.path } : null;
  }
  if (typeof d.event === 'string' && EVENTS.includes(d.event)) return { kind: 'event', event: d.event as 'start' | 'loaded' | 'done' };
  return null;
}

/** The part of the above that the app's store gets: console lines, and requests to show another page of the project. */
export function readMessage(data: unknown, token: string): { kind: 'log'; log: RuntimeLog } | { kind: 'open'; path: WsPath } | null {
  const message = readFrameMessage(data, token);
  if (message === null || message.kind === 'event') return null;
  return message.kind === 'log' ? { kind: 'log', log: message.log } : message;
}

/** A fresh secret for one document: 128 random bits as hex. */
export function newToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/** A value written into an inline script: valid JavaScript that cannot end the script element or a string early. */
export function scriptLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
