/** Puts an agent together with the test doubles, and collects what it emits and saves. */
import { globMatch, grepText } from '../../engine';
import type {
  Agent,
  AgentDeps,
  AgentEvent,
  ChatMessage,
  ContextOptions,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  RouteInfo,
  SearchMatch,
  SessionData,
  TranscriptItem,
} from '../../contracts';
import { createAgent } from '../agent';
import { fingerprint } from '../session';
import type { ToolContext, ToolFiles } from '../tools';
import { ScriptedHub, route, type Step } from './hub';
import { FakeRuntime } from './runtime';
import { MemoryWorkspace, type FileMap, type Shell } from './workspace';

export interface RigOptions {
  files?: FileMap;
  routes?: RouteInfo[];
  steps?: Step[];
  mode?: PermissionMode;
  saved?: SessionData;
  maxSteps?: number;
  context?: ContextOptions;
  ws?: MemoryWorkspace;
  hub?: ScriptedHub;
  shell?: Shell;
  now?: () => number;
  /** replaces the save that records; use it to make saving fail */
  save?: (data: SessionData) => Promise<void>;
}

export interface Rig {
  agent: Agent;
  ws: MemoryWorkspace;
  hub: ScriptedHub;
  runtime: FakeRuntime;
  deps: AgentDeps;
  events: AgentEvent[];
  /** a copy of what each save was given, taken at that moment */
  saves: SessionData[];
  of<T extends AgentEvent['type']>(type: T): Extract<AgentEvent, { type: T }>[];
  rows<K extends TranscriptItem['kind']>(kind: K): Extract<TranscriptItem, { kind: K }>[];
  notices(): string[];
  /** the tool rows of calls to this tool */
  tool(name: string): Extract<TranscriptItem, { kind: 'tool' }>[];
  /** the tool results the model was given, in order */
  results(): Extract<ChatMessage, { role: 'tool' }>[];
  /** Answers every permission request from now on. Returns the list the requests are added to. */
  answer(decision: PermissionDecision | ((request: PermissionRequest) => PermissionDecision)): PermissionRequest[];
  /** Resolves with the first event from now on that fits. */
  until(fits: (e: AgentEvent) => boolean): Promise<AgentEvent>;
}

export async function searchFiles(
  ws: MemoryWorkspace,
  query: string,
  opts: { regex?: boolean; caseSensitive?: boolean; include?: string; maxMatches?: number } = {},
): Promise<{ matches: SearchMatch[]; truncated: boolean }> {
  if (opts.regex) new RegExp(query);
  const max = opts.maxMatches ?? 200;
  const matches: SearchMatch[] = [];
  let truncated = false;
  for (const file of await ws.tree()) {
    if (opts.include && !globMatch(opts.include, file.path)) continue;
    const text = ws.text(file.path);
    if (text === undefined) continue;
    for (const hit of grepText(text, query, opts, max + 1)) {
      if (matches.length >= max) {
        truncated = true;
        break;
      }
      matches.push({ path: file.path, line: hit.line, text: hit.text });
    }
    if (truncated) break;
  }
  return { matches, truncated };
}

export function rig(opts: RigOptions = {}): Rig {
  const ws = opts.ws ?? new MemoryWorkspace(opts.files ?? {}, opts.shell ? { shell: opts.shell, kind: 'bridge' } : {});
  const hub = opts.hub ?? new ScriptedHub(opts.routes ?? [route()], opts.now ?? Date.now);
  if (opts.steps) hub.script(...opts.steps);
  const runtime = new FakeRuntime();
  const saves: SessionData[] = [];
  const events: AgentEvent[] = [];
  const deps: AgentDeps = {
    workspace: ws,
    hub,
    runtime,
    save:
      opts.save ??
      (async (data) => {
        saves.push(structuredClone(data));
      }),
    search: (w, query, o) => searchFiles(w as MemoryWorkspace, query, o),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.maxSteps !== undefined ? { maxSteps: opts.maxSteps } : {}),
    ...(opts.context ? { context: opts.context } : {}),
  };
  const agent = createAgent(deps, opts.saved);
  if (opts.mode) agent.setMode(opts.mode);
  agent.on((e) => events.push(e));

  return {
    agent,
    ws,
    hub,
    runtime,
    deps,
    events,
    saves,
    of: <T extends AgentEvent['type']>(type: T) => events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type),
    rows: <K extends TranscriptItem['kind']>(kind: K) => agent.data.transcript.filter((t): t is Extract<TranscriptItem, { kind: K }> => t.kind === kind),
    notices: () => agent.data.transcript.flatMap((t) => (t.kind === 'notice' ? [t.text] : [])),
    tool: (name) => agent.data.transcript.filter((t): t is Extract<TranscriptItem, { kind: 'tool' }> => t.kind === 'tool' && t.call.name === name),
    results: () => agent.data.messages.filter((m): m is Extract<ChatMessage, { role: 'tool' }> => m.role === 'tool'),
    answer: (decision) => {
      const asked: PermissionRequest[] = [];
      agent.on((e) => {
        if (e.type !== 'permission' || e.request === null) return;
        const request = e.request;
        asked.push(request);
        // Not in the middle of the emit: the agent is still setting up its wait.
        queueMicrotask(() => agent.resolvePermission(request.id, typeof decision === 'function' ? decision(request) : decision));
      });
      return asked;
    },
    until: (fits) =>
      new Promise((resolve) => {
        const off = agent.on((e) => {
          if (!fits(e)) return;
          off();
          resolve(e);
        });
      }),
  };
}

/**
 * Keeps track of the rigs a test file makes, so one check after each test can say that every conversation ended
 * idle, with a history any provider accepts, and without a request the script did not expect.
 */
export function tracking(): { make: (opts?: RigOptions) => Rig; problems: () => string[] } {
  let open: Rig[] = [];
  return {
    make: (opts) => {
      const r = rig(opts);
      open.push(r);
      return r;
    },
    problems: () => {
      const found: string[] = [];
      for (const r of open) {
        found.push(...r.hub.problems, ...historyProblems(r.agent.data.messages).map((p) => `history ${p}`));
        if (r.agent.busy()) found.push('the agent is still busy');
      }
      open = [];
      return found;
    },
  };
}

/**
 * What every provider accepts: a user message first, every tool call answered right after it and in order, no
 * result without a call, and never a user message straight after a tool result or another user message.
 * Returns the problems found; an empty list means the history is valid.
 */
export function historyProblems(messages: readonly ChatMessage[], idle = true): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  if (messages.length > 0 && messages[0]!.role !== 'user') problems.push(`starts with ${messages[0]!.role}`);
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const prev = messages[i - 1];
    if (m.role === 'system') problems.push(`system message at ${i}`);
    if (m.role === 'user' && prev && prev.role !== 'assistant') problems.push(`user message at ${i} follows ${prev.role}`);
    if (m.role === 'tool' && !(prev && (prev.role === 'tool' || (prev.role === 'assistant' && (prev.toolCalls?.length ?? 0) > 0)))) {
      problems.push(`tool result at ${i} follows no call`);
    }
    if (m.role !== 'assistant' || !m.toolCalls || m.toolCalls.length === 0) continue;
    m.toolCalls.forEach((call, k) => {
      if (seen.has(call.id)) problems.push(`call id ${call.id} is used twice`);
      seen.add(call.id);
      const answer = messages[i + 1 + k];
      if (!answer || answer.role !== 'tool' || answer.callId !== call.id) problems.push(`call ${call.id} at ${i} has no result in place`);
      else if (answer.name !== call.name) problems.push(`result of ${call.id} is named ${answer.name}, the call ${call.name}`);
    });
    const after = messages[i + 1 + m.toolCalls.length];
    if (after && after.role === 'tool') problems.push(`more results than calls after ${i}`);
  }
  const last = messages[messages.length - 1];
  if (idle && last && last.role !== 'assistant') problems.push(`ends with ${last.role}`);
  return problems;
}

/** A tool context over a workspace, for running one tool by itself. Changes are allowed unless `approved` says no. */
export function toolContext(
  ws: MemoryWorkspace,
  opts: { budget?: number; approved?: boolean; runtime?: FakeRuntime; signal?: AbortSignal } = {},
): ToolContext & { seenFiles: Map<string, string>; shown: unknown[]; todoList: { text: string; status: string }[] } {
  const seenFiles = new Map<string, string>();
  const runtime = opts.runtime ?? new FakeRuntime();
  const signal = opts.signal ?? new AbortController().signal;
  const gate = (): void => {
    if (opts.approved === false) throw new Error('not approved');
  };
  const files: ToolFiles = {
    write: async (path, content) => {
      gate();
      await ws.writeText(path, content);
      seenFiles.set(path, fingerprint(content));
    },
    remove: async (path) => {
      gate();
      await ws.remove(path);
      seenFiles.delete(path);
    },
    rename: async (from, to) => {
      gate();
      await ws.rename(from, to);
    },
    seen: (path) => seenFiles.has(path),
    changedSince: (path, content) => seenFiles.get(path) !== fingerprint(content),
    markSeen: (path, content) => void seenFiles.set(path, fingerprint(content)),
  };
  const shown: unknown[] = [];
  const state = { todos: [] as { text: string; status: 'pending' | 'in_progress' | 'done' }[] };
  return {
    ws,
    files,
    exec: (command, o) => {
      gate();
      if (!ws.exec) throw new Error('no shell');
      return ws.exec(command, { ...o, signal });
    },
    search: (query, o) => searchFiles(ws, query, o),
    checkPage: (entry) => runtime.checkPage(ws, entry, { signal }),
    runScript: (path, o) => runtime.runScript(ws, path, { ...o, signal }),
    signal,
    budget: opts.budget ?? 7500,
    todos: () => state.todos,
    setTodos: (todos) => {
      state.todos = todos;
    },
    progress: (display) => void shown.push(display),
    seenFiles,
    shown,
    get todoList() {
      return state.todos;
    },
  };
}

export { ScriptedHub, route, type Step } from './hub';
export { FakeRuntime, ran } from './runtime';
export { MemoryWorkspace, type FileMap } from './workspace';
