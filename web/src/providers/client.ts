/**
 * The streaming chat client: one OpenAI-compatible request in, a stream of provider-neutral events out.
 *
 * Free hosts differ in small ways, so this file is where they are made to look the same: reasoning under two
 * names, usage in different chunks, errors inside a 200, tool calls that some models can only write as text.
 * It also heals the three request shapes hosts most often refuse (tools, stream_options, max_tokens) and
 * remembers the fix, so the same host is not asked the wrong way twice.
 *
 * The key is read here, sent to its own provider, and never put into an event, an error or a log.
 */
import type { ChatClient, ChatMessage, ChatRequest, FinishReason, RouteRef, StreamEvent, ToolCall, ToolSpec, Usage } from '../contracts';
import { ProviderError } from '../contracts';
import {
  classifyError,
  estimateTokens,
  mentionsNoTools,
  parseArgs,
  renderToolCall,
  renderToolResult,
  SseParser,
  textProtoInstructions,
  TextProtoParser,
  ToolCallAssembler,
} from '../engine';
import { defaultFetch, readText, withoutKey, type FetchFn } from './http';

/** Where a route's requests go. `key` is absent for keyless use. */
export interface ResolvedRoute {
  baseUrl: string;
  key?: string;
  /** send through the self-host bridge, because this provider does not answer web pages */
  viaProxy?: boolean;
}

export interface ProxyRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

/** What the client remembers about a route between requests. Kept by the hub. */
export interface ClientCaps {
  toolMode(route: RouteRef): 'native' | 'text';
  setToolMode(route: RouteRef, mode: 'native' | 'text'): void;
  flag(route: RouteRef, name: string): boolean;
  setFlag(route: RouteRef, name: string): void;
}

export interface ChatClientDeps {
  /** May throw a ProviderError when the route cannot be used. */
  resolve(route: RouteRef): ResolvedRoute;
  fetch?: FetchFn;
  proxy?(init: ProxyRequest): Promise<Response>;
  caps: ClientCaps;
  now?: () => number;
  /** how long to wait for the first byte of a reply; default 90 s (some free models take over a minute to start) */
  firstByteMs?: number;
  /** how long a stream may go silent before it is given up; default 60 s */
  idleMs?: number;
}

/** the host does not accept stream_options */
export const FLAG_NO_STREAM_OPTIONS = 'no_stream_options';
/** the host wants max_completion_tokens instead of max_tokens */
export const FLAG_MAX_COMPLETION_TOKENS = 'max_completion_tokens';

export const FIRST_BYTE_MS = 90_000;
export const IDLE_MS = 60_000;
const DEFAULT_MAX_TOKENS = 8192;
/** Reasoning counts against max_tokens: a smaller budget can be used up before any answer is written. */
const MIN_MAX_TOKENS = 4096;
const ERROR_BODY_CHARS = 2000;
const DETAIL_CHARS = 300;
const MAX_JSON_REPLY_CHARS = 8_000_000;
const FIRST_USER_STUB = '(earlier messages were left out)';

/* ────────────────────────────── small helpers ────────────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/* ────────────────────────────── the request ────────────────────────────── */

type WireToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };

interface WireAssistant {
  role: 'assistant';
  content: string | null;
  tool_calls?: WireToolCall[];
}

export type WireMessage = { role: 'system' | 'user'; content: string } | WireAssistant | { role: 'tool'; tool_call_id: string; content: string };

/**
 * Turns the neutral history into what goes on the wire.
 *
 * `native` is true only when tools are sent with the request. Otherwise calls and results are written into the
 * text: a host that is given no tools may refuse tool_calls and tool messages in the history.
 * `instructions` is the text-protocol section for the system message, or '' when the model is not asked to call tools.
 */
export function toWireMessages(messages: readonly ChatMessage[], native: boolean, instructions: string): WireMessage[] {
  let lead = 0;
  const systemParts: string[] = [];
  while (lead < messages.length) {
    const first = messages[lead];
    if (first === undefined || first.role !== 'system') break;
    if (first.content.trim() !== '') systemParts.push(first.content);
    lead++;
  }
  if (instructions !== '') systemParts.push(instructions);

  const out: WireMessage[] = [];
  /** ids of the calls in the assistant message the following tool messages may answer */
  let open = new Set<string>();

  for (let i = lead; i < messages.length; i++) {
    const m = messages[i];
    if (m === undefined) continue;
    if (m.role === 'user' || m.role === 'system') {
      // A system message after the start is passed on as a user message: most hosts allow only one, first.
      out.push({ role: 'user', content: m.content });
      open = new Set();
    } else if (m.role === 'assistant') {
      const calls = m.toolCalls ?? [];
      if (m.content.trim() === '' && calls.length === 0) continue;
      if (native) {
        const wire: WireAssistant = { role: 'assistant', content: m.content.trim() === '' && calls.length > 0 ? null : m.content };
        if (calls.length > 0) {
          wire.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } }));
        }
        out.push(wire);
        open = new Set(calls.map((c) => c.id));
      } else {
        const parts = m.content.trim() === '' ? [] : [m.content];
        for (const c of calls) parts.push(renderToolCall({ name: c.name, args: c.args ?? {} }));
        out.push({ role: 'assistant', content: parts.join('\n') });
      }
    } else if (native && open.has(m.callId)) {
      out.push({ role: 'tool', tool_call_id: m.callId, content: m.content === '' ? '(no output)' : m.content });
    } else {
      // Text mode, or a result whose call is no longer in the history: it travels as text.
      out.push({ role: 'user', content: renderToolResult(m.name, m.content, m.isError === true) });
      open = new Set();
    }
  }

  // Neighbouring user messages become one: several chat templates insist that roles alternate.
  const merged: WireMessage[] = [];
  for (const m of out) {
    const last = merged[merged.length - 1];
    if (m.role === 'user' && last !== undefined && last.role === 'user') last.content = `${last.content}\n\n${m.content}`;
    else merged.push(m);
  }
  const head = merged[0];
  if (head !== undefined && head.role !== 'user') merged.unshift({ role: 'user', content: FIRST_USER_STUB });

  const system = systemParts.join('\n\n');
  return system === '' ? merged : [{ role: 'system', content: system }, ...merged];
}

function wireTools(tools: readonly ToolSpec[]): unknown[] {
  return tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

/* ────────────────────────────── reading a reply ────────────────────────────── */

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

/** Length of the longest end of `value` that is the beginning of `tag` (but not all of it). */
function partialTag(value: string, tag: string): number {
  for (let n = Math.min(value.length, tag.length - 1); n > 0; n--) {
    if (tag.startsWith(value.slice(value.length - n))) return n;
  }
  return 0;
}

/**
 * The engine's splitThink, applied to a reply as it streams: what is inside <think> blocks goes to `reasoning`,
 * the rest to `text`. A tail that may be the start of a tag is held back until the next piece settles it.
 */
export class ThinkSplitter {
  private buf = '';
  private inside = false;

  feed(delta: string): { text: string; reasoning: string } {
    this.buf += delta;
    let out = '';
    let reasoning = '';
    for (;;) {
      const tag = this.inside ? THINK_CLOSE : THINK_OPEN;
      const at = this.buf.indexOf(tag);
      if (at === -1) {
        const keep = partialTag(this.buf, tag);
        const ready = this.buf.slice(0, this.buf.length - keep);
        if (this.inside) reasoning += ready;
        else out += ready;
        this.buf = this.buf.slice(this.buf.length - keep);
        return { text: out, reasoning };
      }
      if (this.inside) reasoning += this.buf.slice(0, at);
      else out += this.buf.slice(0, at);
      this.buf = this.buf.slice(at + tag.length);
      this.inside = !this.inside;
    }
  }

  /** What was held back when the reply ended. A block left open counts as reasoning. */
  finish(): { text: string; reasoning: string } {
    const rest = this.buf;
    this.buf = '';
    return this.inside ? { text: '', reasoning: rest } : { text: rest, reasoning: '' };
  }
}

function finishOf(raw: string | null, hadCalls: boolean): FinishReason {
  if (hadCalls) return 'tool_calls';
  switch ((raw ?? '').toLowerCase()) {
    case 'stop':
    case 'end_turn':
    case 'stop_sequence':
    case 'eos':
      return 'stop';
    case 'length':
    case 'max_tokens':
    case 'max_output_tokens':
      return 'length';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'content_filter':
    case 'safety':
    case 'recitation':
    case 'prohibited_content':
      return 'filtered';
    default:
      return 'unknown';
  }
}

function usageOf(value: unknown): Usage | null {
  if (!isRecord(value)) return null;
  const input = value.prompt_tokens ?? value.input_tokens;
  const output = value.completion_tokens ?? value.output_tokens;
  if (typeof input !== 'number' && typeof output !== 'number') return null;
  const whole = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
  return { input: whole(input), output: whole(output) };
}

/** Text out of `content` or `reasoning`, which a few hosts send as a list of parts instead of a string. */
function partsText(value: unknown, kinds: readonly string[]): string {
  if (typeof value === 'string') return kinds.includes('text') ? value : '';
  if (!Array.isArray(value)) return '';
  let out = '';
  for (const part of value) {
    if (!isRecord(part)) continue;
    const kind = typeof part.type === 'string' ? part.type : 'text';
    if (!kinds.includes(kind)) continue;
    if (typeof part.text === 'string') out += part.text;
    else if (kind !== 'text') out += partsText(part[kind], ['text']);
  }
  return out;
}

/** Seconds to wait, from Retry-After (seconds or an HTTP date) or RateLimit-Reset (seconds, or a Unix time). */
export function retryAfterSeconds(headers: Headers, nowMs: number): number | undefined {
  const retry = headers.get('retry-after');
  if (retry !== null && retry.trim() !== '') {
    const value = retry.trim();
    if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
    // Date.parse takes almost anything for a date ("-5" is a year), so only a value with a month name and a year counts.
    const date = /[a-z]{3}/i.test(value) && /\d{4}/.test(value) ? Date.parse(value) : Number.NaN;
    if (!Number.isNaN(date)) return Math.max(0, (date - nowMs) / 1000);
  }
  const reset = headers.get('ratelimit-reset');
  if (reset !== null && /^\d+(\.\d+)?$/.test(reset.trim())) {
    const n = Number(reset.trim());
    // A value this large is a point in time, not a wait.
    return n > 1_000_000_000 ? Math.max(0, n - nowMs / 1000) : n;
  }
  return undefined;
}

/**
 * The wait a provider states in its error text ("Please try again in 7.66s", "retry in 1m30s"). Browsers can
 * read Retry-After only when the host exposes it to web pages, and most do not, so the text is often all there is.
 */
export function retryHintSeconds(body: string): number | undefined {
  const m = /(?:try again|retry)\s+(?:in|after)\s+(?:(\d+)\s*h(?:ours?)?\s*)?(?:(\d+)\s*m(?!s)(?:in(?:utes?)?)?\s*)?(?:(\d+(?:\.\d+)?)\s*(ms|s(?:ec(?:onds?)?)?)\b)?/i.exec(body);
  if (m === null || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return undefined;
  const last = m[3] === undefined ? 0 : Number(m[3]) / (m[4] === 'ms' ? 1000 : 1);
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + last;
}

/**
 * True when a refusal means "this model cannot be given tools". The engine's test covers the common wording;
 * the rest are sentences real hosts use that it does not: OpenRouter-style gateways (404, "No endpoints found
 * that support tool use"), Google for Gemma ("Function calling is not enabled for ...") and vLLM servers started
 * without a tool parser.
 */
function toolsRefused(status: number, body: string): boolean {
  if (status !== 400 && status !== 404 && status !== 422 && status !== 501) return false;
  if (mentionsNoTools(body) && status !== 404) return true;
  const lower = body.toLowerCase();
  if (lower.includes('no endpoints found that support tool')) return true;
  if (status === 404) return false;
  if ((lower.includes('tool') || lower.includes('function')) && lower.includes('not enabled')) return true;
  return lower.includes('enable-auto-tool-choice') || lower.includes('tool-call-parser');
}

/* ────────────────────────────── the client ────────────────────────────── */

export function createChatClient(deps: ChatClientDeps): ChatClient {
  const fetchFn = deps.fetch ?? defaultFetch;
  const now = deps.now ?? Date.now;
  const firstByteMs = deps.firstByteMs ?? FIRST_BYTE_MS;
  const idleMs = deps.idleMs ?? IDLE_MS;

  async function* stream(req: ChatRequest): AsyncGenerator<StreamEvent, void, undefined> {
    const route: RouteRef = { provider: req.route.provider, model: req.route.model };
    if (req.signal?.aborted) throw new ProviderError('aborted', route);
    const target = deps.resolve(route);
    const key = target.key;
    const tools = req.tools ?? [];
    let textMode = req.toolMode === 'text' || deps.caps.toolMode(route) === 'text';
    const healed = { tools: false, streamOptions: false, maxTokens: false };

    // One controller ends the request for all three reasons: the user stopped, the host went silent, or the
    // caller walked away from the stream.
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, ms);
    };
    const onUserAbort = (): void => controller.abort();
    req.signal?.addEventListener('abort', onUserAbort);

    const safe = (value: string): string => withoutKey(value, key).slice(0, DETAIL_CHARS);
    const failure = (err: unknown): ProviderError => {
      if (err instanceof ProviderError) return err;
      if (req.signal?.aborted) return new ProviderError('aborted', route);
      if (timedOut) return new ProviderError('overloaded', route, { detail: 'No answer in time.' });
      return new ProviderError(classifyError({ network: true }).cls, route);
    };
    const httpError = (status: number, body: string, retryAfterSec: number | undefined): ProviderError => {
      const { cls, retryAfterMs } = classifyError({ status, body, retryAfterSec });
      return new ProviderError(cls, route, { status, retryAfterMs, detail: safe(body) });
    };
    /** An error object where a reply should be. Hosts send these with HTTP 200, alone or in the middle of a stream. */
    const embeddedError = (json: Record<string, unknown>, raw: string): ProviderError => {
      const code = isRecord(json.error) ? json.error.code : undefined;
      const n = typeof code === 'number' ? code : typeof code === 'string' && /^\d{3}$/.test(code) ? Number(code) : 0;
      const body = raw.slice(0, ERROR_BODY_CHARS);
      return httpError(n >= 400 && n <= 599 ? n : 500, body, retryHintSeconds(body));
    };

    try {
      for (;;) {
        const native = !textMode && tools.length > 0;
        const instructions = textMode && tools.length > 0 ? textProtoInstructions([...tools]) : '';
        const body: Record<string, unknown> = { model: route.model, messages: toWireMessages(req.messages, native, instructions), stream: true };
        if (!deps.caps.flag(route, FLAG_NO_STREAM_OPTIONS)) body.stream_options = { include_usage: true };
        const maxField = deps.caps.flag(route, FLAG_MAX_COMPLETION_TOKENS) ? 'max_completion_tokens' : 'max_tokens';
        body[maxField] = Math.max(MIN_MAX_TOKENS, Math.round(req.maxOutputTokens ?? DEFAULT_MAX_TOKENS));
        if (req.temperature !== undefined) body.temperature = req.temperature;
        if (native) {
          body.tools = wireTools(tools);
          body.tool_choice = 'auto';
        }
        const payload = JSON.stringify(body);
        // Only these two headers: anything else makes browsers ask the host for permission first, and many refuse.
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (key) headers.Authorization = `Bearer ${key}`;
        const url = `${target.baseUrl}/chat/completions`;

        arm(firstByteMs);
        let res: Response;
        try {
          res =
            target.viaProxy === true && deps.proxy
              ? await deps.proxy({ url, method: 'POST', headers, body: payload, signal: controller.signal })
              : await fetchFn(url, { method: 'POST', headers, body: payload, signal: controller.signal });
        } catch (err) {
          throw failure(err);
        }

        if (!res.ok) {
          const errorBody = await readText(res, ERROR_BODY_CHARS);
          if (controller.signal.aborted) throw failure(null);
          const error = httpError(res.status, errorBody, retryAfterSeconds(res.headers, now()) ?? retryHintSeconds(errorBody));
          const lower = errorBody.toLowerCase();
          if (native && !healed.tools && toolsRefused(res.status, errorBody)) {
            healed.tools = true;
            deps.caps.setToolMode(route, 'text');
            textMode = true;
            continue;
          }
          if (error.cls === 'bad_request' && !healed.streamOptions && body.stream_options !== undefined && lower.includes('stream_options')) {
            healed.streamOptions = true;
            deps.caps.setFlag(route, FLAG_NO_STREAM_OPTIONS);
            continue;
          }
          if (error.cls === 'bad_request' && !healed.maxTokens && maxField === 'max_tokens' && lower.includes('max_tokens') && lower.includes('max_completion_tokens')) {
            healed.maxTokens = true;
            deps.caps.setFlag(route, FLAG_MAX_COMPLETION_TOKENS);
            continue;
          }
          throw error;
        }

        /* ── the reply ── */
        const sse = new SseParser();
        const think = new ThinkSplitter();
        const proto = textMode && tools.length > 0 ? new TextProtoParser() : null;
        const assembler = new ToolCallAssembler();
        const reply: { shown: string; reasoned: string; fedTail: string; model: string | undefined; usage: Usage | null; finish: string | null; chunks: number } = {
          shown: '',
          reasoned: '',
          fedTail: '',
          model: undefined,
          usage: null,
          finish: null,
          chunks: 0,
        };
        let sawDone = false;

        /** Events for one piece of the answer text: thinking moved aside, call blocks kept back. */
        const onContent = (delta: string, out: StreamEvent[]): void => {
          const split = think.feed(delta);
          if (split.reasoning !== '') {
            reply.reasoned += split.reasoning;
            out.push({ type: 'reasoning', delta: split.reasoning });
          }
          if (proto) reply.fedTail = (reply.fedTail + split.text).slice(-24);
          const visible = proto ? proto.feed(split.text) : split.text;
          if (visible !== '') {
            reply.shown += visible;
            out.push({ type: 'text', delta: visible });
          }
        };

        /** One JSON object of the reply: a stream chunk, or a whole completion. */
        const onChunk = (json: unknown, raw: string, out: StreamEvent[]): void => {
          const obj = Array.isArray(json) ? json[0] : json;
          if (!isRecord(obj)) return;
          if (isRecord(obj.error) || (typeof obj.error === 'string' && obj.error !== '')) throw embeddedError(obj, raw);
          reply.chunks++;
          if (typeof obj.model === 'string' && obj.model !== '') reply.model = obj.model;
          reply.usage = usageOf(obj.usage) ?? reply.usage;
          const choice = Array.isArray(obj.choices) ? obj.choices[0] : undefined;
          if (!isRecord(choice)) return;
          const delta = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : null;
          if (delta !== null) {
            // Hosts name it reasoning or reasoning_content; a host that sends both sends the same text twice.
            const thinking = text(delta.reasoning) || text(delta.reasoning_content) || partsText(delta.content, ['thinking', 'reasoning']);
            if (thinking !== '') {
              reply.reasoned += thinking;
              out.push({ type: 'reasoning', delta: thinking });
            }
            const content = partsText(delta.content, ['text']);
            if (content !== '') onContent(content, out);
            assembler.add(delta.tool_calls);
          }
          if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
            if (choice.finish_reason === 'error') throw httpError(500, raw.slice(0, ERROR_BODY_CHARS), undefined);
            reply.finish = choice.finish_reason;
          }
        };

        const reader = res.body?.getReader();
        const decoder = new TextDecoder();
        /** 'json' when the body is one JSON document instead of an event stream */
        let shape: 'sse' | 'json' | null = null;
        let held = '';
        let waitingForFirstByte = true;
        try {
          while (reader && !sawDone) {
            // The first-byte clock has been running since the request left. After that the clock runs only
            // while we wait for the host, never while the caller is busy with an event.
            if (!waitingForFirstByte) arm(idleMs);
            let step: ReadableStreamReadResult<Uint8Array>;
            try {
              step = await reader.read();
            } catch (err) {
              // A host that sent its last chunk and then left the connection open has answered in full.
              if (timedOut && reply.finish !== null && !req.signal?.aborted) break;
              throw failure(err);
            }
            clearTimeout(timer);
            waitingForFirstByte = false;
            if (step.done) break;
            let piece = decoder.decode(step.value, { stream: true });
            if (shape === null) {
              // The body decides, not the content type: some hosts label one wrongly.
              held += piece;
              const start = held.trimStart();
              if (start === '') continue;
              shape = start.startsWith('{') || start.startsWith('[') ? 'json' : 'sse';
              piece = held;
              held = '';
            }
            if (shape === 'json') {
              held += piece;
              if (held.length > MAX_JSON_REPLY_CHARS) throw new ProviderError('server', route, { status: res.status, detail: 'The reply was too large.' });
              continue;
            }
            const out: StreamEvent[] = [];
            for (const event of sse.feed(piece)) {
              if (event.data === '[DONE]') {
                sawDone = true;
                break;
              }
              let json: unknown;
              try {
                json = JSON.parse(event.data);
              } catch {
                continue;
              }
              onChunk(json, event.data, out);
            }
            yield* out;
          }
        } finally {
          reader?.cancel().catch(() => undefined);
        }
        clearTimeout(timer);

        const tail: StreamEvent[] = [];
        if (shape === 'json') {
          let json: unknown;
          try {
            json = JSON.parse(held);
          } catch {
            throw new ProviderError('server', route, { status: res.status, detail: safe(held) });
          }
          onChunk(json, held, tail);
          sawDone = true;
        } else if (shape === 'sse' && !sawDone) {
          for (const event of sse.flush()) {
            if (event.data === '[DONE]') {
              sawDone = true;
              continue;
            }
            try {
              onChunk(JSON.parse(event.data) as unknown, event.data, tail);
            } catch (err) {
              if (err instanceof ProviderError) throw err;
            }
          }
        }
        if (reply.chunks === 0) throw new ProviderError('server', route, { status: res.status, detail: 'The reply was empty.' });

        const rest = think.finish();
        if (rest.reasoning !== '') {
          reply.reasoned += rest.reasoning;
          tail.push({ type: 'reasoning', delta: rest.reasoning });
        }
        let lastText = rest.text;
        const calls = assembler.finish();
        const nativeCalls = calls.length;
        if (proto) {
          reply.fedTail = (reply.fedTail + rest.text).slice(-24);
          lastText = proto.feed(rest.text);
          const end = proto.finish();
          // finish() gives the whole visible text; only what was not passed on yet is new.
          lastText += end.text.slice(reply.shown.length + lastText.length);
          calls.push(...end.calls);
        }
        if (lastText !== '') {
          reply.shown += lastText;
          tail.push({ type: 'text', delta: lastText });
        }

        // A reply cut short by the length limit (or a stream that just stopped) may end in half a call. Running
        // the repaired half of its arguments would write half a file, so such a call is reported, not run.
        const cutShort = reply.finish === null ? !sawDone : finishOf(reply.finish, false) === 'length';
        const lastIsText = calls.length > nativeCalls;
        const lastIsWhole = (raw: string): boolean => (lastIsText ? /<\/(?:tool_call|function)>\s*$/.test(reply.fedTail) : isCompleteJson(raw));
        let argumentChars = 0;
        calls.forEach((raw, index) => {
          argumentChars += raw.arguments.length;
          const parsed = parseArgs(raw.arguments);
          const halfWritten = cutShort && index === calls.length - 1 && !lastIsWhole(raw.arguments);
          if (parsed.ok && !halfWritten) {
            const call: ToolCall = { id: raw.id, name: raw.name, args: parsed.value };
            tail.push({ type: 'tool_call', call });
          } else {
            const error = parsed.ok ? 'The reply was cut off before this call was complete. Send the call again, in smaller parts if it was long.' : parsed.error;
            tail.push({ type: 'tool_call_error', id: raw.id, name: raw.name, raw: raw.arguments, error });
          }
        });

        // The router counts tokens against per-minute and per-day limits, so a host that reports no usage gets an estimate.
        const counted: Usage = reply.usage ?? {
          input: estimateTokens(payload),
          output: estimateTokens(reply.shown) + estimateTokens(reply.reasoned) + Math.ceil(argumentChars / 4),
        };
        tail.push({ type: 'usage', usage: counted });
        const finish = finishOf(reply.finish, calls.length > 0);
        tail.push(reply.model === undefined ? { type: 'done', finish } : { type: 'done', finish, model: reply.model });
        yield* tail;
        return;
      }
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onUserAbort);
      controller.abort();
    }
  }

  return { stream };
}

function isCompleteJson(value: string): boolean {
  if (value.trim() === '') return true;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}
