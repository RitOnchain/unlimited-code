/**
 * The agent: one conversation, and the loop that turns a user message into model calls and tool runs.
 *
 * A turn is: user text -> (model call -> tool runs)* -> an answer without tool calls. Before every model call the
 * request is assembled and fitted to the route that will answer (context.ts); the hub picks that route, and when a
 * route fails the reply so far is thrown away and the next one is asked. When every route is resting the turn waits
 * and carries on by itself, as often as it takes.
 *
 * Two things hold at all times, because free providers differ in what they accept:
 *   - every tool call in the history has a result, also after a stop or a crash;
 *   - a user message never follows a tool result or another user message. Notes for the model are appended to a
 *     tool result, and a turn that ends without an answer gets one short line in the assistant's place.
 */
import { DEFAULT_CONTEXT, ProviderError } from '../contracts';
import type {
  Agent,
  AgentDeps,
  AgentEvent,
  AgentStatus,
  ChangedFile,
  ChatMessage,
  ContextOptions,
  ContextReport,
  FinishReason,
  PermissionDecision,
  PermissionMode,
  PickResult,
  RouteInfo,
  RouteRef,
  SessionData,
  ToolCall,
  ToolDisplay,
  ToolKind,
  ToolResult,
  ToolSpec,
  TranscriptItem,
  Usage,
  WsPath,
} from '../contracts';
import { estimateTokens, messageTokens, truncateMiddle } from '../engine';
import { clip, readArgs, stableJson, str } from './args';
import { Checkpoints } from './checkpoints';
import { runCommand, parseCommand, type CommandHost } from './commands';
import { Context, type AssembleInput, type FitHooks } from './context';
import { DENIED_RESULT, NOT_APPROVED, PLAN_RESULT, Permissions, SKIPPED_RESULT } from './permissions';
import { INIT_PROMPT, SUMMARY_ACK, SUMMARY_HEAD } from './prompts';
import {
  MARK_FAILED,
  MARK_INTERRUPTED,
  MARK_PAUSED,
  MARK_STOPPED,
  STOPPED_RESULT,
  fingerprint,
  newSession,
  readExtra,
  rebuildMessages,
  repairSession,
  sessionTitle,
  type CallMeta,
  type StoredSession,
} from './session';
import { findTool, specsOf, toolsFor, type Args, type ReadWorkspace, type Tool, type ToolContext, type ToolFiles, type ToolOutcome } from './tools';
import { todoLines } from './tools/todo_write';
import { messageOf } from './tools/util';

const DEFAULT_STEPS = 40;
/** the same call this many times in a row gets a note; past it the call is not run again */
const REPEAT_NOTE = 3;
/** the same call this many times in a row ends the turn */
const REPEAT_STOP = 6;
/** while every route rests, look again this often: a key added meanwhile should be used at once */
const POLL_MS = 5000;
const FLUSH_MS = 50;
/** how long a turn waits for the model the user pinned before it lets another one answer */
const PIN_PATIENCE_MS = 120_000;
const STOP = Symbol('stop');

const NO_SHELL = 'There is no shell in this project, so commands cannot be run. Use check_page to test a web page and run_script to run a JavaScript file.';
const READ_ONLY = 'This project is read-only, so its files cannot be changed. Tell the user what you would change instead.';

class NotApproved extends Error {}

type Pending = { kind: 'call'; call: ToolCall } | { kind: 'bad'; id: string; name: string; raw: string; error: string };

/** A tool call made ready to run: the right tool, its arguments read, or the reason it cannot run. */
interface Prepared {
  /** as it is written into the history: a unique id, the tool's real name, the arguments under their real names */
  call: ToolCall;
  tool?: Tool;
  args?: Args;
  kind: ToolKind;
  title: string;
  error?: string;
  /** two calls with the same signature are the same call */
  sig: string;
}

interface Finished {
  content: string;
  isError: boolean;
  denied: boolean;
}

interface Reply {
  text: string;
  pending: Pending[];
  finish: FinishReason;
}

type EndReason = 'done' | 'stopped' | 'error' | 'max_steps';
type Outcome = { kind: 'reply'; reply: Reply } | { kind: 'end'; reason: 'stopped' | 'error' };

interface Built {
  messages: ChatMessage[];
  specs: ToolSpec[];
  tokens: number;
  stopped?: boolean;
}

/** One kind of model call: the turn's own, or the one that writes a summary. */
interface CallPlan {
  /** size of the request as it stands, for choosing a route */
  size(route: RouteInfo | undefined): number;
  /** the request for the route that will answer; may compact the conversation to make it fit */
  build(route: RouteInfo): Promise<Built>;
  /** shown in the transcript as the assistant's reply */
  visible: boolean;
  /** when nothing can answer, say nothing: the caller has another way */
  quiet?: boolean;
  maxOutput?: number;
}

interface Turn {
  abort: AbortController;
  /** settles when the turn is stopped */
  stopped: Promise<typeof STOP>;
  /** model replies so far */
  steps: number;
  /** routes not to use again in this turn */
  excluded: Set<string>;
  badRequests: number;
  contextErrors: Map<string, number>;
  /** failures of a route that did not make it rest */
  quickFails: Map<string, number>;
  oddErrors: number;
  lastSig: string | null;
  streak: number;
  fails: Map<string, number>;
  looping: boolean;
  /** what stands in for the answer when the turn ends without one */
  marker: string;
  forceCompact: { focus?: string } | null;
  trimNoted: boolean;
  /** a failure notice that still has to say what happened next */
  switched: { id: string; text: string; from: string } | null;
  failedOver: boolean;
  lastFailure: string;
  pinNoted: boolean;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal.addEventListener('abort', done);
  });
}

function span(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

/**
 * How long a reply may be. Reasoning counts against it, so it is never small. The second try after an empty reply
 * asks for more, as far as the model's window leaves room beside the request.
 */
export function outputTokens(route: RouteInfo, boosted: boolean, requestTokens: number): number {
  const known = route.maxOutput > 0 ? route.maxOutput : 0;
  let out = known > 0 ? Math.min(known, 8192) : 8192;
  if (route.context > 0) out = Math.min(out, Math.max(1024, Math.floor(route.context / 4)));
  if (!boosted) return out;
  let more = Math.max(out, Math.min(known > 0 ? known : 16384, Math.max(out * 2, 16384)));
  if (route.context > 0) more = Math.min(more, Math.max(out, route.context - requestTokens - 512));
  return more;
}

const tokensOf = (messages: ChatMessage[]): number => messages.reduce((sum, m) => sum + messageTokens(m), 0);

class AgentCore implements Agent {
  readonly data: StoredSession;
  private readonly deps: AgentDeps;
  private readonly now: () => number;
  private readonly listeners = new Set<(e: AgentEvent) => void>();
  /** what finished tool calls did, by call id */
  private readonly calls: Map<string, CallMeta>;
  /** fingerprint of each file as the model last saw it */
  private readonly seen: Map<WsPath, string>;
  private readonly usedIds = new Set<string>();
  private readonly lostNoted = new Set<WsPath>();
  private readonly checkpoints: Checkpoints;
  private readonly ctx: Context;
  private readonly permissions: Permissions;
  private readonly readWs: ReadWorkspace;
  private status: AgentStatus = 'idle';
  private turn: Turn | null = null;
  /** key of the route in use */
  private current: string | undefined;
  private seq = 0;
  /** messages sent while a turn was running */
  private queue: string[] = [];
  /** things the model has to be told with the next user message */
  private notes: string[] = [];
  /** ids of the tool rows that begin a reply, so the messages can be built again from the transcript exactly */
  private readonly replyStarts: Set<string>;
  private saving: Promise<void> = Promise.resolve();
  private saveFailed = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlush = 0;
  /** settles when nothing is running */
  private idle: Promise<void> = Promise.resolve();

  constructor(deps: AgentDeps, saved?: SessionData) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.data = saved ? (saved as StoredSession) : newSession(deps.workspace.id, this.now());
    if (saved) repairSession(this.data);
    const extra = readExtra(this.data.extra);

    for (const item of this.data.transcript) {
      const m = /^[a-z]+(\d+)$/.exec(item.id);
      if (m) this.seq = Math.max(this.seq, Number(m[1]));
    }
    const live = new Set<string>();
    for (const m of this.data.messages) {
      if (m.role !== 'assistant') continue;
      for (const c of m.toolCalls ?? []) {
        this.usedIds.add(c.id);
        live.add(c.id);
      }
    }
    this.calls = new Map(extra.calls.filter(([id]) => live.has(id)));
    this.seen = new Map(extra.seen);
    this.replyStarts = new Set(extra.starts ?? []);

    const ws = deps.workspace;
    this.readWs = {
      name: ws.name,
      kind: ws.kind,
      get caps() {
        return ws.caps;
      },
      list: (dir) => ws.list(dir),
      tree: (opts) => ws.tree(opts),
      stat: (path) => ws.stat(path),
      readText: (path) => ws.readText(path),
      readBytes: (path) => ws.readBytes(path),
    };
    this.checkpoints = new Checkpoints({ workspace: ws, lost: (path) => this.lost(path) }, extra);
    this.ctx = new Context(
      { workspace: ws, data: this.data, calls: this.calls, markSeen: (path, text) => void this.seen.set(path, fingerprint(text)) },
      deps.context ?? DEFAULT_CONTEXT,
    );
    this.permissions = new Permissions(
      () => this.data.mode,
      (request) => this.emit({ type: 'permission', request }),
    );
  }

  /* ───────── events, transcript, saving ───────── */

  on(listener: (e: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private emit(e: AgentEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(e);
      } catch {
        // A listener that throws must not break the turn.
      }
    }
  }

  private setStatus(status: AgentStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit({ type: 'status', status });
  }

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}${this.seq}`;
  }

  /** Sends the transcript to the listeners now. Rows are replaced, never changed in place, so each emit is a fresh list. */
  private flush(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.lastFlush = Date.now();
    this.emit({ type: 'transcript', items: this.data.transcript.slice() });
  }

  /** Sends the transcript at most every 50 ms, for text that streams in. */
  private flushSoon(): void {
    if (this.flushTimer !== null) return;
    const wait = FLUSH_MS - (Date.now() - this.lastFlush);
    if (wait <= 0) {
      this.flush();
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, wait);
  }

  private push(item: TranscriptItem): void {
    this.data.transcript.push(item);
    this.flush();
  }

  /** Replaces the row with this id, or adds it. Does not emit. */
  private put(item: TranscriptItem): void {
    const index = this.data.transcript.findIndex((t) => t.id === item.id);
    if (index >= 0) this.data.transcript[index] = item;
    else this.data.transcript.push(item);
  }

  private drop(id: string): void {
    const index = this.data.transcript.findIndex((t) => t.id === id);
    if (index >= 0) this.data.transcript.splice(index, 1);
  }

  private notice(level: 'info' | 'warn' | 'error', text: string): string {
    const id = this.id('n');
    this.push({ kind: 'notice', id, level, text });
    return id;
  }

  private emitContext(): void {
    this.emit({ type: 'context', report: this.context() });
  }

  /** Saves the conversation. Saves run one after another, and a failed one never breaks the turn. */
  private persist(): Promise<void> {
    this.saving = this.saving.then(async () => {
      this.data.updated = this.now();
      this.data.extra = { v: 1, ...this.checkpoints.save(), calls: [...this.calls], seen: [...this.seen], starts: [...this.replyStarts] };
      try {
        await this.deps.save(this.data);
      } catch {
        if (this.saveFailed) return;
        this.saveFailed = true;
        this.notice('warn', 'This conversation could not be saved in the browser, so it will be gone when the page closes. Check that site storage is allowed and not full.');
      }
    });
    return this.saving;
  }

  /* ───────── files ───────── */

  private lost(path: WsPath): void {
    if (this.lostNoted.has(path)) return;
    this.lostNoted.add(path);
    this.notice('warn', `${path} is too large to checkpoint, or is not a text file. The change to it cannot be undone from here.`);
  }

  private filesChanged(paths: WsPath[]): void {
    this.ctx.touched(paths);
    this.emit({ type: 'files_changed', paths });
  }

  /** The file operations one tool call gets. `approved` is asked at the moment of each change. */
  private files(approved: () => boolean): ToolFiles {
    const ws = this.deps.workspace;
    const gate = (): void => {
      if (!approved()) throw new NotApproved();
    };
    return {
      write: async (path, content) => {
        gate();
        await this.checkpoints.capture(path);
        await ws.writeText(path, content);
        this.checkpoints.commit(path, content);
        this.seen.set(path, fingerprint(content));
        this.filesChanged([path]);
      },
      remove: async (path) => {
        gate();
        await this.checkpoints.capture(path);
        await ws.remove(path);
        this.checkpoints.commit(path, null);
        this.seen.delete(path);
        this.filesChanged([path]);
      },
      rename: async (from, to) => {
        gate();
        let text: string | null = null;
        try {
          text = await ws.readText(from);
        } catch {
          text = null;
        }
        // Only when the file itself can be kept: otherwise a rewind would remove the new path and have nothing to
        // put back at the old one.
        const kept = text !== null && (await this.checkpoints.capture(from));
        if (kept) await this.checkpoints.capture(to);
        else this.lost(from);
        await ws.rename(from, to);
        if (kept && text !== null) {
          this.checkpoints.commit(from, null);
          this.checkpoints.commit(to, text);
        }
        const mark = this.seen.get(from);
        this.seen.delete(from);
        if (mark !== undefined) this.seen.set(to, mark);
        this.filesChanged([from, to]);
      },
      seen: (path) => this.seen.has(path),
      changedSince: (path, content) => this.seen.get(path) !== fingerprint(content),
      markSeen: (path, content) => void this.seen.set(path, fingerprint(content)),
    };
  }

  /* ───────── routes and the request ───────── */

  private usable(turn: Turn | null = this.turn): RouteInfo[] {
    const excluded = turn?.excluded;
    return this.deps.hub.routes().filter((r) => r.ready && !excluded?.has(r.key));
  }

  /** The route the user pinned, else the one in use. */
  private preferred(usable: RouteInfo[]): RouteInfo | undefined {
    const pinned = this.data.pinned;
    return (pinned ? usable.find((r) => r.key === pinned) : undefined) ?? (this.current ? usable.find((r) => r.key === this.current) : undefined);
  }

  private input(route: RouteInfo | undefined): AssembleInput {
    return {
      route,
      mode: this.data.mode,
      specs: specsOf(toolsFor(this.deps.workspace, this.data.mode)),
      toolMode: route ? this.deps.hub.toolMode(route) : 'native',
    };
  }

  context(): ContextReport {
    const usable = this.usable();
    return this.ctx.assemble(this.input(this.preferred(usable) ?? usable[0])).report;
  }

  private hooks(): FitHooks {
    return {
      ask: async (build) => {
        const turn = this.turn;
        if (!turn) return { text: null, stopped: true };
        // The summary keeps its own record of failures. A route that cannot write a summary may still answer the
        // turn, and a turn must not end because a summary could not be written.
        const side: Turn = {
          ...turn,
          excluded: new Set(turn.excluded),
          contextErrors: new Map(),
          quickFails: new Map(),
          badRequests: 0,
          oddErrors: 0,
          switched: null,
        };
        const out = await this.runModel(
          {
            visible: false,
            quiet: true,
            maxOutput: 4096,
            size: (route) => tokensOf(build(this.ctx.budget(route))),
            build: async (route) => {
              const messages = build(this.ctx.budget(route));
              return { messages, specs: [], tokens: tokensOf(messages) };
            },
          },
          side,
        );
        return out.kind === 'reply' ? { text: out.reply.text, stopped: false } : { text: null, stopped: out.reason === 'stopped' };
      },
      fallback: (older) => this.plainSummary(older),
      summarized: async (cut, offset, summary) => {
        this.checkpoints.shift(cut, offset);
        this.push({ kind: 'summary', id: this.id('s'), text: summary });
        this.emitContext();
        await this.persist();
      },
      trimmed: () => {
        const turn = this.turn;
        if (!turn || turn.trimNoted) return;
        turn.trimNoted = true;
        this.notice('info', 'Some very long messages were cut to fit this model.');
      },
    };
  }

  /** A record of the removed messages made without a model, for when none could write a summary. */
  private plainSummary(older: ChatMessage[]): string {
    const lines = ['(No model was free to write a summary. This is a plain record of what was removed.)'];
    const asks: string[] = [];
    for (const m of older) {
      if (m.role !== 'user') continue;
      if (m.content.startsWith(SUMMARY_HEAD)) lines.push(truncateMiddle(m.content.slice(SUMMARY_HEAD.length).trim(), 600));
      else asks.push(clip(m.content.trim().split('\n')[0] ?? '', 200));
    }
    if (asks.length > 0) lines.push('The user asked, in order:', ...asks.slice(-12).map((a, i) => `${i + 1}. ${a}`));
    const changed = this.checkpoints.changes().map((c) => `${c.path} (${c.status})`);
    if (changed.length > 0) lines.push(`Files changed so far: ${changed.slice(0, 40).join(', ')}`);
    if (this.data.todos.length > 0) lines.push('Todo list:', todoLines(this.data.todos));
    return lines.join('\n');
  }

  private mainPlan(): CallPlan {
    return {
      visible: true,
      size: (route) => this.ctx.assemble(this.input(route)).report.used,
      build: async (route) => {
        const turn = this.turn;
        const force = turn?.forceCompact ?? undefined;
        if (turn) turn.forceCompact = null;
        const { assembled, stopped } = await this.ctx.fit(this.input(route), this.hooks(), { midTurn: true, ...(force ? { force } : {}) });
        return { messages: assembled.messages, specs: assembled.specs, tokens: assembled.report.used, stopped };
      },
    };
  }

  /* ───────── one model call ───────── */

  private newTurn(): Turn {
    const abort = new AbortController();
    const stopped = new Promise<typeof STOP>((resolve) => abort.signal.addEventListener('abort', () => resolve(STOP), { once: true }));
    return {
      abort,
      stopped,
      steps: 0,
      excluded: new Set(),
      badRequests: 0,
      contextErrors: new Map(),
      quickFails: new Map(),
      oddErrors: 0,
      lastSig: null,
      streak: 0,
      fails: new Map(),
      looping: false,
      marker: MARK_FAILED,
      forceCompact: null,
      trimNoted: false,
      switched: null,
      failedOver: false,
      lastFailure: '',
      pinNoted: false,
    };
  }

  /** Finishes a failure notice with what happened next. */
  private settleSwitch(turn: Turn, next: (from: string) => string): void {
    if (!turn.switched) return;
    const { id, text, from } = turn.switched;
    turn.switched = null;
    this.put({ kind: 'notice', id, level: 'warn', text: `${text} ${next(from)}` });
    this.flush();
  }

  /**
   * Chooses the route and builds the request for it. Waits here, for as long as it takes, when every route is
   * resting. Ends the turn only when nothing is set up that could answer.
   */
  private async prepare(plan: CallPlan, turn: Turn): Promise<{ route: RouteInfo; built: Built } | { end: 'stopped' | 'error' }> {
    const signal = turn.abort.signal;
    const hub = this.deps.hub;
    let announcedUntil = 0;
    for (;;) {
      if (signal.aborted) return { end: 'stopped' };
      const usable = this.usable(turn);
      const size = plan.size(this.preferred(usable) ?? usable[0]);
      /** the size the request will have once it is fitted to this route */
      const fitted = (route: RouteInfo): number => Math.min(size, this.ctx.limit(this.ctx.budget(route)));
      const current = this.current ? usable.find((r) => r.key === this.current) : undefined;

      const choose = (pinned: string | undefined): PickResult => {
        const need = (inputTokens: number): Parameters<typeof hub.pick>[0] => ({
          inputTokens,
          ...(pinned ? { pinned } : {}),
          ...(this.current ? { current: this.current } : {}),
          exclude: [...turn.excluded],
        });
        // Ask with the size the request will have after fitting, so the model in use is not dropped for a
        // conversation that only needs compacting. With no model in use yet, the best one is the likely answer.
        const likely = (pinned ? usable.find((r) => r.key === pinned) : undefined) ?? current ?? usable[0];
        let ask = likely ? fitted(likely) : size;
        let result = hub.pick(need(ask));
        if (result.kind === 'none' && usable.length > 0) {
          // Too long for every model as it stands. It will be compacted for the one with the most room.
          const roomiest = usable.reduce((a, b) => (this.ctx.budget(b) > this.ctx.budget(a) ? b : a));
          ask = fitted(roomiest);
          result = hub.pick(need(ask));
        }
        if (result.kind === 'wait' && fitted(result.route) < ask) result = hub.pick(need(fitted(result.route)));
        return result;
      };

      const pinned = this.data.pinned ?? undefined;
      let pick = choose(pinned);
      if (pick.kind === 'wait' && pinned !== undefined && pick.route.key === pinned && pick.waitMs > PIN_PATIENCE_MS) {
        // The model the user chose rests for a long time. Waiting for it would stall the task, so another one
        // answers until it is back.
        const other = choose(undefined);
        if (other.kind === 'go' || (other.kind === 'wait' && other.waitMs < pick.waitMs)) {
          if (other.kind === 'go' && !turn.switched && !turn.pinNoted) {
            turn.pinNoted = true;
            this.notice('info', `${pick.route.providerName}: ${pick.route.modelName} is resting for ${span(pick.waitMs)}. Another model answers until it is back.`);
          }
          pick = other;
        }
      }

      if (pick.kind === 'none') {
        const anyReady = hub.routes().some((r) => r.ready);
        const text =
          anyReady && turn.excluded.size > 0
            ? `Every model that is set up failed on this request, so I stopped. ${turn.lastFailure} Try again in a moment, or add another free key in Settings.`.replace(/\s+/g, ' ')
            : pick.reason;
        turn.switched = null;
        if (!plan.quiet) this.notice('error', text);
        return { end: 'error' };
      }
      if (pick.kind === 'wait') {
        this.settleSwitch(turn, () => 'Waiting for the next free model.');
        this.setStatus('waiting');
        const until = this.now() + pick.waitMs;
        if (Math.abs(until - announcedUntil) > 1500) {
          announcedUntil = until;
          this.emit({ type: 'wait', untilMs: until, reason: `Every free model is resting. ${pick.route.providerName} is back first.` });
        }
        await sleep(Math.min(pick.waitMs, POLL_MS), signal);
        continue;
      }

      const built = await plan.build(pick.route);
      if (built.stopped || signal.aborted) return { end: 'stopped' };
      return { route: pick.route, built };
    }
  }

  /** Records a failed request and says in plain words what happened. Returns 'error' when the turn has to end. */
  private failed(route: RouteInfo, err: unknown, turn: Turn): 'error' | null {
    const ref: RouteRef = { provider: route.provider, model: route.model };
    const provider = route.providerName;
    let exclude = false;
    let text: string;

    if (!(err instanceof ProviderError)) {
      // Not a provider's answer at all: something broke on the way. Rest the route and try another.
      this.deps.hub.reportFailure(ref, new ProviderError('server', ref, { message: messageOf(err) }));
      turn.oddErrors += 1;
      text = `The request to ${provider} failed (${clip(messageOf(err), 120)}).`;
      turn.lastFailure = text;
      if (turn.oddErrors >= 3) {
        this.notice('error', `${text} That was the third failure of this kind in a row, so I stopped.`);
        return 'error';
      }
      turn.excluded.add(route.key);
      turn.switched = { id: this.notice('warn', text), text, from: route.key };
      turn.failedOver = true;
      return null;
    }

    const cooldown = this.deps.hub.reportFailure(ref, err);
    switch (err.cls) {
      case 'rate_short':
        text = cooldown > 0 ? `${provider} is rate-limited for ${span(cooldown)}.` : `${provider} is rate-limited.`;
        break;
      case 'rate_long':
        text = cooldown > 0 ? `${provider} has no free requests left for now. It is back in ${span(cooldown)}.` : `${provider} has no free requests left for now.`;
        break;
      case 'auth':
        text = `${provider} did not accept the key. Check it in Settings.`;
        break;
      case 'payment':
        text = `${provider} asks for payment to use ${route.modelName}.`;
        break;
      case 'model_gone':
        text = 'That model is not available any more.';
        break;
      case 'overloaded':
        text = `${provider} is overloaded right now.`;
        break;
      case 'server':
        text = `${provider} had a server error.`;
        break;
      case 'network':
        text = `${provider} could not be reached.`;
        break;
      case 'filtered':
        // Asking the same route again would be filtered again.
        exclude = true;
        text = `${provider} blocked the reply with its content filter.`;
        break;
      case 'context': {
        const times = (turn.contextErrors.get(route.key) ?? 0) + 1;
        turn.contextErrors.set(route.key, times);
        this.ctx.shrink(route);
        exclude = times >= 2;
        text = exclude ? `The conversation is still too long for ${route.modelName}.` : `The conversation is too long for ${route.modelName}. Making it shorter.`;
        break;
      }
      case 'bad_request': {
        turn.badRequests += 1;
        exclude = true;
        text = `${provider} rejected the request.`;
        if (turn.badRequests >= 3) {
          const detail = err.detail ? ` The last answer was: ${clip(err.detail, 200)}` : '';
          this.notice('error', `Three requests in a row were rejected, so I stopped.${detail} Try another model, or start a new conversation.`);
          return 'error';
        }
        break;
      }
      default:
        text = `${provider} failed.`;
    }
    if (err.cls !== 'bad_request') turn.badRequests = 0;
    if (err.cls !== 'context') turn.contextErrors.delete(route.key);
    // A route that is free again at once would be asked again at once. Twice is enough.
    if (!exclude && cooldown <= 0 && err.cls !== 'context') {
      const times = (turn.quickFails.get(route.key) ?? 0) + 1;
      turn.quickFails.set(route.key, times);
      exclude = times >= 2;
    }
    if (exclude) turn.excluded.add(route.key);
    turn.lastFailure = text;
    turn.switched = { id: this.notice('warn', text), text, from: route.key };
    turn.failedOver = true;
    return null;
  }

  /** One reply from a model, from whichever route gives one. `turn` holds what has failed so far. */
  private async runModel(plan: CallPlan, turn: Turn): Promise<Outcome> {
    const signal = turn.abort.signal;
    const hub = this.deps.hub;
    let boosted = false;

    for (;;) {
      if (signal.aborted) return { kind: 'end', reason: 'stopped' };
      const ready = await this.prepare(plan, turn);
      if ('end' in ready) return { kind: 'end', reason: ready.end };
      const { route, built } = ready;
      const ref: RouteRef = { provider: route.provider, model: route.model };

      this.settleSwitch(turn, (from) => (route.key === from ? 'Trying again.' : `Switched to ${route.providerName}: ${route.modelName}.`));
      if (route.key !== this.current) {
        this.current = route.key;
        this.emit({ type: 'route', route: ref, reason: turn.failedOver ? 'failover' : this.data.pinned === route.key ? 'user' : 'start' });
      }
      turn.failedOver = false;
      this.setStatus('thinking');

      let text = '';
      let reasoning = '';
      let finish: FinishReason = 'unknown';
      let usage: Usage | null = null;
      let item: string | null = null;
      const pending: Pending[] = [];
      const time = this.now();
      const show = (streaming: boolean): void => {
        if (!plan.visible) return;
        if (item === null) item = this.id('a');
        this.put({ kind: 'assistant', id: item, text, reasoning, route: ref, streaming, time });
      };
      const discard = (): void => {
        if (item === null) return;
        this.drop(item);
        item = null;
        this.flush();
      };
      const stoppedHere = (): Outcome => {
        // What the user already read stays, and the model keeps it as its own unfinished answer.
        if (item !== null && text.trim() !== '') {
          show(false);
          this.flush();
          this.data.messages.push({ role: 'assistant', content: text });
        } else if (item !== null && reasoning.trim() !== '') {
          show(false);
          this.flush();
        } else {
          discard();
        }
        return { kind: 'end', reason: 'stopped' };
      };

      try {
        const stream = hub.client.stream({
          route: ref,
          messages: built.messages,
          ...(built.specs.length > 0 ? { tools: built.specs } : {}),
          toolMode: hub.toolMode(ref),
          maxOutputTokens: boosted ? outputTokens(route, true, built.tokens) : (plan.maxOutput ?? outputTokens(route, false, built.tokens)),
          signal,
        });
        for await (const ev of stream) {
          if (ev.type === 'text' || ev.type === 'reasoning') {
            if (ev.type === 'text') text += ev.delta;
            else reasoning += ev.delta;
            if (plan.visible) {
              show(true);
              this.setStatus('streaming');
              this.flushSoon();
            }
          } else if (ev.type === 'tool_call') pending.push({ kind: 'call', call: ev.call });
          else if (ev.type === 'tool_call_error') pending.push({ kind: 'bad', id: ev.id, name: ev.name, raw: ev.raw, error: ev.error });
          else if (ev.type === 'usage') usage = ev.usage;
          else if (ev.type === 'done') finish = ev.finish;
        }
      } catch (err) {
        if (signal.aborted || (err instanceof ProviderError && err.cls === 'aborted')) return stoppedHere();
        discard();
        const end = this.failed(route, err, turn);
        if (end) return { kind: 'end', reason: end };
        boosted = false;
        continue;
      }
      if (signal.aborted) return stoppedHere();

      const counted: Usage = usage ?? {
        input: built.tokens,
        output: estimateTokens(text) + estimateTokens(reasoning) + pending.reduce((n, p) => n + estimateTokens(p.kind === 'call' ? JSON.stringify(p.call.args) : p.raw), 0),
      };
      hub.reportSuccess(ref, counted);
      this.data.totals = { input: this.data.totals.input + counted.input, output: this.data.totals.output + counted.output };
      this.emit({ type: 'usage', route: ref, usage: counted });
      turn.badRequests = 0;
      turn.oddErrors = 0;
      turn.contextErrors.delete(route.key);
      turn.quickFails.delete(route.key);

      if (text.trim() === '' && pending.length === 0) {
        // Nothing usable came back. Reasoning that used up the whole reply is the usual cause, so ask for more once.
        discard();
        if (!boosted) {
          boosted = true;
          continue;
        }
        boosted = false;
        turn.excluded.add(route.key);
        const said = `${route.providerName} gave an empty reply twice.`;
        turn.lastFailure = said;
        turn.switched = { id: this.notice('warn', said), text: said, from: route.key };
        turn.failedOver = true;
        continue;
      }

      if (item !== null) {
        show(false);
        this.flush();
      }
      return { kind: 'reply', reply: { text, pending, finish } };
    }
  }

  /* ───────── a turn ───────── */

  async send(text: string): Promise<void> {
    const trimmed = text.trim();
    if (trimmed === '') return;
    const command = parseCommand(trimmed);
    if (command) {
      await runCommand(this.commandHost(), command);
      return;
    }
    if (this.turn) {
      this.queue.push(text);
      this.notice('info', `Queued: "${clip(trimmed.split('\n')[0] ?? '', 60)}" will be sent when the current task is finished.`);
      return;
    }
    await this.start(text, text);
  }

  /** Runs a turn, then the turns of the messages that were queued meanwhile. */
  private start(text: string, shown: string): Promise<void> {
    const run = (async (): Promise<void> => {
      let next: { text: string; shown: string } | undefined = { text, shown };
      while (next) {
        const reason = await this.turnOnce(next.text, next.shown);
        const queued = reason === 'stopped' ? undefined : this.queue.shift();
        next = queued === undefined ? undefined : { text: queued, shown: queued };
      }
    })();
    this.idle = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Never leaves the history ending on a user message or a tool result. */
  private seal(marker: string): void {
    const last = this.data.messages[this.data.messages.length - 1];
    if (last && last.role !== 'assistant') this.data.messages.push({ role: 'assistant', content: marker });
  }

  private async turnOnce(text: string, shown: string): Promise<EndReason> {
    const turn = (this.turn = this.newTurn());
    let reason: EndReason = 'error';
    try {
      // "/init" as a title would say nothing in the list of conversations.
      if (this.data.title === '') this.data.title = sessionTitle(shown === '/init' ? 'Write AGENTS.md' : shown);
      this.seal(MARK_INTERRUPTED);
      const item: TranscriptItem = { kind: 'user', id: this.id('u'), text: shown, time: this.now() };
      this.checkpoints.beginTurn(item.id, this.data.messages.length, this.data.todos, this.seen);
      this.push(item);
      this.setStatus('thinking');

      await this.ctx.refresh();
      const usable = this.usable();
      const attached = await this.ctx.attach(text, this.ctx.budget(this.preferred(usable) ?? usable[0]));
      const told = this.notes.length > 0 ? `[Note from the app: ${this.notes.join(' ')}]\n\n` : '';
      this.notes = [];
      this.data.messages.push({ role: 'user', content: told + attached.content });
      this.emitContext();
      await this.persist();

      reason = await this.loop(turn);
    } catch (err) {
      // A bug in here must not leave the agent stuck on "thinking".
      this.notice('error', `Something went wrong inside the app, so this turn was stopped: ${clip(messageOf(err), 200)}`);
      reason = 'error';
    } finally {
      this.seal(turn.marker);
      this.data.transcript = this.data.transcript.map((t): TranscriptItem => {
        if (t.kind === 'assistant' && t.streaming) return { ...t, streaming: false };
        if (t.kind === 'tool' && t.status === 'running') return { ...t, status: 'denied', result: { content: STOPPED_RESULT, isError: true } };
        return t;
      });
      this.checkpoints.endTurn();
      this.turn = null;
      this.permissions.cancel();
      this.flush();
      this.setStatus('idle');
      this.emit({ type: 'turn_end', reason });
      this.emitContext();
      await this.persist();
    }
    return reason;
  }

  private async loop(turn: Turn): Promise<EndReason> {
    const max = Math.max(1, Math.floor(this.deps.maxSteps ?? DEFAULT_STEPS));
    for (;;) {
      if (turn.abort.signal.aborted) {
        turn.marker = MARK_STOPPED;
        return 'stopped';
      }
      if (turn.steps >= max) {
        turn.marker = MARK_PAUSED;
        this.notice('info', `I paused after ${max} steps so you can check the work so far. Type "continue" and I will carry on.`);
        return 'max_steps';
      }

      const out = await this.runModel(this.mainPlan(), turn);
      if (out.kind === 'end') {
        turn.marker = out.reason === 'stopped' ? MARK_STOPPED : MARK_FAILED;
        return out.reason;
      }
      turn.steps += 1;
      const { text, pending, finish } = out.reply;
      const prepared = pending.map((p) => this.prepareCall(p));
      this.data.messages.push({ role: 'assistant', content: text, ...(prepared.length > 0 ? { toolCalls: prepared.map((p) => p.call) } : {}) });
      await this.persist();

      if (prepared.length === 0) {
        if (finish === 'length') this.notice('info', 'The reply was cut off by the length limit of the model. Type "continue" to let it carry on.');
        return 'done';
      }

      await this.runBatch(prepared, turn);
      this.emitContext();
      await this.persist();
      if (turn.abort.signal.aborted) {
        turn.marker = MARK_STOPPED;
        return 'stopped';
      }
      if (turn.looping) {
        turn.marker = MARK_FAILED;
        this.notice('error', 'The model kept repeating the same step, so I stopped. Try saying it another way, or pick another model.');
        return 'error';
      }
    }
  }

  /* ───────── tools ───────── */

  private callId(given: string): string {
    const base = given.trim() === '' ? 'call' : given.trim();
    let id = base;
    for (let n = 2; this.usedIds.has(id); n++) id = `${base}_${n}`;
    this.usedIds.add(id);
    return id;
  }

  /** Finds the tool a call means and reads its arguments. What cannot run is given the sentence the model will read. */
  private prepareCall(p: Pending): Prepared {
    const ws = this.deps.workspace;
    const offered = toolsFor(ws, this.data.mode);
    const rawName = p.kind === 'call' ? p.call.name : p.name;
    const tool = findTool(rawName);
    const id = this.callId(p.kind === 'call' ? p.call.id : p.id);

    if (p.kind === 'bad') {
      const name = tool?.spec.name ?? rawName;
      return {
        call: { id, name, args: {} },
        ...(tool ? { tool } : {}),
        kind: tool?.kind ?? 'meta',
        title: `${name}: the arguments could not be read`,
        sig: `!${name}\u0000${p.raw}`,
        error: `The call to ${name} was not run. ${p.error}\nWhat was received: ${clip(p.raw, 600)}\nSend the call again with the arguments as one JSON object.${tool ? ` Example: ${tool.example}` : ''}`,
      };
    }
    const sent = p.call.args;
    if (!tool) {
      return {
        call: { id, name: rawName, args: sent },
        kind: 'meta',
        title: `Unknown tool ${clip(rawName, 40)}`,
        sig: `?${rawName}\u0000${stableJson(sent)}`,
        error: `There is no tool called "${clip(rawName, 60)}". The tools are: ${offered.map((t) => t.spec.name).join(', ')}. Call one of them by its exact name.`,
      };
    }
    const name = tool.spec.name;
    const read = readArgs(name, tool.params, tool.example, sent);
    const args = read.ok ? read.args : undefined;
    const base = {
      call: { id, name, args: args ?? sent },
      tool,
      kind: tool.kind,
      title: tool.title(args ?? {}),
      sig: `${name}\u0000${stableJson(args ?? sent)}`,
    };
    if (!offered.includes(tool)) {
      const available = tool.available ? tool.available(ws) : true;
      return { ...base, error: !available ? (tool.kind === 'exec' ? NO_SHELL : READ_ONLY) : PLAN_RESULT(name) };
    }
    if (!read.ok) return { ...base, error: read.error };
    return { ...base, args: read.args };
  }

  /** Runs the tool calls of one reply in order, and gives every one of them a result. */
  private async runBatch(prepared: Prepared[], turn: Turn): Promise<void> {
    const report = this.context();
    const each = this.ctx.toolBudget(report.budget, this.ctx.fixed(report));
    // One reply may not fill the request by itself, however many calls it makes.
    let left = Math.max(each, Math.floor(report.budget / 4));
    let denied = false;

    let first = true;
    for (const p of prepared) {
      const rowId = this.id('t');
      if (first) this.replyStarts.add(rowId);
      first = false;
      let done: Finished;
      if (turn.abort.signal.aborted) done = this.skipCall(p, STOPPED_RESULT, rowId);
      else if (denied) done = this.skipCall(p, SKIPPED_RESULT, rowId);
      else done = await this.runCall(p, turn, Math.max(300, Math.min(each, left)), rowId);
      if (done.denied) denied = true;
      left -= estimateTokens(done.content);
      this.data.messages.push({ role: 'tool', callId: p.call.id, name: p.call.name, content: done.content, ...(done.isError ? { isError: true } : {}) });
      await this.persist();
    }
  }

  private skipCall(p: Prepared, why: string, rowId: string): Finished {
    this.push({ kind: 'tool', id: rowId, call: p.call, toolKind: p.kind, title: p.title, status: 'denied', result: { content: why, isError: true } });
    return { content: why, isError: true, denied: false };
  }

  private async runCall(p: Prepared, turn: Turn, budget: number, itemId: string): Promise<Finished> {
    const signal = turn.abort.signal;
    /** when the tool itself started; stays null for a call that never ran */
    let started: number | null = null;
    const row = { kind: 'tool' as const, id: itemId, call: p.call, toolKind: p.kind, title: p.title };
    this.push({ ...row, status: 'running' });
    this.setStatus('tool');

    turn.streak = p.sig === turn.lastSig ? turn.streak + 1 : 1;
    turn.lastSig = p.sig;

    const finish = (status: 'done' | 'error' | 'denied', outcome: ToolOutcome, denied = false): Finished => {
      let content = truncateMiddle(outcome.content, budget);
      const isError = outcome.isError === true;
      if (isError && status !== 'denied') {
        const times = (turn.fails.get(p.sig) ?? 0) + 1;
        turn.fails.set(p.sig, times);
        if (times >= REPEAT_NOTE && turn.streak < REPEAT_NOTE) {
          content += `\n\n[Note from the app: this exact call has now failed ${times} times. Do not send it again unchanged. Read the error above and change the call, or try another way.]`;
        }
      }
      if (turn.streak === REPEAT_NOTE && status !== 'denied') {
        content += `\n\n[Note from the app: you have made this exact call ${REPEAT_NOTE} times in a row and the result does not change. Do not make it again. Use what you have, or change your approach.]`;
      }
      const result: ToolResult = { content, ...(isError ? { isError: true } : {}), ...(outcome.display ? { display: outcome.display } : {}) };
      // `ms` is how long the tool ran. Time spent waiting for the user's answer is not part of it.
      this.put({ ...row, status, result, ...(started !== null ? { ms: Math.max(0, this.now() - started) } : {}) });
      this.flush();
      return { content, isError, denied };
    };
    const stopped = (): Finished => finish('denied', { content: STOPPED_RESULT, isError: true });

    if (turn.streak > REPEAT_NOTE) {
      if (turn.streak >= REPEAT_STOP) turn.looping = true;
      return finish('error', {
        content: `Not run: this is the same call for the ${turn.streak}th time in a row, and the result would be the same. Change your approach. If you are done, answer the user. If you are stuck, tell the user what is in the way.`,
        isError: true,
      });
    }
    if (p.error !== undefined || !p.tool || !p.args) {
      return finish('error', { content: p.error ?? 'The call could not be read.', isError: true });
    }
    const tool = p.tool;
    const args = p.args;

    let approved = true;
    const ctx = this.toolContext(itemId, row, () => approved, signal, budget);
    const verdict = this.permissions.check(tool.kind, str(args, 'command'));
    if (verdict === 'plan') return finish('error', { content: PLAN_RESULT(tool.spec.name), isError: true });
    if (verdict === 'ask') {
      approved = false;
      let preview: ToolDisplay | undefined;
      if (tool.preview) {
        try {
          const shown = await Promise.race([tool.preview(args, ctx), turn.stopped]);
          if (shown === STOP) return stopped();
          preview = shown;
        } catch {
          preview = undefined;
        }
      }
      // No preview means the call cannot succeed as it is. Running it gives the reason, and the user is not asked
      // about a change that would fail anyway. Nothing can be changed on that path: it was not approved.
      if (!tool.preview || preview !== undefined) {
        this.setStatus('asking');
        const answer = await this.permissions.ask({ call: p.call, kind: tool.kind, title: p.title, ...(preview ? { preview } : {}) });
        if (answer === 'stopped' || signal.aborted) return stopped();
        if (answer === 'deny') return finish('denied', { content: DENIED_RESULT, isError: true }, true);
        approved = true;
        this.setStatus('tool');
      }
    }

    let outcome: ToolOutcome | typeof STOP;
    started = this.now();
    try {
      outcome = await Promise.race([tool.run(args, ctx), turn.stopped]);
    } catch (err) {
      outcome = err instanceof NotApproved ? { content: NOT_APPROVED, isError: true } : { content: `${tool.spec.name} failed: ${clip(messageOf(err), 300)}`, isError: true };
    }
    if (outcome === STOP || signal.aborted) return stopped();

    if (outcome.isError !== true && outcome.effect) {
      const { read, changed } = outcome.effect;
      this.calls.set(p.call.id, { ...(read ? { read } : {}), ...(changed ? { changed } : {}) });
    }
    return finish(outcome.isError === true ? 'error' : 'done', outcome);
  }

  private toolContext(
    itemId: string,
    row: { kind: 'tool'; id: string; call: ToolCall; toolKind: ToolKind; title: string },
    approved: () => boolean,
    signal: AbortSignal,
    budget: number,
  ): ToolContext {
    const { workspace: ws, runtime, search } = this.deps;
    return {
      ws: this.readWs,
      files: this.files(approved),
      exec: (command, opts) => {
        if (!approved()) throw new NotApproved();
        if (!ws.exec) throw new Error('There is no shell in this project.');
        return ws.exec(command, { ...opts, signal });
      },
      search: (query, opts) => search(ws, query, { ...opts, signal }),
      checkPage: (entry) => runtime.checkPage(ws, entry, { signal }),
      runScript: (path, opts) => runtime.runScript(ws, path, { ...opts, signal }),
      signal,
      budget,
      todos: () => this.data.todos,
      setTodos: (todos) => {
        this.data.todos = todos;
        this.emit({ type: 'todos', todos: todos.slice() });
      },
      progress: (display) => {
        if (signal.aborted || !this.data.transcript.some((t) => t.id === itemId && t.kind === 'tool' && t.status === 'running')) return;
        this.put({ ...row, status: 'running', result: { content: '', display } });
        this.flushSoon();
      },
    };
  }

  /* ───────── the rest of the public surface ───────── */

  stop(): void {
    this.queue = [];
    const turn = this.turn;
    if (!turn) return;
    turn.abort.abort();
    this.permissions.cancel();
  }

  busy(): boolean {
    return this.turn !== null;
  }

  /** Stops what is running and waits until it has wound down. */
  private async halt(): Promise<void> {
    if (!this.turn) return;
    this.stop();
    await this.idle;
  }

  resolvePermission(id: string, decision: PermissionDecision): void {
    this.permissions.resolve(id, decision);
  }

  setMode(mode: PermissionMode): void {
    if (this.data.mode === mode) return;
    this.data.mode = mode;
    this.emitContext();
    void this.persist();
  }

  setPinned(routeKey: string | null): void {
    if (this.data.pinned === routeKey) return;
    this.data.pinned = routeKey;
    // The user chose again: do not hold on to the route that happened to be in use.
    this.current = undefined;
    this.emitContext();
    void this.persist();
  }

  setContext(options: ContextOptions): void {
    this.ctx.setOptions(options);
    this.emitContext();
  }

  async pin(path: WsPath): Promise<void> {
    const res = await this.ctx.pin(path);
    if (!res.ok) {
      this.notice('warn', res.error);
      return;
    }
    this.emitContext();
    await this.persist();
  }

  unpin(path: WsPath): void {
    if (!this.ctx.unpin(path)) return;
    this.emitContext();
    void this.persist();
  }

  changes(): ChangedFile[] {
    return this.checkpoints.changes();
  }

  async revert(path: WsPath): Promise<void> {
    let done: boolean;
    try {
      done = await this.checkpoints.revert(path);
    } catch (err) {
      this.notice('error', `${path} could not be put back: ${clip(messageOf(err), 200)}`);
      return;
    }
    if (!done) return;
    // The model's copies of this file are out of date now, and it has to be told why.
    this.seen.delete(path);
    for (const [id, meta] of this.calls) if (meta.read?.path === path) this.calls.set(id, { ...meta, stale: true });
    this.notes.push(`The user put ${path} back to how it was before your changes. Read it again before you rely on what is in it.`);
    this.filesChanged([path]);
    this.emitContext();
    await this.persist();
  }

  async rewind(userItemId: string): Promise<void> {
    await this.halt();
    const index = this.data.transcript.findIndex((t) => t.kind === 'user' && t.id === userItemId);
    if (index < 0) return;
    const wrote = this.data.transcript.slice(index).some((t) => t.kind === 'tool' && t.toolKind === 'write' && t.status === 'done');
    const back = await this.checkpoints.rewind(userItemId);

    this.data.transcript = this.data.transcript.slice(0, index);
    if (back && back.at !== null && back.at <= this.data.messages.length) {
      this.data.messages = this.data.messages.slice(0, back.at);
    } else {
      // The turn's messages were summarized away. The transcript still has every word, so the list is built again
      // from it; the next request compacts it again if it has to.
      const rebuilt = rebuildMessages(this.data.transcript, (text) => (text === '/init' ? INIT_PROMPT : text), this.replyStarts);
      this.data.messages = rebuilt.messages;
      this.checkpoints.place(rebuilt.places);
    }
    if (back) {
      this.data.todos = back.todos;
      this.seen.clear();
      for (const [path, mark] of back.seen) this.seen.set(path, mark);
    }
    const live = new Set<string>();
    for (const m of this.data.messages) if (m.role === 'tool') live.add(m.callId);
    for (const id of [...this.calls.keys()]) if (!live.has(id)) this.calls.delete(id);
    const rows = new Set(this.data.transcript.map((t) => t.id));
    for (const id of [...this.replyStarts]) if (!rows.has(id)) this.replyStarts.delete(id);
    this.notes = [];
    this.queue = [];

    if (!back && wrote) this.notice('warn', 'The conversation was rewound, but the file changes made after that point could not be undone: no checkpoint was kept for them.');
    if (back && back.failed.length > 0) this.notice('warn', `These files could not be put back: ${back.failed.join(', ')}.`);
    this.flush();
    this.emit({ type: 'todos', todos: this.data.todos.slice() });
    if (back && back.restored.length > 0) this.filesChanged(back.restored);
    this.emitContext();
    await this.persist();
  }

  async compact(focus?: string): Promise<void> {
    const keep = focus && focus.trim() !== '' ? { focus: focus.trim() } : {};
    if (this.turn) {
      // A turn is running: compact between two of its steps, where the history is whole.
      this.turn.forceCompact = keep;
      return;
    }
    const real = this.data.messages.some((m) => !(m.role === 'user' && m.content.startsWith(SUMMARY_HEAD)) && !(m.role === 'assistant' && m.content === SUMMARY_ACK));
    if (!real) {
      this.notice('info', 'There is nothing to compact yet.');
      return;
    }
    this.turn = this.newTurn();
    this.setStatus('thinking');
    const run = (async (): Promise<void> => {
      try {
        await this.ctx.refresh();
        const before = this.context().used;
        const usable = this.usable();
        const { stopped } = await this.ctx.fit(this.input(this.preferred(usable) ?? usable[0]), this.hooks(), { force: keep, midTurn: false });
        if (!stopped) {
          const after = this.context().used;
          this.notice('info', `Compacted. The conversation now uses about ${after.toLocaleString('en-US')} tokens, down from ${before.toLocaleString('en-US')}.`);
        }
      } catch (err) {
        this.notice('error', `The conversation could not be compacted: ${clip(messageOf(err), 200)}`);
      } finally {
        this.turn = null;
        this.permissions.cancel();
        this.setStatus('idle');
        this.emitContext();
        await this.persist();
      }
    })();
    this.idle = run;
    await run;
    // A message sent while the summary was being written was queued. Nothing else would send it.
    const queued = this.queue.shift();
    if (queued !== undefined) await this.start(queued, queued);
  }

  async clear(): Promise<void> {
    await this.halt();
    this.data.messages = [];
    this.data.transcript = [];
    this.data.todos = [];
    this.data.compactions = 0;
    this.data.title = '';
    this.calls.clear();
    this.seen.clear();
    this.replyStarts.clear();
    this.checkpoints.clearTurns();
    this.notes = [];
    this.queue = [];
    this.flush();
    this.emit({ type: 'todos', todos: [] });
    this.emitContext();
    await this.persist();
  }

  private commandHost(): CommandHost {
    return {
      hub: this.deps.hub,
      data: this.data,
      initPrompt: INIT_PROMPT,
      busy: () => this.busy(),
      say: (text, level = 'info') => void this.notice(level, text),
      report: () => this.context(),
      clear: () => this.clear(),
      compact: (focus) => this.compact(focus),
      setMode: (mode) => this.setMode(mode),
      setPinned: (key) => this.setPinned(key),
      start: (text, shown) => this.start(text, shown),
      undo: async () => {
        const last = [...this.data.transcript].reverse().find((t) => t.kind === 'user');
        if (!last) return null;
        const before = this.changes().length;
        const touched = new Set<WsPath>();
        const off = this.on((e) => {
          if (e.type === 'files_changed') for (const p of e.paths) touched.add(p);
        });
        try {
          await this.rewind(last.id);
        } finally {
          off();
        }
        return touched.size > 0 ? touched.size : Math.max(0, before - this.changes().length);
      },
    };
  }
}

export function createAgent(deps: AgentDeps, saved?: SessionData): Agent {
  return new AgentCore(deps, saved);
}
