/** Turns a failed request into one of a few classes the router knows how to react to. ENGINE.md section 7. */
import type { ErrorClass } from '../contracts';

export interface ErrorFacts {
  status?: number;
  body?: string;
  retryAfterSec?: number;
  /** no answer at all: offline, DNS, or blocked by the browser */
  network?: boolean;
}

const has = (text: string, ...words: string[]): boolean => words.some((w) => text.includes(w));

export function classifyError(facts: ErrorFacts): { cls: ErrorClass; retryAfterMs?: number } {
  const status = facts.status ?? 0;
  const body = (facts.body ?? '').toLowerCase();
  const retryAfterMs = facts.retryAfterSec !== undefined && facts.retryAfterSec >= 0 ? Math.round(facts.retryAfterSec * 1000) : undefined;
  const done = (cls: ErrorClass): { cls: ErrorClass; retryAfterMs?: number } => (retryAfterMs === undefined ? { cls } : { cls, retryAfterMs });

  if (facts.network === true) return done('network');

  if (status === 413 || has(body, 'context length', 'context window', 'maximum context', 'too many tokens', 'prompt is too long', 'reduce the length')) {
    return done('context');
  }

  if (status === 429 || (status === 403 && has(body, 'rate limit', 'too many requests'))) {
    const long = (facts.retryAfterSec !== undefined && facts.retryAfterSec > 120) || has(body, 'daily', 'per day', 'per-day', 'quota', 'monthly');
    return done(long ? 'rate_long' : 'rate_short');
  }

  if (status === 401 || status === 403 || (status === 400 && has(body, 'api key', 'api_key', 'apikey', 'unauthorized', 'invalid token'))) {
    return done('auth');
  }

  if (status === 402 || (body.includes('insufficient') && has(body, 'credit', 'balance', 'quota')) || body.includes('billing')) {
    return done('payment');
  }

  if (status === 404 || has(body, 'model_not_found', 'does not exist', 'no such model', 'not a valid model')) {
    return done('model_gone');
  }

  if (has(body, 'content_filter', 'content policy') || (body.includes('safety') && body.includes('blocked'))) {
    return done('filtered');
  }

  if (status === 408 || status === 503 || status === 504 || status === 524 || status === 529 || body.includes('overloaded')) {
    return done('overloaded');
  }

  if (status >= 500 && status <= 599) return done('server');

  return done('bad_request');
}

/** True when a provider says this model cannot use tools. The client then switches to the text tool protocol. */
export function mentionsNoTools(bodyText: string): boolean {
  const body = bodyText.toLowerCase();
  return has(body, 'tool', 'function') && has(body, 'not supported', 'unsupported', 'does not support', 'not available');
}
