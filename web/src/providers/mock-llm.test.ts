import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { MOCK_MODELS, startMock, type MockServer } from '../../tests/mock-llm.mjs';

/** Other tests, and the browser tests, lean on this server. These checks pin down what they may expect of it. */

let mock: MockServer;

beforeAll(async () => {
  mock = await startMock();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => {
  mock.reset();
});

const chat = (body: Record<string, unknown>): Promise<Response> =>
  fetch(`${mock.url}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

interface Chunk {
  model?: string;
  choices: { delta?: Record<string, unknown>; finish_reason?: string | null }[];
  usage?: { prompt_tokens: number; completion_tokens: number };
}

/** The JSON chunks of an event stream, and whether it ended with [DONE]. */
async function chunksOf(res: Response): Promise<{ chunks: Chunk[]; done: boolean; text: string }> {
  const text = await res.text();
  const data = text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => l.slice(6));
  return { chunks: data.filter((d) => d !== '[DONE]').map((d) => JSON.parse(d) as Chunk), done: data[data.length - 1] === '[DONE]', text };
}

const contentOf = (chunks: Chunk[]): string => chunks.map((c) => (typeof c.choices[0]?.delta?.content === 'string' ? c.choices[0].delta.content : '')).join('');
const reasoningOf = (chunks: Chunk[]): string => chunks.map((c) => (typeof c.choices[0]?.delta?.reasoning === 'string' ? c.choices[0].delta.reasoning : '')).join('');

const READ_FILE = { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } };

describe('mock-llm', () => {
  test('gives a base URL that ends in /v1 and lists its models', async () => {
    expect(mock.url).toBe(`${mock.origin}/v1`);
    expect(mock.origin).toBe(`http://127.0.0.1:${mock.port}`);
    const res = await fetch(`${mock.url}/models`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { id: string }[] };
    expect(json.data.map((m) => m.id)).toEqual(MOCK_MODELS);
    expect(MOCK_MODELS).toContain('mock/script');
  });

  test('mock/echo streams the last user message back', async () => {
    const res = await chat({
      model: 'mock/echo',
      stream: true,
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'say this back, please' },
      ],
    });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const { chunks, done } = await chunksOf(res);
    expect(done).toBe(true);
    expect(contentOf(chunks)).toBe('say this back, please');
    expect(chunks[chunks.length - 1]?.choices[0]?.finish_reason).toBe('stop');
    expect(chunks[chunks.length - 1]?.usage?.prompt_tokens).toBeGreaterThan(0);
  });

  test('mock/kilo-style: reasoning, then a tool call when tools were sent', async () => {
    const { chunks, done, text } = await chunksOf(await chat({ model: 'mock/kilo-style', stream: true, messages: [{ role: 'user', content: 'name?' }], tools: [READ_FILE] }));
    expect(done).toBe(true);
    expect(text.startsWith(': ')).toBe(true);
    expect(reasoningOf(chunks).length).toBeGreaterThan(0);
    expect(chunks.some((c) => Array.isArray(c.choices[0]?.delta?.reasoning_details))).toBe(true);
    const calls = chunks.flatMap((c) => (Array.isArray(c.choices[0]?.delta?.tool_calls) ? (c.choices[0].delta.tool_calls as { function: { name?: string; arguments?: string } }[]) : []));
    expect(calls[0]?.function.name).toBe('read_file');
    expect(JSON.parse(calls.map((c) => c.function.arguments ?? '').join(''))).toEqual({ path: 'package.json' });
    const last = chunks[chunks.length - 1];
    expect(last?.choices[0]?.finish_reason).toBe('tool_calls');
    expect(last?.usage).toBeDefined();
  });

  test('mock/kilo-style: text when no tools were sent, or after a tool result', async () => {
    const plain = await chunksOf(await chat({ model: 'mock/kilo-style', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    expect(contentOf(plain.chunks)).toBe('hello world');
    const after = await chunksOf(
      await chat({
        model: 'mock/kilo-style',
        stream: true,
        tools: [READ_FILE],
        messages: [
          { role: 'user', content: 'name?' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"package.json"}' } }] },
          { role: 'tool', tool_call_id: 'c1', content: '{"name":"demo"}' },
        ],
      }),
    );
    expect(contentOf(after.chunks)).toBe('All done.');
  });

  test('mock/vllm-style: role in every delta, arguments in pieces, usage in a last chunk without choices', async () => {
    const { chunks, done } = await chunksOf(await chat({ model: 'mock/vllm-style', stream: true, messages: [{ role: 'user', content: 'name?' }], tools: [READ_FILE] }));
    expect(done).toBe(true);
    const withChoices = chunks.filter((c) => c.choices.length > 0);
    expect(withChoices.every((c) => c.choices[0]?.delta?.role === 'assistant')).toBe(true);
    const pieces = withChoices.flatMap((c) => (Array.isArray(c.choices[0]?.delta?.tool_calls) ? (c.choices[0].delta.tool_calls as { function: { arguments?: string } }[]) : []));
    expect(pieces.length).toBeGreaterThan(3);
    expect(JSON.parse(pieces.map((p) => p.function.arguments ?? '').join(''))).toEqual({ path: 'package.json' });
    const last = chunks[chunks.length - 1];
    expect(last?.choices).toEqual([]);
    expect(last?.usage?.completion_tokens).toBeGreaterThan(0);
    expect(chunks[chunks.length - 2]?.choices[0]?.finish_reason).toBe('tool_calls');
  });

  test('mock/no-tools refuses tools, and otherwise answers in the text protocol', async () => {
    const refused = await chat({ model: 'mock/no-tools', messages: [{ role: 'user', content: 'x' }], tools: [READ_FILE] });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('`tool calling` is not supported with this model');

    const first = await chunksOf(await chat({ model: 'mock/no-tools', stream: true, messages: [{ role: 'user', content: 'x' }] }));
    expect(contentOf(first.chunks)).toContain('<tool_call>\n{"name": "read_file", "arguments": {"path": "package.json"}}\n</tool_call>');
    const second = await chunksOf(await chat({ model: 'mock/no-tools', stream: true, messages: [{ role: 'user', content: '<tool_response name="read_file">{}</tool_response>' }] }));
    expect(contentOf(second.chunks)).toBe('All done.');
  });

  test('mock/rate-short is limited once, then answers', async () => {
    const first = await chat({ model: 'mock/rate-short', messages: [{ role: 'user', content: 'x' }] });
    expect(first.status).toBe(429);
    expect(first.headers.get('retry-after')).toBe('2');
    await first.text();
    const second = await chat({ model: 'mock/rate-short', stream: true, messages: [{ role: 'user', content: 'x' }] });
    expect(second.status).toBe(200);
    expect(contentOf((await chunksOf(second)).chunks)).toBe('Back after the short wait.');
  });

  test('mock/rate-long is limited every time, for days', async () => {
    for (let i = 0; i < 2; i++) {
      const res = await chat({ model: 'mock/rate-long', messages: [] });
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('669326');
      expect(res.headers.get('ratelimit-reset')).toBe('669326');
      expect(await res.text()).toContain('API rate limit exceeded');
    }
  });

  test('mock/dead drops the connection', async () => {
    await expect(chat({ model: 'mock/dead', messages: [] })).rejects.toBeInstanceOf(TypeError);
  });

  test('mock/slow never answers', async () => {
    const controller = new AbortController();
    const pending = fetch(`${mock.url}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock/slow', messages: [] }),
      signal: controller.signal,
    });
    const winner = await Promise.race([pending.then(() => 'answered'), new Promise<string>((resolve) => setTimeout(() => resolve('silent'), 150))]);
    expect(winner).toBe('silent');
    controller.abort();
    await expect(pending).rejects.toThrow();
  });

  test('an unknown model is a 404 in the usual shape', async () => {
    const res = await chat({ model: 'nope-model', messages: [] });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('model_not_found');
  });

  test('mock/script serves the scripted replies in order, then says it ran out', async () => {
    mock.script([
      { reasoning: 'Plan.', toolCalls: [{ id: 'call_a', name: 'list_files', arguments: { dir: '' } }], usage: { input: 11, output: 7 } },
      { text: 'Done.', style: 'vllm' },
      { status: 429, headers: { 'retry-after': '12' }, body: '{"error":{"message":"slow down"}}' },
      { text: 'One piece.', style: 'json' },
      { text: 'cut short', finish: 'length' },
    ]);
    const ask = (): Promise<Response> => chat({ model: 'mock/script', stream: true, messages: [{ role: 'user', content: 'go' }] });

    const one = await chunksOf(await ask());
    expect(reasoningOf(one.chunks)).toBe('Plan.');
    expect(one.chunks[one.chunks.length - 1]?.usage).toMatchObject({ prompt_tokens: 11, completion_tokens: 7 });
    expect(one.chunks[one.chunks.length - 1]?.choices[0]?.finish_reason).toBe('tool_calls');

    const two = await chunksOf(await ask());
    expect(contentOf(two.chunks)).toBe('Done.');
    expect(two.chunks[two.chunks.length - 1]?.choices).toEqual([]);

    const three = await ask();
    expect(three.status).toBe(429);
    expect(three.headers.get('retry-after')).toBe('12');
    expect(await three.text()).toBe('{"error":{"message":"slow down"}}');

    const four = await ask();
    expect(four.headers.get('content-type')).toBe('application/json');
    expect(await four.json()).toMatchObject({ object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'One piece.' }, finish_reason: 'stop' }] });

    const five = await chunksOf(await ask());
    expect(five.chunks[five.chunks.length - 1]?.choices[0]?.finish_reason).toBe('length');

    const six = await ask();
    expect(six.status).toBe(500);
    expect(await six.text()).toContain('no reply left');
  });

  test('a scripted reply can replay a captured stream, hang, or wait', async () => {
    const raw = 'data: {"choices":[{"delta":{"content":"héllo"}}]}\n\ndata: [DONE]\n\n';
    mock.script([{ sse: raw }, { text: 'never finished', hang: true }, { text: 'late', delayMs: 60 }]);
    const ask = (signal?: AbortSignal): Promise<Response> =>
      fetch(`${mock.url}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'mock/script', messages: [] }), signal });

    expect(await (await ask()).text()).toBe(raw);

    const controller = new AbortController();
    const hung = await ask(controller.signal);
    const reader = hung.body?.getReader();
    expect((await reader?.read())?.done).toBe(false);
    const next = await Promise.race([reader?.read().then(() => 'more'), new Promise<string>((resolve) => setTimeout(() => resolve('silent'), 120))]);
    expect(next).toBe('silent');
    controller.abort();

    const started = Date.now();
    await (await ask()).text();
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
  });

  test('the script can be set over HTTP, and a wrong one is refused', async () => {
    const set = await fetch(`${mock.origin}/__script`, { method: 'POST', body: JSON.stringify([{ text: 'from http' }]) });
    expect(await set.json()).toEqual({ ok: true, steps: 1 });
    expect(contentOf((await chunksOf(await chat({ model: 'mock/script', stream: true, messages: [] }))).chunks)).toBe('from http');
    const wrong = await fetch(`${mock.origin}/__script`, { method: 'POST', body: 'not json' });
    expect(wrong.status).toBe(400);
  });

  test('keeps every request with its headers and body', async () => {
    await (await chat({ model: 'mock/echo', stream: false, messages: [{ role: 'user', content: 'one' }] })).text();
    await (
      await fetch(`${mock.url}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
        body: JSON.stringify({ model: 'mock/echo', messages: [{ role: 'user', content: 'two' }] }),
      })
    ).text();
    expect(mock.requests).toHaveLength(2);
    expect(mock.requests[0]).toMatchObject({ method: 'POST', path: '/v1/chat/completions', body: { model: 'mock/echo', stream: false } });
    expect(mock.requests[0]?.headers.authorization).toBeUndefined();
    expect(mock.requests[1]?.headers.authorization).toBe('Bearer test-key');

    const over = (await (await fetch(`${mock.origin}/__requests`)).json()) as unknown[];
    expect(over).toHaveLength(2);
    await fetch(`${mock.origin}/__reset`, { method: 'POST' });
    expect(mock.requests).toHaveLength(0);
  });

  test('a request that asks for no stream gets one JSON completion', async () => {
    const res = await chat({ model: 'mock/echo', stream: false, messages: [{ role: 'user', content: 'whole' }] });
    expect(await res.json()).toMatchObject({ choices: [{ message: { content: 'whole' }, finish_reason: 'stop' }], usage: { total_tokens: expect.any(Number) as number } });
  });

  test('answers a CORS preflight the way a strict provider does', async () => {
    const res = await fetch(`${mock.url}/chat/completions`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-headers')).toBe('authorization, content-type');
    const reply = await chat({ model: 'mock/rate-long', messages: [] });
    expect(reply.headers.get('access-control-expose-headers')).toContain('retry-after');
    await reply.text();
  });

  test('close() ends stalled connections too', async () => {
    const other = await startMock();
    const pending = fetch(`${other.url}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'mock/slow', messages: [] }) });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await other.close();
    await expect(pending).rejects.toBeInstanceOf(TypeError);
  });
});
