/** Token estimates and context budgeting. ENGINE.md section 9. */
import type { ChatMessage, Limits } from '../contracts';

/**
 * A cheap, steady estimate: four ASCII characters to a token, one token for every other character.
 * A little pessimistic on purpose, so a request that we think fits does fit.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 128) {
      ascii++;
    } else {
      other++;
      // a surrogate pair is one character
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) i++;
    }
  }
  return Math.ceil(ascii / 4) + other;
}

/** Tokens one message costs in a request: its text, its tool calls, and a few for the wrapping. */
export function messageTokens(message: ChatMessage): number {
  let n = estimateTokens(message.content) + 4;
  if (message.role === 'assistant' && message.toolCalls) {
    for (const call of message.toolCalls) n += estimateTokens(call.name) + estimateTokens(JSON.stringify(call.args));
  }
  return n;
}

/** How many input tokens a route can take: what its window leaves after the reply, and what its per-minute limit allows. */
export function inputBudget(route: { context: number; maxOutput: number; limits: Limits }): number {
  let byWindow = 60000;
  if (route.context > 0) {
    const reply = Math.min(route.maxOutput > 0 ? route.maxOutput : 8192, Math.floor(route.context / 4));
    byWindow = route.context - reply - 1024;
  }
  const byRate = route.limits.tpm ? Math.floor(route.limits.tpm * 0.85) : Number.POSITIVE_INFINITY;
  return Math.max(2000, Math.min(byWindow, byRate, 400000));
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** The index after the longest start of `text` that costs at most `budget` tokens. A surrogate pair is never cut. */
function prefixWithin(text: string, budget: number): number {
  let ascii = 0;
  let other = 0;
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    const width = isHigh(c) && i + 1 < text.length && isLow(text.charCodeAt(i + 1)) ? 2 : 1;
    if (c < 128) ascii++;
    else other++;
    if (Math.ceil(ascii / 4) + other > budget) break;
    i += width;
  }
  return i;
}

/** The index where the longest end of `text` that costs at most `budget` tokens starts. */
function suffixWithin(text: string, budget: number): number {
  let ascii = 0;
  let other = 0;
  let i = text.length;
  while (i > 0) {
    const c = text.charCodeAt(i - 1);
    const width = isLow(c) && i >= 2 && isHigh(text.charCodeAt(i - 2)) ? 2 : 1;
    if (c < 128) ascii++;
    else other++;
    if (Math.ceil(ascii / 4) + other > budget) break;
    i -= width;
  }
  return i;
}

/** How many characters (a surrogate pair is one) lie between two indexes. */
function countChars(text: string, from: number, to: number): number {
  let n = 0;
  let i = from;
  while (i < to) {
    i += isHigh(text.charCodeAt(i)) && i + 1 < to && isLow(text.charCodeAt(i + 1)) ? 2 : 1;
    n++;
  }
  return n;
}

/**
 * Cuts the middle out of a long text so it fits `maxTokens`: keeps whole lines from the start (60% of the budget)
 * and from the end (35%), with a line between them that says how much is gone.
 */
export function truncateMiddle(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const lines = text.split('\n');
  const headBudget = Math.floor(maxTokens * 0.6);
  const tailBudget = Math.floor(maxTokens * 0.35);

  let head = 0;
  let used = 0;
  while (head < lines.length) {
    const cost = estimateTokens(lines[head]!) + 1;
    if (used + cost > headBudget) break;
    used += cost;
    head++;
  }
  let tail = 0;
  used = 0;
  while (tail < lines.length - head) {
    const cost = estimateTokens(lines[lines.length - 1 - tail]!) + 1;
    if (used + cost > tailBudget) break;
    used += cost;
    tail++;
  }

  if (head === 0 && tail === 0) {
    // one enormous line: cut by characters, as many as each share of the budget pays for
    const headEnd = prefixWithin(text, headBudget);
    const tailStart = Math.max(headEnd, suffixWithin(text, tailBudget));
    const gone = countChars(text, headEnd, tailStart);
    if (gone <= 0) return text;
    return `${text.slice(0, headEnd)}\n[... ${gone} characters omitted ...]\n${text.slice(tailStart)}`;
  }
  const gone = lines.length - head - tail;
  if (gone <= 0) return text;
  const start = lines.slice(0, head).join('\n');
  const end = lines.slice(lines.length - tail).join('\n');
  const mark = `[... ${gone} lines omitted ...]`;
  if (head === 0) return `${mark}\n${end}`;
  if (tail === 0) return `${start}\n${mark}`;
  return `${start}\n${mark}\n${end}`;
}

export interface ContextPlan {
  /** tool results before this message index are replaced by a one-line stub (0: none) */
  stubBefore: number;
  /** messages 1 up to this index are replaced by a summary (0: none) */
  summarizeBefore: number;
}

/** What a summary costs, roughly. */
const SUMMARY_TOKENS = 300;

/**
 * Decides how to make a conversation fit.
 * `sizes[i]` is the token size of message i; message 0 is the system prompt. `toolResult[i]` says which messages
 * are tool output: those are the cheapest thing to drop, so old ones are stubbed first. Only when that is not
 * enough is the older part summarized, leaving the newest messages that fit in 60% of the budget.
 */
export function planContext(sizes: number[], budget: number, keepRecent = 6, toolResult: boolean[] = [], stubSize = 12): ContextPlan {
  const n = sizes.length;
  let total = 0;
  for (const s of sizes) total += s;
  if (total <= budget || n <= 1) return { stubBefore: 0, summarizeBefore: 0 };

  const stubBefore = Math.max(1, n - keepRecent);
  const eff: number[] = [];
  let stubbed = 0;
  for (let i = 0; i < n; i++) {
    const size = i < stubBefore && toolResult[i] === true ? Math.min(sizes[i]!, stubSize) : sizes[i]!;
    eff.push(size);
    stubbed += size;
  }
  if (stubbed <= budget) return { stubBefore, summarizeBefore: 0 };

  const target = Math.floor(budget * 0.6);
  // suffix[k] = tokens of messages k..n-1 after stubbing
  let suffix = 0;
  const from: number[] = new Array<number>(n + 1).fill(0);
  for (let k = n - 1; k >= 0; k--) {
    suffix += eff[k]!;
    from[k] = suffix;
  }
  for (let k = 1; k < n; k++) {
    if (sizes[0]! + SUMMARY_TOKENS + from[k]! <= target) return { stubBefore, summarizeBefore: k };
  }
  return { stubBefore, summarizeBefore: n - 1 };
}
