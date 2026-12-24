/**
 * A provider hub for the agent's tests. Routing is the real engine router, so cooldowns, waits and failover behave
 * as they do in the app. Only the model is scripted: each request takes the next reply from a queue.
 */
import { Router } from '../../engine';
import { ProviderError, routeKey } from '../../contracts';
import type {
  ChatClient,
  ChatMessage,
  ChatRequest,
  ErrorClass,
  FinishReason,
  PickResult,
  ProviderHub,
  ProviderUsage,
  RouteInfo,
  RouteRef,
  StreamEvent,
  ToolSpec,
  Usage,
} from '../../contracts';

export interface ScriptedCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

/** One reply, or one failure, in the order the requests arrive. */
export type Step =
  | {
      text?: string;
      reasoning?: string;
      calls?: ScriptedCall[];
      /** calls whose arguments could not be parsed */
      bad?: { id?: string; name: string; raw: string; error?: string }[];
      usage?: Usage;
      finish?: FinishReason;
      /** the route this reply must be served by; anything else is recorded as a problem */
      on?: string;
      /** after what was scripted has streamed, stay silent until the request is stopped */
      hold?: boolean;
      /** leave the usage event out, as some hosts do */
      noUsage?: boolean;
      /** milliseconds between two pieces of text, for tests that watch a reply stream in */
      pace?: number;
    }
  | { error: ErrorClass; retryAfterMs?: number; status?: number; detail?: string; partial?: string; on?: string }
  | { crash: string; on?: string };

export interface SeenRequest {
  route: RouteRef;
  messages: ChatMessage[];
  tools: ToolSpec[];
  toolMode: 'native' | 'text';
  maxOutputTokens: number | undefined;
}

export function route(over: Partial<RouteInfo> = {}): RouteInfo {
  const provider = over.provider ?? 'kilo';
  const model = over.model ?? 'm1';
  return {
    provider,
    model,
    key: routeKey({ provider, model }),
    providerName: 'Kilo',
    modelName: 'Model One',
    rank: 80,
    context: 128000,
    maxOutput: 8192,
    tools: 'native',
    limits: {},
    ready: true,
    trains: false,
    ...over,
  };
}

const untilAborted = (signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    if (!signal || signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });

export class ScriptedHub implements ProviderHub {
  readonly client: ChatClient;
  readonly requests: SeenRequest[] = [];
  readonly failures: { route: string; cls: ErrorClass }[] = [];
  readonly successes: { route: string; usage: Usage }[] = [];
  readonly picks: { inputTokens: number; pinned?: string; current?: string; exclude?: string[] }[] = [];
  /** anything the script did not expect: a request with no reply left, or a reply served by the wrong route */
  readonly problems: string[] = [];
  private readonly steps: Step[] = [];
  private readonly forced: PickResult[] = [];
  private readonly modes = new Map<string, 'native' | 'text'>();
  private readonly router: Router;
  private list: RouteInfo[];

  constructor(routes: RouteInfo[] = [route()], now: () => number = Date.now) {
    this.router = new Router(now);
    this.list = routes;
    this.router.setRoutes(routes);
    this.client = { stream: (req) => this.stream(req) };
  }

  /** Adds replies to the end of the queue. */
  script(...steps: Step[]): this {
    this.steps.push(...steps);
    return this;
  }

  /** Replies not yet used. */
  get left(): number {
    return this.steps.length;
  }

  /** Makes the next picks return these, before the router is asked again. */
  forcePick(...results: PickResult[]): this {
    this.forced.push(...results);
    return this;
  }

  setRoutes(routes: RouteInfo[]): void {
    this.list = routes;
    this.router.setRoutes(routes);
  }

  private async *stream(req: ChatRequest): AsyncGenerator<StreamEvent, void, undefined> {
    const key = routeKey(req.route);
    this.requests.push({
      route: { provider: req.route.provider, model: req.route.model },
      messages: structuredClone(req.messages),
      tools: structuredClone(req.tools ?? []),
      toolMode: req.toolMode,
      maxOutputTokens: req.maxOutputTokens,
    });
    const aborted = (): ProviderError => new ProviderError('aborted', req.route);
    if (req.signal?.aborted) throw aborted();
    const step = this.steps.shift();
    if (!step) {
      this.problems.push(`request ${this.requests.length} to ${key} had no scripted reply`);
      // Rejected, not "busy": the turn then ends at once and the test fails on `problems`, without waiting out a rest.
      throw new ProviderError('bad_request', req.route, { detail: 'no scripted reply' });
    }
    if (step.on !== undefined && step.on !== key) this.problems.push(`request ${this.requests.length} went to ${key}, the script expected ${step.on}`);
    await Promise.resolve();

    if ('crash' in step) throw new Error(step.crash);
    if ('error' in step) {
      if (step.partial) yield { type: 'text', delta: step.partial };
      throw new ProviderError(step.error, req.route, { status: step.status, retryAfterMs: step.retryAfterMs, detail: step.detail });
    }

    // Text arrives in pieces, as it does from a real host.
    const pieces = (text: string): string[] => text.match(/\s*\S+\s*/g) ?? (text === '' ? [] : [text]);
    const pause = (): Promise<void> => (step.pace ? new Promise((resolve) => setTimeout(resolve, step.pace)) : Promise.resolve());
    for (const delta of pieces(step.reasoning ?? '')) {
      yield { type: 'reasoning', delta };
      await pause();
      if (req.signal?.aborted) throw aborted();
    }
    for (const delta of pieces(step.text ?? '')) {
      yield { type: 'text', delta };
      await pause();
      if (req.signal?.aborted) throw aborted();
    }
    if (step.hold) {
      await untilAborted(req.signal);
      throw aborted();
    }
    const calls = step.calls ?? [];
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      yield { type: 'tool_call', call: { id: c.id ?? `call_${i}`, name: c.name, args: structuredClone(c.args ?? {}) } };
    }
    const bad = step.bad ?? [];
    for (let i = 0; i < bad.length; i++) {
      const b = bad[i]!;
      yield { type: 'tool_call_error', id: b.id ?? `call_${calls.length + i}`, name: b.name, raw: b.raw, error: b.error ?? 'The arguments are not valid JSON.' };
    }
    if (!step.noUsage) yield { type: 'usage', usage: step.usage ?? { input: 100, output: 20 } };
    yield { type: 'done', finish: step.finish ?? (calls.length + bad.length > 0 ? 'tool_calls' : 'stop') };
  }

  routes(): RouteInfo[] {
    return this.list;
  }

  pick(need: { inputTokens: number; pinned?: string; current?: string; exclude?: string[] }): PickResult {
    this.picks.push(structuredClone(need));
    return this.forced.shift() ?? this.router.pick(need);
  }

  reportSuccess(r: RouteRef, usage: Usage): void {
    this.successes.push({ route: routeKey(r), usage });
    this.router.reportSuccess(routeKey(r), usage);
  }

  reportFailure(r: RouteRef, err: ProviderError): number {
    this.failures.push({ route: routeKey(r), cls: err.cls });
    return this.router.reportFailure(routeKey(r), err.cls, err.retryAfterMs);
  }

  toolMode(r: RouteRef): 'native' | 'text' {
    const key = routeKey(r);
    return this.modes.get(key) ?? (this.list.find((x) => x.key === key)?.tools === 'text' ? 'text' : 'native');
  }

  setToolMode(r: RouteRef, mode: 'native' | 'text'): void {
    this.modes.set(routeKey(r), mode);
  }

  usage(): ProviderUsage[] {
    return this.router.usage();
  }
}
