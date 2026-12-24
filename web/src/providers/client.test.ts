import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { ChatMessage, ChatRequest, ErrorClass, RouteRef, StreamEvent, ToolSpec } from '../contracts';
import { ProviderError, routeKey } from '../contracts';
import { splitThink } from '../engine';
import { startMock, type MockReply, type MockServer } from '../../tests/mock-llm.mjs';
import {
  createChatClient,
  FIRST_BYTE_MS,
  FLAG_MAX_COMPLETION_TOKENS,
  FLAG_NO_STREAM_OPTIONS,
  IDLE_MS,
  retryAfterSeconds,
  retryHintSeconds,
  ThinkSplitter,
  toWireMessages,
  type ChatClientDeps,
  type ClientCaps,
  type ProxyRequest,
} from './client';
import type { FetchFn } from './http';

const SECRET = 'sk-test-SECRET-0123456789abcdef';
const ROUTE: RouteRef = { provider: 'p', model: 'mock/script' };
const fixture = (name: string): string => readFileSync(fileURLToPath(new URL(`../../tests/fixtures/${name}`, import.meta.url)), 'utf8');

const READ_FILE: ToolSpec = {
  name: 'read_file',
  description: 'Read a file of the project.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

/** What the hub does for the client, in memory, with a record of what was learned. */
function memoryCaps(): ClientCaps & { modes: Map<string, 'native' | 'text'>; flags: Set<string> } {
  const modes = new Map<string, 'native' | 'text'>();
  const flags = new Set<string>();
  return {
    modes,
    flags,
    toolMode: (route) => modes.get(routeKey(route)) ?? 'native',
    setToolMode: (route, mode) => void modes.set(routeKey(route), mode),
    flag: (route, name) => flags.has(`${routeKey(route)}|${name}`),
    setFlag: (route, name) => void flags.add(`${routeKey(route)}|${name}`),
  };
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/** Runs a stream that must fail and returns the ProviderError. */
async function failure(stream: AsyncIterable<StreamEvent>): Promise<ProviderError> {
  try {
    await collect(stream);
  } catch (err) {
    expect(err).toBeInstanceOf(ProviderError);
    return err as ProviderError;
  }
  throw new Error('expected the stream to fail');
}

const textOf = (events: StreamEvent[]): string => events.map((e) => (e.type === 'text' ? e.delta : '')).join('');
const reasoningOf = (events: StreamEvent[]): string => events.map((e) => (e.type === 'reasoning' ? e.delta : '')).join('');
const kinds = (events: StreamEvent[]): string[] => events.map((e) => e.type);
const last = (events: StreamEvent[]): StreamEvent | undefined => events[events.length - 1];
const ask = (extra: Partial<ChatRequest> = {}): ChatRequest => ({ route: ROUTE, messages: [{ role: 'user', content: 'hi' }], toolMode: 'native', ...extra });
const everyTextOf = (err: ProviderError): string => `${err.message}\n${String(err)}\n${err.stack ?? ''}\n${err.detail ?? ''}\n${JSON.stringify(err)}`;

/** A fetch that answers with a body delivered in the given pieces. It honours the abort signal, as fetch does. */
function pieceFetch(pieces: (string | Uint8Array)[], opts: { status?: number; headers?: Record<string, string>; stayOpen?: boolean } = {}): { fetchFn: FetchFn; calls: { url: string; init: RequestInit | undefined }[] } {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, init });
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of pieces) controller.enqueue(typeof piece === 'string' ? encoder.encode(piece) : piece);
        if (!opts.stayOpen) controller.close();
        init?.signal?.addEventListener('abort', () => {
          try {
            controller.error(new DOMException('The operation was aborted.', 'AbortError'));
          } catch {
            // already closed
          }
        });
      },
    });
    return new Response(body, { status: opts.status ?? 200, headers: { 'content-type': 'text/event-stream', ...opts.headers } });
  };
  return { fetchFn, calls };
}

function inPieces(value: string, size: number): Uint8Array[] {
  const bytes = new TextEncoder().encode(value);
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size));
  return out;
}

const sse = (...chunks: unknown[]): string => `${chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
const delta = (d: Record<string, unknown>, finish: string | null = null): unknown => ({ model: 'm', choices: [{ index: 0, delta: d, finish_reason: finish }] });

const clientFor = (fetchFn: FetchFn, extra: Partial<ChatClientDeps> = {}): ReturnType<typeof createChatClient> =>
  createChatClient({ resolve: () => ({ baseUrl: 'https://api.host.test/v1' }), fetch: fetchFn, caps: memoryCaps(), ...extra });

/* ────────────────────────────── captured streams ────────────────────────────── */

describe('captured streams', () => {
  const expected: Record<string, StreamEvent[]> = {
    'kilo-toolcall.sse': [
      { type: 'reasoning', delta: 'The user is' },
      { type: 'reasoning', delta: ' asking for the project name.' },
      { type: 'reasoning', delta: ' I should read package.json.' },
      { type: 'tool_call', call: { id: 'call-6f9164a1-bfd7-4a7b-8ff8-abcb36c7799a', name: 'read_file', args: { path: 'package.json' } } },
      { type: 'usage', usage: { input: 107, output: 40 } },
      { type: 'done', finish: 'tool_calls', model: 'reflection/beam-contributor' },
    ],
    'kilo-text.sse': [
      { type: 'reasoning', delta: 'Simple greeting.' },
      { type: 'text', delta: 'hello' },
      { type: 'text', delta: ' world' },
      { type: 'usage', usage: { input: 22, output: 9 } },
      { type: 'done', finish: 'stop', model: 'reflection/beam-contributor' },
    ],
    'kilo-length.sse': [
      { type: 'reasoning', delta: 'Here' },
      { type: 'reasoning', delta: "'s a thinking" },
      { type: 'reasoning', delta: ' process that never ends' },
      { type: 'usage', usage: { input: 22, output: 60 } },
      { type: 'done', finish: 'length', model: 'reflection/beam-contributor' },
    ],
    'ovh-toolcall.sse': [
      ...['We', ' need', ' to', ' read', ' package', '.json', '.'].map((d): StreamEvent => ({ type: 'reasoning', delta: d })),
      { type: 'tool_call', call: { id: 'chatcmpl-tool-b0a7025c4b477db0', name: 'read_file', args: { path: 'package.json' } } },
      { type: 'usage', usage: { input: 133, output: 56 } },
      { type: 'done', finish: 'tool_calls', model: 'gpt-oss-20b' },
    ],
  };

  test.each(Object.keys(expected))('%s gives the events the agent needs', async (name) => {
    const { fetchFn } = pieceFetch([fixture(name)]);
    expect(await collect(clientFor(fetchFn).stream(ask({ tools: [READ_FILE] })))).toEqual(expected[name]);
  });

  test.each(Object.keys(expected))('%s reads the same however the bytes arrive', async (name) => {
    for (const size of [1, 7, 64, 1000]) {
      const { fetchFn } = pieceFetch(inPieces(fixture(name), size));
      expect(await collect(clientFor(fetchFn).stream(ask({ tools: [READ_FILE] }))), `pieces of ${size}`).toEqual(expected[name]);
    }
  });

  test('a character split between two pieces is put back together', async () => {
    const body = sse(delta({ content: 'héllo wörld ✓ 你好' }, 'stop'));
    for (const size of [1, 2, 3, 5]) {
      const { fetchFn } = pieceFetch(inPieces(body, size));
      expect(textOf(await collect(clientFor(fetchFn).stream(ask())))).toBe('héllo wörld ✓ 你好');
    }
  });

  test('CRLF line ends and comment lines are fine', async () => {
    const body = `: keep-alive\r\n\r\ndata: ${JSON.stringify(delta({ content: 'ok' }, 'stop'))}\r\n\r\ndata: [DONE]\r\n\r\n`;
    const { fetchFn } = pieceFetch(inPieces(body, 9));
    expect(textOf(await collect(clientFor(fetchFn).stream(ask())))).toBe('ok');
  });
});

/* ────────────────────────────── against the mock server ────────────────────────────── */

describe('a real HTTP round trip', () => {
  let mock: MockServer;
  let caps: ReturnType<typeof memoryCaps>;
  let key: string | undefined;
  const client = (extra: Partial<ChatClientDeps> = {}): ReturnType<typeof createChatClient> =>
    createChatClient({ resolve: () => (key === undefined ? { baseUrl: mock.url } : { baseUrl: mock.url, key }), caps, ...extra });
  const script = (...steps: MockReply[]): void => mock.script(steps);
  const sent = (i: number): Record<string, unknown> => mock.requests[i]?.body as Record<string, unknown>;
  const sentMessages = (i: number): { role: string; content: string | null; tool_calls?: unknown; tool_call_id?: string }[] =>
    sent(i).messages as { role: string; content: string | null; tool_calls?: unknown; tool_call_id?: string }[];

  beforeAll(async () => {
    mock = await startMock();
  });
  afterAll(async () => {
    await mock.close();
  });
  beforeEach(() => {
    mock.reset();
    caps = memoryCaps();
    key = undefined;
  });

  test('streams text, usage and the model the host reported', async () => {
    const events = await collect(client().stream(ask({ route: { provider: 'p', model: 'mock/echo' }, messages: [{ role: 'user', content: 'say it back' }] })));
    expect(textOf(events)).toBe('say it back');
    expect(kinds(events).slice(-2)).toEqual(['usage', 'done']);
    expect(last(events)).toEqual({ type: 'done', finish: 'stop', model: 'mock/echo' });
    expect(events.filter((e) => e.type === 'usage')).toHaveLength(1);
  });

  test('sends Content-Type, and Authorization only when there is a key', async () => {
    script({ text: 'a' }, { text: 'b' });
    await collect(client().stream(ask()));
    key = SECRET;
    await collect(client().stream(ask()));
    expect(mock.requests[0]?.path).toBe('/v1/chat/completions');
    expect(mock.requests[0]?.headers['content-type']).toBe('application/json');
    expect(mock.requests[0]?.headers.authorization).toBeUndefined();
    expect(mock.requests[1]?.headers.authorization).toBe(`Bearer ${SECRET}`);
  });

  test('sets no header besides those two', async () => {
    const { fetchFn, calls } = pieceFetch([sse(delta({ content: 'x' }, 'stop'))]);
    await collect(createChatClient({ resolve: () => ({ baseUrl: 'https://api.host.test/v1/x', key: SECRET }), fetch: fetchFn, caps }).stream(ask()));
    await collect(clientFor(fetchFn).stream(ask()));
    expect(calls[0]?.url).toBe('https://api.host.test/v1/x/chat/completions');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.init?.headers).toEqual({ 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` });
    expect(calls[1]?.init?.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  test('the request body: model, stream, usage, a floor under max_tokens', async () => {
    script({ text: 'a' }, { text: 'b' }, { text: 'c' });
    await collect(client().stream(ask()));
    await collect(client().stream(ask({ maxOutputTokens: 100, temperature: 0 })));
    await collect(client().stream(ask({ maxOutputTokens: 16000, temperature: 0.7 })));
    expect(sent(0)).toEqual({ model: 'mock/script', messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: { include_usage: true }, max_tokens: 8192 });
    expect(sent(1)).toMatchObject({ max_tokens: 4096, temperature: 0 });
    expect(sent(2)).toMatchObject({ max_tokens: 16000, temperature: 0.7 });
  });

  test('native tools: the tool list goes along, and a streamed call comes back whole', async () => {
    for (const model of ['mock/kilo-style', 'mock/vllm-style']) {
      mock.reset();
      const events = await collect(client().stream(ask({ route: { provider: 'p', model }, tools: [READ_FILE] })));
      expect(sent(0).tools).toEqual([{ type: 'function', function: { name: 'read_file', description: READ_FILE.description, parameters: READ_FILE.parameters } }]);
      expect(sent(0).tool_choice).toBe('auto');
      expect(reasoningOf(events).length).toBeGreaterThan(0);
      expect(events.filter((e) => e.type === 'tool_call')).toEqual([{ type: 'tool_call', call: { id: 'call_mock_0', name: 'read_file', args: { path: 'package.json' } } }]);
      expect(last(events)).toEqual({ type: 'done', finish: 'tool_calls', model });
    }
  });

  test('native history: calls and results in the provider format', async () => {
    script({ text: 'ok' });
    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'What is the project called?' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'package.json' } }] },
      { role: 'tool', callId: 'c1', name: 'read_file', content: '{"name":"demo"}' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: 'It is demo.' },
      { role: 'user', content: 'Thanks.' },
    ];
    await collect(client().stream(ask({ messages, tools: [READ_FILE] })));
    expect(sentMessages(0)).toEqual([
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'What is the project called?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"package.json"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{"name":"demo"}' },
      { role: 'assistant', content: 'It is demo.' },
      { role: 'user', content: 'Thanks.' },
    ]);
  });

  test('a model that refuses tools is asked again in the text protocol, and that is remembered', async () => {
    const route: RouteRef = { provider: 'p', model: 'mock/no-tools' };
    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'What is the project called?' },
    ];
    const first = await collect(client().stream({ route, messages, tools: [READ_FILE], toolMode: 'native' }));

    expect(mock.requests).toHaveLength(2);
    expect(sent(0).tools).toBeDefined();
    expect(sent(1).tools).toBeUndefined();
    expect(sent(1).tool_choice).toBeUndefined();
    expect(sentMessages(1)[0]?.content).toContain('You are a coding agent.\n\n# Tools');
    expect(sentMessages(1)[0]?.content).toContain('## read_file');
    expect(caps.modes.get(routeKey(route))).toBe('text');

    expect(textOf(first)).toBe('I will read the file.\n');
    expect(textOf(first)).not.toContain('tool_call');
    expect(first.filter((e) => e.type === 'tool_call')).toEqual([{ type: 'tool_call', call: { id: 'call_t0', name: 'read_file', args: { path: 'package.json' } } }]);
    expect(last(first)).toMatchObject({ type: 'done', finish: 'tool_calls' });

    // The next step of the same turn: the call and its result travel as text, and no tools are sent at all.
    const next: ChatMessage[] = [
      ...messages,
      { role: 'assistant', content: 'I will read the file.', toolCalls: [{ id: 'call_t0', name: 'read_file', args: { path: 'package.json' } }] },
      { role: 'tool', callId: 'call_t0', name: 'read_file', content: '{"name":"demo"}' },
    ];
    const second = await collect(client().stream({ route, messages: next, tools: [READ_FILE], toolMode: 'native' }));
    expect(mock.requests).toHaveLength(3);
    expect(sent(2).tools).toBeUndefined();
    expect(sentMessages(2).slice(1)).toEqual([
      { role: 'user', content: 'What is the project called?' },
      { role: 'assistant', content: 'I will read the file.\n<tool_call>\n{"name":"read_file","arguments":{"path":"package.json"}}\n</tool_call>' },
      { role: 'user', content: '<tool_response name="read_file">\n{"name":"demo"}\n</tool_response>' },
    ]);
    expect(textOf(second)).toBe('All done.');
    expect(last(second)).toMatchObject({ type: 'done', finish: 'stop' });
  });

  test('a request in text mode never tries native tools', async () => {
    script({ text: 'plain answer' });
    const events = await collect(client().stream(ask({ tools: [READ_FILE], toolMode: 'text' })));
    expect(mock.requests).toHaveLength(1);
    expect(sent(0).tools).toBeUndefined();
    expect(sentMessages(0)[0]).toMatchObject({ role: 'system' });
    expect(textOf(events)).toBe('plain answer');
  });

  test.each([
    ['OpenRouter-style gateways', 404, '{"error":{"message":"No endpoints found that support tool use. To learn more about provider routing, visit the docs.","code":404}}'],
    ['Google, for Gemma', 400, '[{"error":{"code":400,"message":"Function calling is not enabled for models/gemma-4-31b-it","status":"INVALID_ARGUMENT"}}]'],
    ['vLLM without a tool parser', 400, '{"object":"error","message":"\\"auto\\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set","code":400}'],
    ['a host that says it is not implemented', 501, '{"error":{"message":"Function calling is not supported by this deployment"}}'],
  ])('other ways of refusing tools also lead to the text protocol: %s', async (_label, status, body) => {
    script({ status, body }, { text: 'fine' });
    const events = await collect(client().stream(ask({ tools: [READ_FILE] })));
    expect(textOf(events)).toBe('fine');
    expect(sent(1).tools).toBeUndefined();
    expect(caps.modes.get(routeKey(ROUTE))).toBe('text');
  });

  test('a 404 that is not about tools is not healed', async () => {
    script({ status: 404, body: '{"error":{"code":"model_not_found","message":"The model `x` does not exist or this function is not available."}}' });
    const err = await failure(client().stream(ask({ tools: [READ_FILE] })));
    expect(err.cls).toBe('model_gone');
    expect(mock.requests).toHaveLength(1);
    expect(caps.modes.size).toBe(0);
  });

  test('a host that refuses stream_options is asked without it, now and later', async () => {
    script({ status: 400, body: '{"error":{"message":"Unrecognized request argument supplied: stream_options"}}' }, { text: 'one' }, { text: 'two' });
    expect(textOf(await collect(client().stream(ask())))).toBe('one');
    expect(sent(0).stream_options).toEqual({ include_usage: true });
    expect(sent(1).stream_options).toBeUndefined();
    expect(caps.flag(ROUTE, FLAG_NO_STREAM_OPTIONS)).toBe(true);
    expect(textOf(await collect(client().stream(ask())))).toBe('two');
    expect(sent(2).stream_options).toBeUndefined();
    expect(mock.requests).toHaveLength(3);
  });

  test('a 422 about stream_options is healed the same way', async () => {
    script({ status: 422, body: '{"detail":[{"type":"extra_forbidden","loc":["body","stream_options"],"msg":"Extra inputs are not permitted"}]}' }, { text: 'one' });
    expect(textOf(await collect(client().stream(ask())))).toBe('one');
    expect(sent(1).stream_options).toBeUndefined();
  });

  test('a host that wants max_completion_tokens gets it, now and later', async () => {
    script({ status: 400, body: `{"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."}}` }, { text: 'one' }, { text: 'two' });
    expect(textOf(await collect(client().stream(ask({ maxOutputTokens: 5000 }))))).toBe('one');
    expect(sent(0)).toMatchObject({ max_tokens: 5000 });
    expect(sent(1).max_tokens).toBeUndefined();
    expect(sent(1).max_completion_tokens).toBe(5000);
    expect(caps.flag(ROUTE, FLAG_MAX_COMPLETION_TOKENS)).toBe(true);
    await collect(client().stream(ask()));
    expect(sent(2).max_tokens).toBeUndefined();
    expect(sent(2).max_completion_tokens).toBe(8192);
  });

  test('each fix is tried once, and fixes can follow one another', async () => {
    script({ status: 400, body: '{"error":{"message":"stream_options is not allowed"}}' }, { status: 400, body: '{"error":{"message":"stream_options is not allowed"}}' });
    const err = await failure(client().stream(ask()));
    expect(err.cls).toBe('bad_request');
    expect(mock.requests).toHaveLength(2);

    mock.reset();
    caps = memoryCaps();
    script(
      { status: 400, body: '{"error":{"message":"unknown field stream_options"}}' },
      { status: 400, body: `{"error":{"message":"use max_completion_tokens instead of max_tokens"}}` },
      { status: 400, body: '{"error":{"message":"`tool calling` is not supported with this model"}}' },
      { text: 'at last' },
    );
    expect(textOf(await collect(client().stream(ask({ tools: [READ_FILE] }))))).toBe('at last');
    expect(mock.requests).toHaveLength(4);
    expect(sent(3)).toMatchObject({ max_completion_tokens: 8192 });
    expect(sent(3).stream_options).toBeUndefined();
    expect(sent(3).tools).toBeUndefined();
  });

  test('a reply that is one JSON document gives the same events', async () => {
    script({ style: 'json', reasoning: 'Think.', text: 'Whole answer.', usage: { input: 5, output: 3 } }, { style: 'json', toolCalls: [{ id: 'j1', name: 'read_file', arguments: { path: 'a.ts' } }] });
    expect(await collect(client().stream(ask()))).toEqual([
      { type: 'reasoning', delta: 'Think.' },
      { type: 'text', delta: 'Whole answer.' },
      { type: 'usage', usage: { input: 5, output: 3 } },
      { type: 'done', finish: 'stop', model: 'mock/script' },
    ]);
    const second = await collect(client().stream(ask({ tools: [READ_FILE] })));
    expect(second[0]).toEqual({ type: 'tool_call', call: { id: 'j1', name: 'read_file', args: { path: 'a.ts' } } });
    expect(last(second)).toMatchObject({ finish: 'tool_calls' });
  });

  test('finish reasons', async () => {
    script({ text: 'a', finish: 'length' }, { text: 'b', finish: 'content_filter' }, { text: 'c', finish: 'something_new' }, { toolCalls: [{ name: 'read_file', arguments: {} }], finish: 'stop' });
    const finishes: unknown[] = [];
    for (let i = 0; i < 4; i++) finishes.push(last(await collect(client().stream(ask({ tools: [READ_FILE] })))));
    expect(finishes.map((f) => (f as { finish: string }).finish)).toEqual(['length', 'filtered', 'unknown', 'tool_calls']);
  });

  test('arguments that cannot be read are reported, not guessed', async () => {
    script({ toolCalls: [{ id: 'bad1', name: 'read_file', arguments: 'not json at all' }, { id: 'bad2', name: 'read_file', arguments: '[1, 2]' }, { id: 'ok', name: 'read_file', arguments: '{"path": "a.ts",}' }] });
    const events = await collect(client().stream(ask({ tools: [READ_FILE] })));
    expect(events.slice(0, 3)).toEqual([
      { type: 'tool_call_error', id: 'bad1', name: 'read_file', raw: 'not json at all', error: 'The arguments are not valid JSON.' },
      { type: 'tool_call_error', id: 'bad2', name: 'read_file', raw: '[1, 2]', error: 'The arguments must be a JSON object, like {"path": "src/app.js"}.' },
      { type: 'tool_call', call: { id: 'ok', name: 'read_file', args: { path: 'a.ts' } } },
    ]);
    expect(last(events)).toMatchObject({ finish: 'tool_calls' });
  });

  test('a call cut off by the length limit is not run with half its arguments', async () => {
    script(
      { toolCalls: [{ id: 'w1', name: 'write_file', arguments: '{"path": "a.ts", "content": "const a = 1;\\ncon' }], finish: 'length' },
      { toolCalls: [{ id: 'w2', name: 'write_file', arguments: '{"path": "a.ts", "content": "whole"}' }], finish: 'length' },
    );
    const cut = await collect(client().stream(ask({ tools: [READ_FILE] })));
    expect(cut[0]).toMatchObject({ type: 'tool_call_error', id: 'w1', name: 'write_file' });
    expect((cut[0] as { error: string }).error).toContain('cut off');
    const whole = await collect(client().stream(ask({ tools: [READ_FILE] })));
    expect(whole[0]).toEqual({ type: 'tool_call', call: { id: 'w2', name: 'write_file', args: { path: 'a.ts', content: 'whole' } } });
  });

  test('in text mode a block cut off by the length limit is not run either', async () => {
    script({ text: 'Writing.\n<tool_call>\n{"name": "write_file", "arguments": {"path": "a.ts", "content": "half', finish: 'length' }, { text: 'Writing.\n<tool_call>\n{"name": "write_file", "arguments": {"path": "a.ts"}}', finish: 'stop' });
    const cut = await collect(client().stream(ask({ tools: [READ_FILE], toolMode: 'text' })));
    expect(cut.find((e) => e.type === 'tool_call')).toBeUndefined();
    expect(cut.find((e) => e.type === 'tool_call_error')).toMatchObject({ name: 'write_file' });
    expect(textOf(cut)).toBe('Writing.\n');
    // A block the model simply forgot to close is still a call.
    const open = await collect(client().stream(ask({ tools: [READ_FILE], toolMode: 'text' })));
    expect(open.find((e) => e.type === 'tool_call')).toMatchObject({ call: { name: 'write_file', args: { path: 'a.ts' } } });
  });

  test('a host that reports no usage gets an estimate', async () => {
    const body = sse(delta({ content: 'twelve chars' }, 'stop'));
    script({ sse: body });
    const events = await collect(client().stream(ask()));
    const usage = events.find((e) => e.type === 'usage');
    expect(usage).toEqual({ type: 'usage', usage: { input: expect.any(Number) as number, output: 3 } });
    expect((usage as { usage: { input: number } }).usage.input).toBeGreaterThan(10);
  });

  /* ───────── errors ───────── */

  interface Recorded {
    status?: number;
    http?: number;
    headers?: Record<string, string>;
    body?: string;
    network?: boolean;
    expect: ErrorClass;
  }
  const recorded = JSON.parse(fixture('errors.json')) as Record<string, Recorded>;

  test.each(Object.keys(recorded))('recorded error %s', async (name) => {
    const entry = recorded[name];
    if (!entry) throw new Error('missing fixture');
    if (entry.network === true) {
      const err = await failure(client().stream(ask({ route: { provider: 'p', model: 'mock/dead' } })));
      expect(err.cls).toBe(entry.expect);
      expect(err.status).toBeUndefined();
      return;
    }
    // "http" is what the wire said when it differs from the status that counts: an error inside a 200.
    if (entry.http === 200) script({ sse: entry.body ?? '' });
    else script({ status: entry.status ?? 500, headers: entry.headers ?? {}, body: entry.body ?? '' });
    const err = await failure(client().stream(ask()));
    expect(err.cls).toBe(entry.expect);
    expect(err.status).toBe(entry.status);
    expect(err.route).toEqual(ROUTE);
    expect(err.detail).toBe((entry.body ?? '').slice(0, 300));
    const retry = entry.headers?.['retry-after'];
    expect(err.retryAfterMs).toBe(retry === undefined ? (name === 'minute_limit' ? 12000 : undefined) : Number(retry) * 1000);
    expect(mock.requests).toHaveLength(1);
  });

  test('the same error object in the middle of a stream', async () => {
    const entry = recorded.kilo_error_inside_200;
    script({ sse: `data: ${JSON.stringify(delta({ content: 'partial' }))}\n\ndata: ${entry?.body ?? ''}\n\ndata: [DONE]\n\n` });
    const seen: StreamEvent[] = [];
    let thrown: unknown;
    try {
      for await (const event of client().stream(ask())) seen.push(event);
    } catch (err) {
      thrown = err;
    }
    expect(textOf(seen)).toBe('partial');
    expect(thrown).toBeInstanceOf(ProviderError);
    expect(thrown).toMatchObject({ cls: 'overloaded', status: 504 });
  });

  test.each([
    ['a number from 400 to 599', '{"error":{"message":"busy","code":503}}', 503, 'overloaded'],
    ['a number as text', '{"error":{"message":"slow down","code":"429"}}', 429, 'rate_short'],
    ['a word', '{"error":{"message":"Something broke","code":"internal_error"}}', 500, 'server'],
    ['a number outside the range', '{"error":{"message":"odd","code":200}}', 500, 'server'],
    ['no code', '{"error":{"message":"The server had an error"}}', 500, 'server'],
    ['a plain string', '{"error":"upstream went away"}', 500, 'server'],
  ] as const)('an error inside a 200 with %s as its code', async (_label, body, status, cls) => {
    script({ sse: body });
    expect(await failure(client().stream(ask()))).toMatchObject({ status, cls });
    script({ sse: `data: ${body}\n\n` });
    expect(await failure(client().stream(ask()))).toMatchObject({ status, cls });
  });

  test('"error": null is not an error', async () => {
    script({ sse: sse({ error: null, model: 'm', choices: [{ delta: { content: 'fine' }, finish_reason: 'stop' }] }) });
    expect(textOf(await collect(client().stream(ask())))).toBe('fine');
  });

  test('a chunk that says finish_reason "error" fails the reply', async () => {
    script({ sse: sse(delta({ content: 'so far' }), delta({}, 'error')) });
    expect((await failure(client().stream(ask()))).cls).toBe('server');
  });

  test.each([
    ['payment', 402, '{"error":{"message":"Insufficient credits"}}', 'payment'],
    ['a server error', 500, '{"error":{"message":"boom"}}', 'server'],
    ['a content filter', 400, '{"error":{"code":"content_filter","message":"blocked"}}', 'filtered'],
    ['a refused request', 400, '{"error":{"message":"messages must not be empty"}}', 'bad_request'],
    ['too large', 413, 'Payload Too Large', 'context'],
    ['forbidden', 403, '{"error":{"message":"Country not supported"}}', 'auth'],
  ] as const)('%s is "%s"', async (_label, status, body, cls) => {
    script({ status, body });
    expect(await failure(client().stream(ask()))).toMatchObject({ cls, status });
  });

  test('only the start of a long error body is kept', async () => {
    script({ status: 500, body: 'x'.repeat(50_000) });
    const err = await failure(client().stream(ask()));
    expect(err.detail).toBe('x'.repeat(300));
  });

  test('the key never appears in what is thrown', async () => {
    key = SECRET;
    script(
      { status: 401, body: `{"error":{"message":"Incorrect API key provided: ${SECRET}. Header was Bearer ${SECRET}"}}` },
      { sse: `{"error":{"message":"bad key ${SECRET}","code":401}}` },
      { sse: `data: {"error":{"message":"bad key ${SECRET}","code":401}}\n\n` },
      { status: 500, body: `${'y'.repeat(290)}${SECRET}` },
    );
    for (let i = 0; i < 4; i++) {
      const err = await failure(client().stream(ask()));
      expect(everyTextOf(err), `reply ${i}`).not.toContain(SECRET);
      expect(everyTextOf(err), `reply ${i}`).not.toContain(SECRET.slice(0, 12));
    }
    const err = await failure(client().stream(ask({ route: { provider: 'p', model: 'mock/dead' } })));
    expect(everyTextOf(err)).not.toContain(SECRET);
    expect(mock.requests[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
  });

  test('the key is replaced, not just cut out', async () => {
    key = SECRET;
    script({ status: 401, body: `{"error":"key ${SECRET} is wrong"}` });
    expect((await failure(client().stream(ask()))).detail).toBe('{"error":"key [key] is wrong"}');
  });

  test('a fetch failure that quotes the key does not leak it', async () => {
    const leaky: FetchFn = () => Promise.reject(new TypeError(`fetch failed: header Bearer ${SECRET}`));
    const err = await failure(createChatClient({ resolve: () => ({ baseUrl: 'https://api.host.test/v1', key: SECRET }), fetch: leaky, caps }).stream(ask()));
    expect(err.cls).toBe('network');
    expect(everyTextOf(err)).not.toContain(SECRET);
  });

  /* ───────── waiting and stopping ───────── */

  test('retry-after on the wire, in seconds', async () => {
    const short: RouteRef = { provider: 'p', model: 'mock/rate-short' };
    const err = await failure(client().stream(ask({ route: short })));
    expect(err).toMatchObject({ cls: 'rate_short', status: 429, retryAfterMs: 2000 });
    expect(textOf(await collect(client().stream(ask({ route: short }))))).toBe('Back after the short wait.');
    const long = await failure(client().stream(ask({ route: { provider: 'p', model: 'mock/rate-long' } })));
    expect(long).toMatchObject({ cls: 'rate_long', status: 429, retryAfterMs: 669_326_000 });
  });

  test('retry-after as a date, and ratelimit-reset', async () => {
    const now = Date.UTC(2026, 11, 24, 12, 0, 0);
    script(
      { status: 429, headers: { 'retry-after': new Date(now + 30_000).toUTCString() }, body: '{}' },
      { status: 429, headers: { 'retry-after': new Date(now - 5_000).toUTCString() }, body: '{}' },
      { status: 429, headers: { 'ratelimit-reset': '45' }, body: '{}' },
      { status: 429, headers: { 'retry-after': '1.5', 'ratelimit-reset': '45' }, body: '{}' },
      { status: 429, headers: { 'retry-after': 'soon' }, body: '{}' },
    );
    const waits: (number | undefined)[] = [];
    for (let i = 0; i < 5; i++) waits.push((await failure(client({ now: () => now }).stream(ask()))).retryAfterMs);
    expect(waits).toEqual([30_000, 0, 45_000, 1500, undefined]);
  });

  test('a wait of more than two minutes makes it a long limit', async () => {
    script({ status: 429, headers: { 'retry-after': '121' }, body: '{}' }, { status: 429, headers: { 'retry-after': '120' }, body: '{}' });
    expect((await failure(client().stream(ask()))).cls).toBe('rate_long');
    expect((await failure(client().stream(ask()))).cls).toBe('rate_short');
  });

  test('a wait stated only in the error text is used when no header says it', async () => {
    script({ status: 429, body: '{"error":{"message":"Rate limit reached. Please try again in 7.66s."}}' }, { status: 429, headers: { 'retry-after': '3' }, body: '{"error":{"message":"Please try again in 7.66s."}}' });
    expect((await failure(client().stream(ask()))).retryAfterMs).toBe(7660);
    expect((await failure(client().stream(ask()))).retryAfterMs).toBe(3000);
  });

  test('stopping before the request means no request', async () => {
    const controller = new AbortController();
    controller.abort();
    const err = await failure(client().stream(ask({ signal: controller.signal })));
    expect(err.cls).toBe('aborted');
    expect(mock.requests).toHaveLength(0);
  });

  test('stopping while waiting for the first byte', async () => {
    const controller = new AbortController();
    const pending = failure(client().stream(ask({ route: { provider: 'p', model: 'mock/slow' }, signal: controller.signal })));
    setTimeout(() => controller.abort(), 40);
    expect((await pending).cls).toBe('aborted');
  });

  test('stopping in the middle of a stream', async () => {
    const controller = new AbortController();
    const seen: StreamEvent[] = [];
    let thrown: unknown;
    try {
      for await (const event of clientFor(pieceFetch([sse(delta({ content: 'first' })).replace('data: [DONE]\n\n', '')], { stayOpen: true }).fetchFn).stream(ask({ signal: controller.signal }))) {
        seen.push(event);
        controller.abort();
      }
    } catch (err) {
      thrown = err;
    }
    expect(textOf(seen)).toBe('first');
    expect(thrown).toMatchObject({ cls: 'aborted' });
  });

  test('walking away from a stream closes the connection', async () => {
    const { fetchFn, calls } = pieceFetch([sse(delta({ content: 'first' })).replace('data: [DONE]\n\n', '')], { stayOpen: true });
    for await (const event of clientFor(fetchFn).stream(ask())) {
      expect(event.type).toBe('text');
      break;
    }
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
  });

  test('no first byte in time is "overloaded"', async () => {
    const started = Date.now();
    const err = await failure(client({ firstByteMs: 60 }).stream(ask({ route: { provider: 'p', model: 'mock/slow' } })));
    expect(err.cls).toBe('overloaded');
    expect(Date.now() - started).toBeLessThan(3000);
    expect(FIRST_BYTE_MS).toBe(90_000);
    expect(IDLE_MS).toBe(60_000);
  });

  test('headers but no body in time is "overloaded" too', async () => {
    const { fetchFn } = pieceFetch([], { stayOpen: true });
    expect((await failure(clientFor(fetchFn, { firstByteMs: 60 }).stream(ask()))).cls).toBe('overloaded');
  });

  test('a stream that goes silent is "overloaded"', async () => {
    script({ text: 'this reply stops after its first piece', hang: true });
    const err = await failure(client({ idleMs: 70 }).stream(ask()));
    expect(err.cls).toBe('overloaded');
  });

  test('a host that finished but keeps the connection open has still answered', async () => {
    const body = sse(delta({ content: 'complete' }), delta({}, 'stop')).replace('data: [DONE]\n\n', '');
    const { fetchFn } = pieceFetch([body], { stayOpen: true });
    const events = await collect(clientFor(fetchFn, { idleMs: 60 }).stream(ask()));
    expect(textOf(events)).toBe('complete');
    expect(last(events)).toMatchObject({ type: 'done', finish: 'stop' });
  });

  test('time the caller spends on an event does not count as silence', async () => {
    script({ text: 'one two three four' });
    const seen: StreamEvent[] = [];
    for await (const event of client({ idleMs: 50 }).stream(ask())) {
      seen.push(event);
      if (seen.length === 1) await new Promise((resolve) => setTimeout(resolve, 120));
    }
    expect(textOf(seen)).toBe('one two three four');
  });
});

/* ────────────────────────────── shapes hosts send ────────────────────────────── */

describe('reply shapes', () => {
  const run = async (body: string, req: Partial<ChatRequest> = {}): Promise<StreamEvent[]> => collect(clientFor(pieceFetch([body]).fetchFn).stream(ask(req)));

  test('reasoning under either name, never twice', async () => {
    const events = await run(sse(delta({ reasoning_content: 'A' }), delta({ reasoning: 'B', reasoning_content: 'B' }), delta({ content: 'answer' }, 'stop')));
    expect(reasoningOf(events)).toBe('AB');
    expect(textOf(events)).toBe('answer');
  });

  test('<think> blocks in the text become reasoning, however they are split', async () => {
    const pieces = ['<th', 'ink>plan the', ' work</th', 'ink>The ans', 'wer. <think>more</think> Done <', 'b>.'];
    const events = await run(sse(...pieces.map((p) => delta({ content: p })), delta({}, 'stop')));
    expect(reasoningOf(events)).toBe('plan the workmore');
    expect(textOf(events)).toBe('The answer.  Done <b>.');
    expect(events.filter((e) => e.type === 'text').every((e) => !(e as { delta: string }).delta.includes('think'))).toBe(true);
  });

  test('a <think> block left open at the end is reasoning', async () => {
    const events = await run(sse(delta({ content: 'Sure. <think>never closed' }, 'length')));
    expect(textOf(events)).toBe('Sure. ');
    expect(reasoningOf(events)).toBe('never closed');
  });

  test('ThinkSplitter agrees with the engine on every way of cutting a text', () => {
    const samples = ['plain text', '<think>a</think>b', 'x<think>y</think>z<think>w', '<think></think>', 'a < b <thin k> </think> c', '<<think>>inner</think></think>', 'tail <thi', '<think>open </thi'];
    for (const sample of samples) {
      for (let size = 1; size <= sample.length; size++) {
        const splitter = new ThinkSplitter();
        let out = '';
        let reasoning = '';
        for (let i = 0; i < sample.length; i += size) {
          const part = splitter.feed(sample.slice(i, i + size));
          out += part.text;
          reasoning += part.reasoning;
        }
        const end = splitter.finish();
        const whole = splitThink(sample);
        expect(out + end.text, `${sample} / ${size}`).toBe(whole.text);
        expect((reasoning + end.reasoning).trim(), `${sample} / ${size}`).toBe(whole.reasoning);
      }
    }
  });

  test('content sent as a list of parts', async () => {
    const events = await run(sse(delta({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'hm' }] }, { type: 'text', text: 'Hello' }] }), delta({ content: [{ type: 'text', text: ' there' }] }, 'stop')));
    expect(reasoningOf(events)).toBe('hm');
    expect(textOf(events)).toBe('Hello there');
  });

  test('lines that are not JSON are skipped', async () => {
    const events = await run(`data: not json\n\ndata: ${JSON.stringify(delta({ content: 'ok' }, 'stop'))}\n\ndata: {broken\n\ndata: [DONE]\n\n`);
    expect(textOf(events)).toBe('ok');
  });

  test('usage sent more than once counts once, with the last numbers', async () => {
    const events = await run(sse({ ...(delta({ content: 'a' }) as object), usage: { prompt_tokens: 5, completion_tokens: 1 } }, { ...(delta({ content: 'b' }, 'stop') as object), usage: { prompt_tokens: 5, completion_tokens: 2 } }));
    expect(events.filter((e) => e.type === 'usage')).toEqual([{ type: 'usage', usage: { input: 5, output: 2 } }]);
  });

  test('several tool calls in one reply keep their order', async () => {
    const calls = (index: number, id: string | undefined, name: string | undefined, args: string): unknown => delta({ tool_calls: [{ index, ...(id ? { id } : {}), function: { ...(name ? { name } : {}), arguments: args } }] });
    const events = await run(sse(calls(0, 'a', 'read_file', '{"path":'), calls(1, 'b', 'read_file', ''), calls(0, undefined, undefined, '"one.ts"}'), calls(1, undefined, undefined, '{"path":"two.ts"}'), delta({}, 'tool_calls')), { tools: [READ_FILE] });
    expect(events.filter((e) => e.type === 'tool_call')).toEqual([
      { type: 'tool_call', call: { id: 'a', name: 'read_file', args: { path: 'one.ts' } } },
      { type: 'tool_call', call: { id: 'b', name: 'read_file', args: { path: 'two.ts' } } },
    ]);
  });

  test('a stream without [DONE] that reached its finish is complete', async () => {
    const events = await run(`data: ${JSON.stringify(delta({ content: 'ok' }, 'stop'))}\n\n`);
    expect(last(events)).toMatchObject({ type: 'done', finish: 'stop' });
  });

  test('a stream that just stops is marked unknown, and its last call is not trusted', async () => {
    const body = `data: ${JSON.stringify(delta({ tool_calls: [{ index: 0, id: 'c', function: { name: 'write_file', arguments: '{"path":"a.ts","content":"ha' } }] }))}\n\n`;
    const events = await run(body, { tools: [READ_FILE] });
    expect(events[0]).toMatchObject({ type: 'tool_call_error', id: 'c' });
    expect(last(events)).toMatchObject({ type: 'done', finish: 'tool_calls' });
    const text = await run(`data: ${JSON.stringify(delta({ content: 'half an ans' }))}\n\n`);
    expect(last(text)).toEqual({ type: 'done', finish: 'unknown', model: 'm' });
  });

  test.each([
    ['nothing at all', ''],
    ['only the end marker', 'data: [DONE]\n\n'],
    ['only comments', ': ping\n\n: ping\n\n'],
  ])('a 200 with %s is a server error', async (_label, body) => {
    const err = await failure(clientFor(pieceFetch(body === '' ? [] : [body]).fetchFn).stream(ask()));
    expect(err).toMatchObject({ cls: 'server', status: 200 });
  });

  test('a JSON reply is read as JSON whatever its content type says', async () => {
    const completion = JSON.stringify({ model: 'm', choices: [{ message: { role: 'assistant', content: 'whole' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
    for (const type of ['application/json', 'text/event-stream', 'text/plain']) {
      const { fetchFn } = pieceFetch(inPieces(`  \n${completion}`, 11), { headers: { 'content-type': type } });
      expect(textOf(await collect(clientFor(fetchFn).stream(ask()))), type).toBe('whole');
    }
    const broken = pieceFetch(['{"choices": [oops'], { headers: { 'content-type': 'application/json' } });
    expect(await failure(clientFor(broken.fetchFn).stream(ask()))).toMatchObject({ cls: 'server' });
  });
});

/* ────────────────────────────── the request, in detail ────────────────────────────── */

describe('toWireMessages', () => {
  const call = { id: 'c1', name: 'read_file', args: { path: 'a.ts' } };

  test('the first message after the system message is always from the user', () => {
    expect(toWireMessages([{ role: 'system', content: 'S' }, { role: 'assistant', content: 'Earlier answer.' }, { role: 'user', content: 'Next.' }], true, '')).toEqual([
      { role: 'system', content: 'S' },
      { role: 'user', content: '(earlier messages were left out)' },
      { role: 'assistant', content: 'Earlier answer.' },
      { role: 'user', content: 'Next.' },
    ]);
  });

  test('a result whose call was trimmed away travels as text', () => {
    expect(toWireMessages([{ role: 'tool', callId: 'gone', name: 'read_file', content: 'old' }, { role: 'tool', callId: 'gone2', name: 'list_files', content: 'older', isError: true }, { role: 'user', content: 'Go on.' }], true, '')).toEqual([
      { role: 'user', content: '<tool_response name="read_file">\nold\n</tool_response>\n\n<tool_response name="list_files" error="true">\nolder\n</tool_response>\n\nGo on.' },
    ]);
  });

  test('an empty tool result is not sent empty', () => {
    const wire = toWireMessages([{ role: 'user', content: 'x' }, { role: 'assistant', content: '', toolCalls: [call] }, { role: 'tool', callId: 'c1', name: 'read_file', content: '' }], true, '');
    expect(wire[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '(no output)' });
  });

  test('without tools in the request, the history is written as text', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: 'Looking.', toolCalls: [call] },
      { role: 'tool', callId: 'c1', name: 'read_file', content: 'body' },
      { role: 'user', content: 'Summarize.' },
    ];
    expect(toWireMessages(history, false, '')).toEqual([
      { role: 'user', content: 'x' },
      { role: 'assistant', content: 'Looking.\n<tool_call>\n{"name":"read_file","arguments":{"path":"a.ts"}}\n</tool_call>' },
      { role: 'user', content: '<tool_response name="read_file">\nbody\n</tool_response>\n\nSummarize.' },
    ]);
  });

  test('the text protocol section joins the system message, or makes one', () => {
    expect(toWireMessages([{ role: 'system', content: 'A' }, { role: 'system', content: 'B' }, { role: 'user', content: 'x' }], false, 'TOOLS')[0]).toEqual({ role: 'system', content: 'A\n\nB\n\nTOOLS' });
    expect(toWireMessages([{ role: 'user', content: 'x' }], false, 'TOOLS')).toEqual([
      { role: 'system', content: 'TOOLS' },
      { role: 'user', content: 'x' },
    ]);
  });

  test('a system message later in the conversation is passed on as a user message', () => {
    expect(toWireMessages([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }, { role: 'system', content: 'Summary so far.' }], true, '')).toEqual([
      { role: 'user', content: 'x' },
      { role: 'assistant', content: 'y' },
      { role: 'user', content: 'Summary so far.' },
    ]);
  });

  test('does not change the messages it is given', () => {
    const history: ChatMessage[] = [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }];
    const before = JSON.stringify(history);
    toWireMessages(history, true, 'T');
    expect(JSON.stringify(history)).toBe(before);
  });
});

describe('waits', () => {
  const headers = (h: Record<string, string>): Headers => new Headers(h);

  test('retryAfterSeconds', () => {
    const now = Date.UTC(2026, 11, 24);
    expect(retryAfterSeconds(headers({ 'retry-after': '12' }), now)).toBe(12);
    expect(retryAfterSeconds(headers({ 'retry-after': ' 0.5 ' }), now)).toBe(0.5);
    expect(retryAfterSeconds(headers({ 'retry-after': new Date(now + 90_000).toUTCString() }), now)).toBe(90);
    expect(retryAfterSeconds(headers({ 'ratelimit-reset': '669326' }), now)).toBe(669326);
    expect(retryAfterSeconds(headers({ 'ratelimit-reset': String(now / 1000 + 60) }), now)).toBe(60);
    expect(retryAfterSeconds(headers({ 'retry-after': '-5' }), now)).toBeUndefined();
    expect(retryAfterSeconds(headers({}), now)).toBeUndefined();
  });

  test('retryHintSeconds', () => {
    expect(retryHintSeconds('Please try again in 7.66s.')).toBe(7.66);
    expect(retryHintSeconds('Please try again in 1m30.5s')).toBe(90.5);
    expect(retryHintSeconds('Rate limited. Retry in 450ms')).toBe(0.45);
    expect(retryHintSeconds('please retry after 30 seconds')).toBe(30);
    expect(retryHintSeconds('Try again in 2 minutes')).toBe(120);
    expect(retryHintSeconds('try again in 1h')).toBe(3600);
    expect(retryHintSeconds('Please retry shortly.')).toBeUndefined();
    expect(retryHintSeconds('Please try again later.')).toBeUndefined();
    expect(retryHintSeconds('')).toBeUndefined();
  });
});

describe('where the request goes', () => {
  test('through the bridge when the route says so', async () => {
    const proxied: ProxyRequest[] = [];
    const direct = pieceFetch([sse(delta({ content: 'direct' }, 'stop'))]);
    const client = createChatClient({
      resolve: (route) => (route.model === 'walled' ? { baseUrl: 'https://walled.test/v1', key: SECRET, viaProxy: true } : { baseUrl: 'https://open.test/v1' }),
      fetch: direct.fetchFn,
      proxy: async (init) => {
        proxied.push(init);
        return new Response(sse(delta({ content: 'through the bridge' }, 'stop')), { headers: { 'content-type': 'text/event-stream' } });
      },
      caps: memoryCaps(),
    });
    expect(textOf(await collect(client.stream(ask({ route: { provider: 'p', model: 'walled' } }))))).toBe('through the bridge');
    expect(direct.calls).toHaveLength(0);
    expect(proxied).toHaveLength(1);
    expect(proxied[0]).toMatchObject({ url: 'https://walled.test/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` } });
    expect(JSON.parse(proxied[0]?.body ?? '{}')).toMatchObject({ model: 'walled', stream: true });
    expect(proxied[0]?.signal).toBeInstanceOf(AbortSignal);

    expect(textOf(await collect(client.stream(ask({ route: { provider: 'p', model: 'open' } }))))).toBe('direct');
    expect(proxied).toHaveLength(1);
  });

  test('straight to the host when no bridge is given, whatever the route says', async () => {
    const direct = pieceFetch([sse(delta({ content: 'direct' }, 'stop'))]);
    const client = createChatClient({ resolve: () => ({ baseUrl: 'https://walled.test/v1', viaProxy: true }), fetch: direct.fetchFn, caps: memoryCaps() });
    expect(textOf(await collect(client.stream(ask())))).toBe('direct');
  });

  test('a bridge that fails is a network error', async () => {
    const client = createChatClient({ resolve: () => ({ baseUrl: 'https://walled.test/v1', viaProxy: true }), proxy: () => Promise.reject(new TypeError('bridge is gone')), caps: memoryCaps() });
    expect((await failure(client.stream(ask()))).cls).toBe('network');
  });

  test('a route that cannot be resolved fails before any request', async () => {
    const { fetchFn, calls } = pieceFetch([]);
    const client = createChatClient({
      resolve: (route) => {
        throw new ProviderError('auth', route, { detail: 'No key is saved for this provider.' });
      },
      fetch: fetchFn,
      caps: memoryCaps(),
    });
    expect(await failure(client.stream(ask()))).toMatchObject({ cls: 'auth', detail: 'No key is saved for this provider.' });
    expect(calls).toHaveLength(0);
  });
});
