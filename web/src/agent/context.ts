/**
 * What goes into each request, and how it is kept inside the budget.
 *
 * The request is one system message followed by the conversation. The system message is rebuilt only when
 * something in it really changed (a pin, the todo list, the mode), and the conversation only ever grows at its
 * end, so a provider that caches by prefix can reuse what it has seen. Two things are allowed to shorten what was
 * already sent, and both are remembered so they never flip back:
 *
 *   1. Stale reads. When a file is read again, or changed, the older copy of it is replaced by one line.
 *   2. Compaction. When the request gets too full, old tool results become one-line stubs; if that is not enough,
 *      the older part of the conversation is replaced by a summary.
 *
 * The budget is the smaller of what the model can take and what the user allows (`ContextOptions.cap`).
 */
import { estimateTokens, inputBudget, isBinaryPath, messageTokens, normalizePath, planContext, textProtoInstructions, truncateMiddle } from '../engine';
import type { ChatMessage, ContextOptions, ContextReport, PermissionMode, RouteInfo, ToolSpec, Workspace, WsPath } from '../contracts';
import { clip } from './args';
import {
  SUMMARY_ACK,
  SUMMARY_HEAD,
  SUMMARY_INSTRUCTION,
  SUMMARY_SYSTEM,
  buildSystem,
  type NoteFile,
  type PinnedFile,
  type ProjectInfo,
  type SystemPrompt,
} from './prompts';
import type { CallMeta, StoredSession } from './session';

/** the budget when the user set no cap and the model would take more */
export const AUTO_CAP = 60_000;
export const NOTES_TOKENS = 3000;
export const PINNED_TOKENS = 4000;
export const NOTE_FILES: readonly WsPath[] = ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md'];
const LISTING_ENTRIES = 40;
/** the newest messages whose tool results are never stubbed */
const KEEP_RECENT = 6;
const MAX_MENTIONS = 8;

export const STUB_LINE = '[Old result removed to save room. Run the tool again if you need it.]';
export const staleLine = (path: WsPath): string => `[older copy of ${path} removed: it was read again or changed later]`;
export const CARRY_HEAD = "[The user's latest request, in their own words]";

export interface Assembled {
  /** the system message, then the conversation as it is sent */
  messages: ChatMessage[];
  specs: ToolSpec[];
  /** tokens of each entry of `messages`; the first also carries the tool definitions */
  sizes: number[];
  report: ContextReport;
}

export interface AssembleInput {
  route: RouteInfo | undefined;
  mode: PermissionMode;
  specs: ToolSpec[];
  toolMode: 'native' | 'text';
}

export interface ContextHost {
  workspace: Pick<Workspace, 'name' | 'kind' | 'caps' | 'list' | 'stat' | 'readText'>;
  data: StoredSession;
  /** what finished tool calls did, by call id */
  calls: Map<string, CallMeta>;
  markSeen(path: WsPath, text: string): void;
}

/** Runs one model call that writes a summary. `build` makes the request for the budget of the route that answers. */
export type AskSummary = (build: (budget: number) => ChatMessage[]) => Promise<{ text: string | null; stopped: boolean }>;

export interface FitHooks {
  ask: AskSummary;
  /** a summary made without a model, for when no model could write one */
  fallback(older: ChatMessage[]): string;
  /** the first `cut` messages were replaced by `offset` new ones holding `summary` */
  summarized(cut: number, offset: number, summary: string): void | Promise<void>;
  /** long messages had to be cut to fit at all */
  trimmed(): void;
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/**
 * The read results that are out of date: the file was changed after them, or a later read covers the same lines.
 * A pure function of the conversation, so the answer for a message never flips back while the conversation grows.
 */
export function staleReads(history: ChatMessage[], calls: Map<string, CallMeta>): Map<string, WsPath> {
  const stale = new Map<string, WsPath>();
  const changedLater = new Set<WsPath>();
  const laterReads = new Map<WsPath, { from: number; to: number }[]>();
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (m.role !== 'tool' || m.isError) continue;
    const meta = calls.get(m.callId);
    if (!meta) continue;
    if (meta.read) {
      const { path, from, to } = meta.read;
      const later = laterReads.get(path) ?? [];
      if (meta.stale || changedLater.has(path) || later.some((r) => r.from <= from && r.to >= to)) stale.set(m.callId, path);
      later.push({ from, to });
      laterReads.set(path, later);
    }
    for (const path of meta.changed ?? []) changedLater.add(path);
  }
  return stale;
}

/**
 * Moves a cut so it never falls between a tool call and its results. It moves forward, which summarizes the whole
 * step, unless that would leave nothing: then it moves back so the last step stays word for word.
 */
export function safeCut(history: ChatMessage[], cut: number, keepLastStep: boolean): number {
  let c = clamp(cut, 0, history.length);
  if (c >= history.length || history[c]!.role !== 'tool') {
    if (c === history.length && keepLastStep) return lastStepStart(history);
    return c;
  }
  let forward = c;
  while (forward < history.length && history[forward]!.role === 'tool') forward += 1;
  if (forward < history.length || !keepLastStep) return forward;
  while (c > 0 && history[c]!.role === 'tool') c -= 1;
  return c;
}

/** Where the last step begins: the last assistant message with tool calls, or the last user message after it. */
function lastStepStart(history: ChatMessage[]): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (m.role === 'tool') continue;
    return i;
  }
  return 0;
}

const LONG_ARG = 200;

const isLong = (v: unknown): boolean => (typeof v === 'string' ? v.length > LONG_ARG : v !== null && typeof v === 'object' && JSON.stringify(v).length > LONG_ARG * 2);

export const hasLongArgs = (args: Record<string, unknown>): boolean => Object.values(args).some(isLong);

/** A call's arguments with long values shortened: enough to see what the call was, not the whole file it wrote. */
export function shortArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (!isLong(value)) out[key] = value;
    else if (typeof value === 'string') out[key] = `${value.slice(0, 80)}… [${(value.length - 80).toLocaleString('en-US')} more characters removed to save room]`;
    else out[key] = '[removed to save room]';
  }
  return out;
}

/** The engine's rule for where to cut, used when its own answer is missing. */
function summarizePoint(sizes: number[], limit: number): number {
  const n = sizes.length;
  let tail = 0;
  let best = n - 1;
  for (let k = n - 1; k >= 1; k--) {
    tail += sizes[k]!;
    if ((sizes[0] ?? 0) + 300 + tail <= limit * 0.6) best = k;
    else break;
  }
  return best;
}

/** The older messages as plain text for the model that writes the summary. Long parts are cut: detail matters less here. */
export function renderForSummary(messages: ChatMessage[]): string {
  const out: string[] = [];
  for (const m of messages) {
    if (m.role === 'user') out.push(`USER:\n${truncateMiddle(m.content, 1500)}`);
    else if (m.role === 'assistant') {
      if (m.content.trim() !== '') out.push(`AGENT:\n${truncateMiddle(m.content, 1000)}`);
      for (const c of m.toolCalls ?? []) out.push(`AGENT CALLED ${c.name} ${clip(JSON.stringify(c.args), 400)}`);
    } else if (m.role === 'tool') {
      out.push(`RESULT OF ${m.name}${m.isError ? ' (error)' : ''}:\n${truncateMiddle(m.content, 300)}`);
    }
  }
  return out.join('\n\n');
}

export function summaryRequest(older: ChatMessage[], focus: string | undefined, budget: number): ChatMessage[] {
  const instruction = focus && focus.trim() !== '' ? `${SUMMARY_INSTRUCTION}\nKeep in particular: ${focus.trim()}` : SUMMARY_INSTRUCTION;
  const room = Math.max(500, budget - estimateTokens(SUMMARY_SYSTEM) - estimateTokens(instruction) - 200);
  const conversation = truncateMiddle(renderForSummary(older), room);
  return [
    { role: 'system', content: SUMMARY_SYSTEM },
    { role: 'user', content: `This is the conversation so far between the user and you.\n\n<conversation>\n${conversation}\n</conversation>\n\n${instruction}` },
  ];
}

export class Context {
  options: ContextOptions;
  private project: ProjectInfo;
  private notes: NoteFile[] = [];
  /** pinned files as last read: the text (cut to the hard cap) and whether it was cut */
  private readonly pins = new Map<WsPath, { text: string; cut: boolean }>();
  private readonly dirtyPins = new Set<WsPath>();
  /** routes whose real limit turned out smaller than their catalog entry says */
  private readonly scale = new Map<string, number>();
  private version = 0;
  private cached: { key: string; value: SystemPrompt } | null = null;

  constructor(
    private readonly host: ContextHost,
    options: ContextOptions,
  ) {
    this.options = { ...options };
    const ws = host.workspace;
    this.project = { name: ws.name, kind: ws.kind, caps: ws.caps, listing: [], more: 0 };
  }

  setOptions(options: ContextOptions): void {
    this.options = { ...options };
  }

  /** What one request may use on this route. */
  budget(route: RouteInfo | undefined): number {
    const cap = this.options.cap > 0 ? this.options.cap : AUTO_CAP;
    if (!route) return cap;
    const model = inputBudget({ context: route.context, maxOutput: route.maxOutput, limits: route.limits });
    return Math.max(1000, Math.floor(Math.min(model, cap) * (this.scale.get(route.key) ?? 1)));
  }

  /** The provider said the request was too long although it fit our numbers: trust this route less from now on. */
  shrink(route: RouteInfo): void {
    this.scale.set(route.key, Math.max(0.1, (this.scale.get(route.key) ?? 1) * 0.6));
  }

  /** How full the request may get before it is compacted. */
  limit(budget: number): number {
    return this.options.autoCompact ? Math.floor(budget * clamp(this.options.compactAt, 0.5, 0.95)) : budget;
  }

  /**
   * Most tokens one tool result may use: an eighth of the budget, at least 1,500. On a very small budget that floor
   * would let one result fill the request, so there it is a third of what is left beside the fixed part.
   */
  toolBudget(budget: number, fixed: number): number {
    return Math.min(Math.max(1500, Math.floor(budget / 8)), Math.max(400, Math.floor((budget - fixed) / 3)));
  }

  /* ───────── what is read from the project ───────── */

  private async readOrNull(path: WsPath): Promise<string | null> {
    if (isBinaryPath(path)) return null;
    try {
      const entry = await this.host.workspace.stat(path);
      if (!entry || entry.kind !== 'file') return null;
      return await this.host.workspace.readText(path);
    } catch {
      return null;
    }
  }

  /** Reads the project description, the notes and the pinned files. Once per turn: they stay as read until the next. */
  async refresh(): Promise<void> {
    const ws = this.host.workspace;
    let names: string[] = [];
    try {
      names = (await ws.list('')).map((e) => (e.kind === 'dir' ? `${e.path}/` : e.path));
    } catch {
      names = [];
    }
    this.project = { name: ws.name, kind: ws.kind, caps: ws.caps, listing: names.slice(0, LISTING_ENTRIES), more: Math.max(0, names.length - LISTING_ENTRIES) };

    const notes: NoteFile[] = [];
    const seen = new Set<string>();
    for (const path of NOTE_FILES) {
      const text = (await this.readOrNull(path))?.trim();
      // Projects often keep the same text under two of these names.
      if (!text || seen.has(text)) continue;
      seen.add(text);
      notes.push({ path, text: truncateMiddle(text, NOTES_TOKENS) });
    }
    this.notes = notes;
    await this.readPins(this.host.data.pinnedFiles);
    this.version += 1;
  }

  private async readPins(paths: readonly WsPath[]): Promise<void> {
    for (const path of paths) {
      this.dirtyPins.delete(path);
      const text = await this.readOrNull(path);
      if (text === null) {
        this.pins.delete(path);
        continue;
      }
      const shown = truncateMiddle(text, PINNED_TOKENS);
      this.pins.set(path, { text: shown, cut: shown !== text });
      this.host.markSeen(path, text);
    }
    this.version += 1;
  }

  /** Files changed: pinned ones are read again before the next request. */
  touched(paths: readonly WsPath[]): void {
    for (const path of paths) if (this.host.data.pinnedFiles.includes(path)) this.dirtyPins.add(path);
  }

  /** Brings pinned files that changed up to date. */
  async sync(): Promise<void> {
    if (this.dirtyPins.size > 0) await this.readPins([...this.dirtyPins]);
  }

  /** Adds a pinned file. Returns a sentence when the path cannot be pinned. */
  async pin(path: string): Promise<{ ok: true; path: WsPath } | { ok: false; error: string }> {
    const n = normalizePath(path.trim());
    if (!n.ok) return { ok: false, error: `"${clip(path, 80)}" cannot be pinned: ${n.error}.` };
    if (n.path === '' || isBinaryPath(n.path)) return { ok: false, error: `${n.path || 'The project folder'} cannot be pinned: only text files can.` };
    let kind: string | undefined;
    try {
      kind = (await this.host.workspace.stat(n.path))?.kind;
    } catch {
      kind = undefined;
    }
    if (kind !== 'file') return { ok: false, error: kind === 'dir' ? `${n.path} is a folder. Pin the files you need from it.` : `There is no file at ${n.path}.` };
    if ((await this.readOrNull(n.path)) === null) return { ok: false, error: `${n.path} cannot be pinned: it is not a text file, or it is too large.` };
    if (!this.host.data.pinnedFiles.includes(n.path)) this.host.data.pinnedFiles.push(n.path);
    await this.readPins([n.path]);
    return { ok: true, path: n.path };
  }

  unpin(path: WsPath): boolean {
    const list = this.host.data.pinnedFiles;
    const index = list.indexOf(path);
    if (index < 0) return false;
    list.splice(index, 1);
    this.pins.delete(path);
    this.dirtyPins.delete(path);
    this.version += 1;
    return true;
  }

  /**
   * Finds `@path` mentions in a user message and returns the message with each such file attached once.
   * A mention that is not a file in the project is left as plain text.
   */
  async attach(text: string, budget: number): Promise<{ content: string; files: WsPath[] }> {
    const each = Math.min(PINNED_TOKENS, Math.max(500, Math.floor(budget / 4)));
    let room = Math.max(PINNED_TOKENS, Math.floor(budget / 3));
    const files: WsPath[] = [];
    const blocks: string[] = [];
    const mention = /(?:^|[\s([{"'`,;])@([^\s@]+)/g;
    for (const m of text.matchAll(mention)) {
      if (files.length >= MAX_MENTIONS) break;
      const raw = m[1]!;
      // "look at @src/app.ts." ends a sentence: try the word as written, then without the punctuation after it.
      const tries = [raw, raw.replace(/[.,;:!?)\]}'"`]+$/, '')];
      for (const candidate of tries) {
        const n = normalizePath(candidate);
        if (!n.ok || n.path === '') continue;
        if (files.includes(n.path)) break;
        const body = await this.readOrNull(n.path);
        if (body === null) continue;
        const shown = truncateMiddle(body, Math.min(each, room));
        room -= estimateTokens(shown);
        files.push(n.path);
        blocks.push(`<file path="${n.path}"${shown !== body ? ' cut="true"' : ''}>\n${shown}\n</file>`);
        this.host.markSeen(n.path, body);
        break;
      }
      if (room < 200) break;
    }
    if (blocks.length === 0) return { content: text, files };
    return { content: `${text}\n\n[The user attached ${files.length === 1 ? 'this file' : 'these files'}. This is the current content.]\n${blocks.join('\n')}`, files };
  }

  /* ───────── the request ───────── */

  private system(budget: number, mode: PermissionMode, textTools: boolean): SystemPrompt {
    const data = this.host.data;
    // On a small budget the notes and pins may not take the room the conversation needs.
    const noteRoom = Math.min(NOTES_TOKENS, Math.max(200, Math.floor(budget * 0.15)));
    const shown = data.pinnedFiles.filter((p) => this.pins.has(p));
    const pinRoom = shown.length === 0 ? 0 : Math.min(PINNED_TOKENS, Math.max(300, Math.floor((budget * 0.4) / shown.length)));
    const key = [mode, textTools, noteRoom, pinRoom, this.version, shown.join('\n'), JSON.stringify(data.todos)].join('\u0000');
    if (this.cached?.key === key) return this.cached.value;

    const notes: NoteFile[] = [];
    let room = noteRoom;
    for (const n of this.notes) {
      if (room < 100) break;
      const text = truncateMiddle(n.text, room);
      room -= estimateTokens(text);
      notes.push({ path: n.path, text });
    }
    const pinned: PinnedFile[] = shown.map((path) => {
      const pin = this.pins.get(path)!;
      const text = truncateMiddle(pin.text, pinRoom);
      return { path, text, cut: pin.cut || text !== pin.text };
    });
    const value = buildSystem({ mode, textTools, project: this.project, notes, pinned, todos: data.todos });
    this.cached = { key, value };
    return value;
  }

  /** The conversation as it is sent: older copies of files and stubbed results are one line each. */
  view(): ChatMessage[] {
    const { data, calls } = this.host;
    const stale = staleReads(data.messages, calls);
    return data.messages.map((m): ChatMessage => {
      if (m.role === 'assistant' && m.toolCalls?.some((c) => calls.get(c.id)?.stubArgs)) {
        return { ...m, toolCalls: m.toolCalls.map((c) => (calls.get(c.id)?.stubArgs ? { ...c, args: shortArgs(c.args) } : c)) };
      }
      if (m.role !== 'tool') return m;
      const path = stale.get(m.callId);
      if (path !== undefined) return { ...m, content: staleLine(path) };
      return calls.get(m.callId)?.stub ? { ...m, content: STUB_LINE } : m;
    });
  }

  /** Builds the request for a route without changing anything, with the size of every part. */
  assemble(input: AssembleInput): Assembled {
    const budget = this.budget(input.route);
    // In text mode the chat client appends the engine's description of the format to the system message. It is
    // not written here, so it is never sent twice, but it is counted: it takes the place of the tool definitions.
    const textTools = input.toolMode === 'text' && input.specs.length > 0;
    const sys = this.system(budget, input.mode, textTools);
    const tools = input.specs.length === 0 ? 0 : estimateTokens(textTools ? textProtoInstructions(input.specs) : JSON.stringify(input.specs));
    const view = this.view();

    const sizes = [sys.system + sys.notes + sys.pinned + tools];
    let messages = 0;
    let toolResults = 0;
    for (const m of view) {
      const t = messageTokens(m);
      sizes.push(t);
      if (m.role === 'tool') toolResults += t;
      else messages += t;
    }
    const report: ContextReport = {
      budget,
      window: input.route?.context ?? 0,
      system: sys.system,
      tools,
      notes: sys.notes,
      pinned: sys.pinned,
      messages,
      toolResults,
      used: sys.system + tools + sys.notes + sys.pinned + messages + toolResults,
      compactions: this.host.data.compactions,
      // Every pin is listed, so the UI can offer to unpin one that is gone from the project.
      pinnedFiles: this.host.data.pinnedFiles.map((path) => ({ path, tokens: sys.pinnedFiles.find((f) => f.path === path)?.tokens ?? 0 })),
    };
    return { messages: [{ role: 'system', content: sys.text }, ...view], specs: input.specs, sizes, report };
  }

  /** Tokens of everything that is not conversation, for the tool budget. */
  fixed(report: ContextReport): number {
    return report.system + report.tools + report.notes + report.pinned;
  }

  /* ───────── keeping it inside the budget ───────── */

  /**
   * Builds the request and, when it is too full, makes it smaller: stubs first, then a summary, and as a last
   * resort cutting single messages that could never fit. `force` summarizes even when there is room.
   */
  async fit(input: AssembleInput, hooks: FitHooks, opts: { force?: { focus?: string }; midTurn: boolean }): Promise<{ assembled: Assembled; stopped: boolean }> {
    await this.sync();
    let a = this.assemble(input);
    const budget = a.report.budget;
    const limit = this.limit(budget);
    const history = (): ChatMessage[] => this.host.data.messages;

    if (opts.force) {
      const cut = opts.midTurn ? safeCut(history(), history().length, true) : history().length;
      if (cut <= 0) return { assembled: a, stopped: false };
      const done = await this.summarize(cut, opts.force.focus, opts.midTurn, hooks, budget);
      return { assembled: this.assemble(input), stopped: !done };
    }
    if (a.report.used <= limit) return { assembled: a, stopped: false };

    // 1. Stub old tool results, and the long arguments of old calls (the text of a file that was written).
    const stubTokens = estimateTokens(STUB_LINE) + 4;
    const results = a.messages.map((m) => m.role === 'tool' && estimateTokens(m.content) + 4 > stubTokens);
    const plan = planContext(a.sizes, limit, KEEP_RECENT, results, stubTokens);
    if (plan.stubBefore > 0) {
      const calls = this.host.calls;
      let stubbed = false;
      for (let i = 0; i < plan.stubBefore - 1 && i < history().length; i++) {
        const m = history()[i]!;
        if (m.role === 'assistant') {
          for (const c of m.toolCalls ?? []) {
            if (calls.get(c.id)?.stubArgs || !hasLongArgs(c.args)) continue;
            calls.set(c.id, { ...calls.get(c.id), stubArgs: true });
            stubbed = true;
          }
          continue;
        }
        // Skip what is one line already (stale or stubbed) and what is too small to be worth it.
        if (m.role !== 'tool' || a.messages[i + 1]?.content !== m.content || messageTokens(m) <= stubTokens) continue;
        calls.set(m.callId, { ...calls.get(m.callId), stub: true });
        stubbed = true;
      }
      if (stubbed) a = this.assemble(input);
      if (a.report.used <= limit) return { assembled: a, stopped: false };
    }

    // 2. Summarize the older part.
    const again = planContext(a.sizes, limit, KEEP_RECENT);
    const point = again.summarizeBefore > 0 ? again.summarizeBefore : summarizePoint(a.sizes, limit);
    const cut = safeCut(history(), point - 1, opts.midTurn);
    if (cut > 0 && this.worthSummarizing(a, cut, limit)) {
      const done = await this.summarize(cut, undefined, opts.midTurn, hooks, budget);
      if (!done) return { assembled: a, stopped: true };
      a = this.assemble(input);
    }

    // 3. Whatever is still too long can never fit: cut it where it stands.
    if (a.report.used > budget && this.trim(budget)) {
      hooks.trimmed();
      a = this.assemble(input);
    }
    return { assembled: a, stopped: false };
  }

  /**
   * A summary costs a model call. It is not worth one when all it would replace is the last summary and a message
   * or two: that happens when the fixed part of the request alone is most of a small budget.
   */
  private worthSummarizing(a: Assembled, cut: number, limit: number): boolean {
    let tokens = 0;
    for (let i = 0; i < cut; i++) {
      const m = a.messages[i + 1];
      if (m && !(m.role === 'user' && m.content.startsWith(SUMMARY_HEAD)) && !(m.role === 'assistant' && m.content === SUMMARY_ACK)) tokens += a.sizes[i + 1] ?? 0;
    }
    return tokens >= Math.max(400, Math.floor(limit * 0.1));
  }

  private async summarize(cut: number, focus: string | undefined, midTurn: boolean, hooks: FitHooks, budget: number): Promise<boolean> {
    const older = this.view().slice(0, cut);
    const res = await hooks.ask((room) => summaryRequest(older, focus, room));
    if (res.stopped) return false;
    const text = res.text && res.text.trim() !== '' ? truncateMiddle(res.text.trim(), clamp(Math.floor(budget / 4), 300, 2000)) : hooks.fallback(older);
    const offset = this.applySummary(cut, text, midTurn);
    await hooks.summarized(cut, offset, text);
    return true;
  }

  /** Replaces the first `cut` messages by the summary. Returns how many messages took their place. */
  applySummary(cut: number, summary: string, midTurn: boolean): number {
    const data = this.host.data;
    const removed = data.messages.slice(0, cut);
    const tail = data.messages.slice(cut);

    let body = `${SUMMARY_HEAD}\n${summary}`;
    // A weak model may leave the task out of its summary. When the request itself is being removed, keep its words.
    if (!tail.some((m) => m.role === 'user')) {
      const carry = lastRequest(removed);
      if (carry) body += `\n\n${CARRY_HEAD}\n${carry}`;
    }
    // A user message must not follow another, and an idle conversation must end with the assistant.
    const ack = tail.length === 0 ? !midTurn : tail[0]!.role === 'user';
    data.messages = [{ role: 'user', content: body }, ...(ack ? [{ role: 'assistant', content: SUMMARY_ACK } as const] : []), ...tail];
    data.compactions += 1;

    const kept = new Set<string>();
    for (const m of tail) if (m.role === 'tool') kept.add(m.callId);
    for (const id of [...this.host.calls.keys()]) if (!kept.has(id)) this.host.calls.delete(id);
    return ack ? 2 : 1;
  }

  /** Cuts single messages that are larger than a quarter of the budget. Returns true when anything was cut. */
  private trim(budget: number): boolean {
    const most = Math.max(300, Math.floor(budget / 4));
    let cut = false;
    this.host.data.messages = this.host.data.messages.map((m) => {
      if (estimateTokens(m.content) <= most) return m;
      cut = true;
      return { ...m, content: truncateMiddle(m.content, most) };
    });
    return cut;
  }
}

/** The words of the user's last request among these messages, or carried in an earlier summary. */
function lastRequest(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'user') continue;
    if (!m.content.startsWith(SUMMARY_HEAD)) return truncateMiddle(m.content, 1000);
    const at = m.content.indexOf(`\n${CARRY_HEAD}\n`);
    return at < 0 ? null : m.content.slice(at + CARRY_HEAD.length + 2);
  }
  return null;
}
