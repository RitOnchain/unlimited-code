#!/usr/bin/env node
/**
 * A mock OpenAI-compatible chat completions server, for tests only. No dependencies.
 *
 *   import { startMock } from '../tests/mock-llm.mjs';
 *   const mock = await startMock();            // { url, origin, port, requests, script(), reset(), close() }
 *   mock.script([{ toolCalls: [{ name: 'read_file', arguments: { path: 'a.ts' } }] }, { text: 'Done.' }]);
 *
 *   node tests/mock-llm.mjs --port 4010        // stand-alone, for browser tests
 *
 * `url` is the base URL to put in a provider definition (it ends in /v1). What a reply looks like depends on the
 * model id of the request:
 *
 *   mock/echo        streams the last user message back
 *   mock/kilo-style  OpenRouter-shaped stream: reasoning, then a tool call (when tools were sent) or text
 *   mock/vllm-style  vLLM-shaped stream: role and name in every delta, arguments in small pieces, usage in a last chunk
 *   mock/no-tools    400 "tool calling is not supported" when tools are sent; otherwise a <tool_call> block in the text
 *   mock/rate-short  429 with retry-after 2 on the first call, then an answer
 *   mock/rate-long   429 with retry-after 669326, every time
 *   mock/dead        closes the socket without a reply
 *   mock/slow        accepts the request and never answers
 *   mock/script      serves the replies given to script() or POST /__script, in order
 *
 * A scripted reply: { text, reasoning, toolCalls: [{ id?, name, arguments }], usage: { input, output }, status,
 * headers, style: 'kilo' | 'vllm' | 'json', delayMs, finish, body, sse, hang }.
 *   status  a non-2xx status sends an error; `body` (text or JSON) is its body, else {"error":{"message": text}}
 *   finish  the finish_reason to report, when it should not be worked out ("length", "content_filter", ...)
 *   sse     a ready-made event stream, sent as it is (for replaying captured streams)
 *   hang    send the start of the reply, then go silent without closing
 *
 * Control endpoints: POST /__script (a JSON list of replies), GET /__requests, POST /__reset.
 * CORS is open, and only the headers a real provider allows are accepted, so a page that sends more fails here too.
 */
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export const MOCK_MODELS = [
  'mock/echo',
  'mock/kilo-style',
  'mock/vllm-style',
  'mock/no-tools',
  'mock/rate-short',
  'mock/rate-long',
  'mock/dead',
  'mock/slow',
  'mock/script',
];

/** the bodies below are the ones real hosts sent (see tests/fixtures/errors.json) */
const NO_TOOLS_BODY = '{"error":{"message":"`tool calling` is not supported with this model","type":"invalid_request_error"}}';
const RATE_SHORT_BODY =
  '{"error":{"message":"Rate limit reached for model in organization on requests per minute (RPM): Limit 30, Used 30. Please try again in 2s.","type":"requests","code":"rate_limit_exceeded"}}';
const RATE_LONG_BODY = '{\n  "message":"API rate limit exceeded",\n  "request_id":"d328974ed826005fef471f69e60d243a"\n}';

const CREATED = 1798092033;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const ALLOWED_REQUEST_HEADERS = 'authorization, content-type';
const EXPOSED_HEADERS = 'retry-after, ratelimit-limit, ratelimit-remaining, ratelimit-reset';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Words with their trailing space, the way a model streams them. */
function pieces(text) {
  return typeof text === 'string' && text.length > 0 ? (text.match(/\s*\S+\s*/g) ?? [text]) : [];
}

function slices(text, size) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (isObject(part) && typeof part.text === 'string' ? part.text : '')).join('');
}

const messagesOf = (body) => (isObject(body) && Array.isArray(body.messages) ? body.messages.filter(isObject) : []);

function lastUserText(body) {
  const users = messagesOf(body).filter((m) => m.role === 'user');
  const last = users[users.length - 1];
  return last ? contentText(last.content) : '';
}

function toolsOf(body) {
  return isObject(body) && Array.isArray(body.tools) ? body.tools.filter((t) => isObject(t) && isObject(t.function)) : [];
}

/** Arguments that fit a tool's schema well enough to run: every required property gets a plain value. */
function sampleArguments(tool) {
  const schema = isObject(tool.function.parameters) ? tool.function.parameters : {};
  const props = isObject(schema.properties) ? schema.properties : {};
  const args = {};
  for (const name of Array.isArray(schema.required) ? schema.required : []) {
    const type = isObject(props[name]) ? props[name].type : 'string';
    if (type === 'number' || type === 'integer') args[name] = 1;
    else if (type === 'boolean') args[name] = true;
    else if (type === 'array') args[name] = [];
    else if (type === 'object') args[name] = {};
    else args[name] = name === 'path' ? 'package.json' : 'mock';
  }
  return args;
}

function estimate(value) {
  return Math.max(1, Math.ceil(value.length / 4));
}

/** Fills in what a reply leaves out, so every sender below works from the same complete description. */
function completeReply(reply, body) {
  const src = isObject(reply) ? reply : {};
  const toolCalls = (Array.isArray(src.toolCalls) ? src.toolCalls : []).filter(isObject).map((call, index) => ({
    id: typeof call.id === 'string' && call.id ? call.id : `call_mock_${index}`,
    name: typeof call.name === 'string' ? call.name : '',
    arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
  }));
  const text = typeof src.text === 'string' ? src.text : '';
  const reasoning = typeof src.reasoning === 'string' ? src.reasoning : '';
  const usage = isObject(src.usage) ? src.usage : {};
  const prompt = usage.input ?? usage.prompt_tokens ?? estimate(JSON.stringify(messagesOf(body)));
  const completion = usage.output ?? usage.completion_tokens ?? estimate(text + reasoning + toolCalls.map((c) => c.arguments).join(''));
  return {
    status: Number.isInteger(src.status) ? src.status : 200,
    headers: isObject(src.headers) ? src.headers : {},
    style: src.style === 'vllm' || src.style === 'json' ? src.style : 'kilo',
    delayMs: typeof src.delayMs === 'number' && src.delayMs > 0 ? src.delayMs : 0,
    finish: typeof src.finish === 'string' ? src.finish : toolCalls.length > 0 ? 'tool_calls' : 'stop',
    body: src.body,
    sse: typeof src.sse === 'string' ? src.sse : null,
    hang: src.hang === true,
    text,
    reasoning,
    toolCalls,
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  };
}

/** OpenRouter shape (Kilo): reasoning_details beside reasoning, usage in the last chunk that still has choices. */
function kiloChunks(reply, model, id) {
  const chunk = (delta, finish, extra) => ({
    id,
    object: 'chat.completion.chunk',
    created: CREATED,
    model,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
    system_fingerprint: 'fp_mock',
    ...extra,
  });
  const out = [chunk({ role: 'assistant' }, null)];
  for (const piece of pieces(reply.reasoning)) {
    out.push(chunk({ reasoning: piece, reasoning_details: [{ type: 'reasoning.text', text: piece, format: 'unknown', index: 0 }] }, null));
  }
  for (const piece of pieces(reply.text)) out.push(chunk({ content: piece }, null));
  reply.toolCalls.forEach((call, index) => {
    out.push(chunk({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] }, null));
    out.push(chunk({ tool_calls: [{ index, function: { arguments: call.arguments } }] }, null));
  });
  out.push(
    chunk({}, reply.finish, {
      usage: {
        ...reply.usage,
        cost: 0,
        is_byok: false,
        prompt_tokens_details: { cached_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: reply.reasoning ? estimate(reply.reasoning) : 0 },
      },
    }),
  );
  return out;
}

/** vLLM shape (OVH): role and name repeated, arguments a few characters at a time, usage alone in a last chunk. */
function vllmChunks(reply, model, id) {
  const chunk = (delta, finish) => ({
    id,
    choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
    created: CREATED,
    model,
    object: 'chat.completion.chunk',
  });
  const who = { role: 'assistant', name: 'assistant' };
  const out = [chunk({ role: 'assistant', content: '' })];
  for (const piece of pieces(reply.reasoning)) out.push(chunk({ ...who, reasoning: piece }));
  for (const piece of pieces(reply.text)) out.push(chunk({ ...who, content: piece }));
  reply.toolCalls.forEach((call, index) => {
    out.push(chunk({ ...who, tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] }));
    for (const part of slices(call.arguments, 5)) out.push(chunk({ ...who, tool_calls: [{ index, function: { arguments: part } }] }));
  });
  out.push(chunk({ ...who }, reply.finish));
  out.push({ id, choices: [], created: CREATED, model, system_fingerprint: 'mock', object: 'chat.completion.chunk', usage: reply.usage });
  return out;
}

function completionJson(reply, model, id) {
  const message = { role: 'assistant', content: reply.text.length > 0 || reply.toolCalls.length === 0 ? reply.text : null };
  if (reply.reasoning) message.reasoning = reply.reasoning;
  if (reply.toolCalls.length > 0) {
    message.tool_calls = reply.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } }));
  }
  return { id, object: 'chat.completion', created: CREATED, model, choices: [{ index: 0, message, finish_reason: reply.finish }], usage: reply.usage };
}

/**
 * @param {{ port?: number, host?: string }} [options] port 0 (the default) picks a free one
 */
export async function startMock(options = {}) {
  const host = options.host ?? '127.0.0.1';
  const requests = [];
  const sockets = new Set();
  let steps = [];
  let served = 0;
  let rateShortCalls = 0;

  const cors = (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_REQUEST_HEADERS);
      if (req.headers['access-control-request-private-network']) res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
  };

  const sendJson = (res, status, value, headers = {}) => {
    const payload = typeof value === 'string' ? value : JSON.stringify(value);
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(payload);
  };

  const readBody = (req) =>
    new Promise((resolve, reject) => {
      const parts = [];
      let size = 0;
      req.on('data', (part) => {
        size += part.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error('too large'));
          req.destroy();
        } else parts.push(part);
      });
      req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      req.on('error', reject);
    });

  const sendStream = async (res, reply, events) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...reply.headers });
    const gone = () => res.destroyed || res.writableEnded;
    for (let i = 0; i < events.length && !gone(); i++) {
      res.write(events[i]);
      if (reply.hang && i === 0) return;
      await tick();
    }
    if (!gone()) res.end();
  };

  /** What to answer for a model id that is not scripted. Returns null when the socket was dealt with here. */
  const builtIn = (model, body, req, res) => {
    const tools = toolsOf(body);
    const messages = messagesOf(body);
    const last = messages[messages.length - 1];
    const afterToolResult = last !== undefined && last.role === 'tool';
    const firstTool = tools[0];
    const toolCall = firstTool ? [{ name: firstTool.function.name, arguments: sampleArguments(firstTool) }] : [];

    switch (model) {
      case 'mock/echo':
        return { text: lastUserText(body) };
      case 'mock/kilo-style':
      case 'mock/vllm-style': {
        const style = model === 'mock/vllm-style' ? 'vllm' : 'kilo';
        if (toolCall.length > 0 && !afterToolResult) return { style, reasoning: 'The user wants something done. I should use a tool.', toolCalls: toolCall };
        return { style, reasoning: afterToolResult ? 'The tool answered. I can reply now.' : 'Simple greeting.', text: afterToolResult ? 'All done.' : 'hello world' };
      }
      case 'mock/no-tools': {
        if (tools.length > 0) return { status: 400, body: NO_TOOLS_BODY };
        if (lastUserText(body).includes('<tool_response')) return { text: 'All done.' };
        return { text: 'I will read the file.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "package.json"}}\n</tool_call>' };
      }
      case 'mock/rate-short':
        rateShortCalls += 1;
        if (rateShortCalls === 1) return { status: 429, headers: { 'retry-after': '2' }, body: RATE_SHORT_BODY };
        return { text: 'Back after the short wait.' };
      case 'mock/rate-long':
        return {
          status: 429,
          headers: { 'retry-after': '669326', 'ratelimit-limit': '1', 'ratelimit-remaining': '0', 'ratelimit-reset': '669326' },
          body: RATE_LONG_BODY,
        };
      case 'mock/dead':
        req.socket.destroy();
        return null;
      case 'mock/slow':
        // Nothing is ever written. The request ends when the caller gives up or the server closes.
        return null;
      case 'mock/script': {
        const next = steps.shift();
        if (next === undefined) return { status: 500, body: { error: { message: 'The mock script has no reply left for this request.' } } };
        return next;
      }
      default:
        return {
          status: 404,
          body: { error: { code: 'model_not_found', message: `The model \`${model}\` does not exist.`, param: null, type: 'invalid_request_error' } },
        };
    }
  };

  const chat = async (req, res, body) => {
    const model = isObject(body) && typeof body.model === 'string' ? body.model : '';
    const raw = builtIn(model, body, req, res);
    if (raw === null) return;
    const reply = completeReply(raw, body);
    if (reply.delayMs > 0) await sleep(reply.delayMs);
    if (res.destroyed) return;

    if (reply.status < 200 || reply.status > 299) {
      const errorBody = reply.body === undefined ? { error: { message: reply.text || `Mock error ${reply.status}` } } : reply.body;
      sendJson(res, reply.status, errorBody, reply.headers);
      return;
    }
    served += 1;
    const id = `mock-${served}`;
    if (reply.sse !== null) {
      await sendStream(res, reply, slices(reply.sse, 37));
      return;
    }
    const wantsStream = !(isObject(body) && body.stream === false);
    if (reply.style === 'json' || !wantsStream) {
      sendJson(res, 200, completionJson(reply, model, id), reply.headers);
      return;
    }
    const chunks = reply.style === 'vllm' ? vllmChunks(reply, model, id) : kiloChunks(reply, model, id);
    const events = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`);
    // OpenRouter-style hosts open with a comment line as a keep-alive.
    if (reply.style === 'kilo') events.unshift(': MOCK PROCESSING\n\n');
    events.push('data: [DONE]\n\n');
    await sendStream(res, reply, events);
  };

  const handle = async (req, res) => {
    cors(req, res);
    const path = new URL(req.url ?? '/', 'http://mock').pathname;
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (path === '/__script' && req.method === 'POST') {
      let parsed = null;
      try {
        parsed = JSON.parse(await readBody(req));
      } catch {
        parsed = null;
      }
      const list = Array.isArray(parsed) ? parsed : isObject(parsed) && Array.isArray(parsed.steps) ? parsed.steps : null;
      if (list === null) {
        sendJson(res, 400, { error: { message: 'Send a JSON list of replies.' } });
        return;
      }
      steps = [...list];
      sendJson(res, 200, { ok: true, steps: steps.length });
      return;
    }
    if (path === '/__requests' && req.method === 'GET') {
      sendJson(res, 200, requests);
      return;
    }
    if (path === '/__reset' && req.method === 'POST') {
      reset();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path.endsWith('/models') && req.method === 'GET') {
      requests.push({ method: 'GET', path, headers: { ...req.headers }, body: undefined });
      sendJson(res, 200, { object: 'list', data: MOCK_MODELS.map((id) => ({ id, object: 'model', created: CREATED, owned_by: 'mock' })) });
      return;
    }
    if (path.endsWith('/chat/completions') && req.method === 'POST') {
      const text = await readBody(req);
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        requests.push({ method: 'POST', path, headers: { ...req.headers }, body: undefined });
        sendJson(res, 400, { error: { message: 'The request body is not valid JSON.' } });
        return;
      }
      requests.push({ method: 'POST', path, headers: { ...req.headers }, body });
      await chat(req, res, body);
      return;
    }
    sendJson(res, 404, { error: { message: `No such endpoint: ${req.method} ${path}` } });
  };

  function reset() {
    requests.length = 0;
    steps = [];
    served = 0;
    rateShortCalls = 0;
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: { message: 'The mock server failed on this request.' } });
      else res.destroy();
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, resolve);
  });
  const address = server.address();
  const port = isObject(address) ? address.port : (options.port ?? 0);
  const origin = `http://${host}:${port}`;

  return {
    /** base URL for a provider definition */
    url: `${origin}/v1`,
    origin,
    port,
    /** every /v1 request so far: { method, path, headers, body } */
    requests,
    /** replaces the replies served for model "mock/script" */
    script(list) {
      steps = Array.isArray(list) ? [...list] : [];
    },
    reset,
    /** stops the server and drops open connections (stalled ones included) */
    close() {
      return new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      });
    },
  };
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMain()) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--port');
  const port = at >= 0 ? Number(args[at + 1]) : 4010;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('Usage: node tests/mock-llm.mjs [--port 4010]');
    process.exit(2);
  }
  const mock = await startMock({ port });
  console.log(`Mock LLM is listening on ${mock.url}`);
  const stop = () => mock.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
