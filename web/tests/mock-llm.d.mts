/** Types for mock-llm.mjs, so TypeScript tests can import it. See that file for what each model id does. */

export type MockStyle = 'kilo' | 'vllm' | 'json';

export interface MockToolCall {
  /** default: call_mock_<index> */
  id?: string;
  name: string;
  /** an object is sent as JSON; a string is sent as it is (use it for broken JSON) */
  arguments?: Record<string, unknown> | string;
}

/** One scripted reply for model "mock/script". */
export interface MockReply {
  text?: string;
  reasoning?: string;
  toolCalls?: MockToolCall[];
  usage?: { input?: number; output?: number; prompt_tokens?: number; completion_tokens?: number };
  /** a non-2xx status sends an error reply */
  status?: number;
  /** extra response headers, for example { 'retry-after': '12' } */
  headers?: Record<string, string>;
  /** kilo (default): OpenRouter-shaped stream. vllm: vLLM-shaped stream. json: one JSON completion, not a stream. */
  style?: MockStyle;
  /** wait this long before answering */
  delayMs?: number;
  /** finish_reason to report; default "tool_calls" when there are tool calls, else "stop" */
  finish?: string;
  /** error body for a non-2xx status: text is sent as it is, anything else as JSON */
  body?: unknown;
  /** a ready-made event stream, sent as it is */
  sse?: string;
  /** send the start of the reply, then go silent without closing */
  hang?: boolean;
}

export interface MockRequest {
  method: string;
  path: string;
  /** as Node gives them: names in lower case */
  headers: Record<string, string | string[] | undefined>;
  /** the parsed JSON body; undefined for GET and for a body that is not JSON */
  body: unknown;
}

export interface MockServer {
  /** the base URL for a provider definition; ends in /v1 */
  readonly url: string;
  /** scheme, host and port, for the control endpoints (/__script, /__requests, /__reset) */
  readonly origin: string;
  readonly port: number;
  /** every /v1 request so far, oldest first */
  readonly requests: MockRequest[];
  /** replaces the replies served, in order, for model "mock/script" */
  script(steps: MockReply[]): void;
  /** forgets the requests, the script and the per-model counters */
  reset(): void;
  /** stops the server and drops open connections */
  close(): Promise<void>;
}

export const MOCK_MODELS: string[];

/** port 0 (the default) picks a free port */
export function startMock(options?: { port?: number; host?: string }): Promise<MockServer>;
