/**
 * What the agent keeps for one conversation besides the fields of `SessionData`.
 *
 * `SessionData` has no place for checkpoints, so they travel on the same object under `extra`. A store that saves
 * the object whole keeps them. A store that drops unknown fields loses undo for old turns after a reload and
 * nothing else: every reader below accepts a missing or damaged `extra`.
 *
 * Paths are kept as entry lists, not as object keys, so a file called `__proto__` is an ordinary entry.
 */
import type { ChatMessage, SessionData, Todo, TranscriptItem, WsPath } from '../contracts';

/** What a finished tool call did. Used to drop older copies of a file from the request. */
export interface CallMeta {
  /** the lines of a file this call showed */
  read?: { path: WsPath; from: number; to: number };
  /** files this call changed */
  changed?: WsPath[];
  /** the result was replaced by a one-line stub to save room, and stays that way */
  stub?: boolean;
  /** the call's long arguments (such as the text of a file it wrote) are sent shortened from now on */
  stubArgs?: boolean;
  /** the file was changed outside a tool call (the user reverted it), so this copy of it is out of date */
  stale?: boolean;
}

export interface FileStat {
  status: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
}

export interface TurnRecord {
  /** id of the user row that started the turn */
  item: string;
  /** index of the turn's user message in `messages`; null once that message was summarized away */
  at: number | null;
  /** each file this turn changed, as it was before the turn (null: it did not exist) */
  files: [WsPath, string | null][];
  todos: Todo[];
  seen: [WsPath, string][];
}

export interface SessionExtra {
  v: 1;
  /** each file the agent changed, as it was before the first change in this session (null: it did not exist) */
  base: [WsPath, string | null][];
  stats: [WsPath, FileStat][];
  turns: TurnRecord[];
  calls: [string, CallMeta][];
  /** fingerprint of each file as the model last saw it */
  seen: [WsPath, string][];
  /** files that were too large to keep when the agent first changed them */
  lost?: WsPath[];
  /** ids of the tool rows that begin a reply */
  starts?: string[];
}

export interface StoredSession extends SessionData {
  extra?: SessionExtra;
}

export const emptyExtra = (): SessionExtra => ({ v: 1, base: [], stats: [], turns: [], calls: [], seen: [], lost: [], starts: [] });

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function entries<T>(value: unknown, good: (v: unknown) => v is T): [string, T][] {
  if (!Array.isArray(value)) return [];
  const out: [string, T][] = [];
  for (const e of value) {
    if (Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && good(e[1])) out.push([e[0], e[1]]);
  }
  return out;
}

const isText = (v: unknown): v is string => typeof v === 'string';
const isTextOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isStat = (v: unknown): v is FileStat =>
  isObject(v) &&
  (v.status === 'added' || v.status === 'modified' || v.status === 'deleted') &&
  typeof v.added === 'number' &&
  typeof v.removed === 'number';
const isTodo = (v: unknown): v is Todo =>
  isObject(v) && typeof v.text === 'string' && (v.status === 'pending' || v.status === 'in_progress' || v.status === 'done');

function isMeta(v: unknown): v is CallMeta {
  if (!isObject(v)) return false;
  const r = v.read;
  if (r !== undefined && !(isObject(r) && typeof r.path === 'string' && typeof r.from === 'number' && typeof r.to === 'number')) return false;
  if (v.changed !== undefined && !(Array.isArray(v.changed) && v.changed.every(isText))) return false;
  const flag = (f: unknown): boolean => f === undefined || typeof f === 'boolean';
  return flag(v.stub) && flag(v.stubArgs) && flag(v.stale);
}

/** Reads `extra` from saved data, keeping what is well formed and dropping the rest. */
export function readExtra(value: unknown): SessionExtra {
  if (!isObject(value) || value.v !== 1) return emptyExtra();
  const turns: TurnRecord[] = [];
  if (Array.isArray(value.turns)) {
    for (const t of value.turns) {
      if (!isObject(t) || typeof t.item !== 'string') continue;
      turns.push({
        item: t.item,
        at: typeof t.at === 'number' && Number.isInteger(t.at) && t.at >= 0 ? t.at : null,
        files: entries(t.files, isTextOrNull),
        todos: Array.isArray(t.todos) ? t.todos.filter(isTodo) : [],
        seen: entries(t.seen, isText),
      });
    }
  }
  return {
    v: 1,
    base: entries(value.base, isTextOrNull),
    stats: entries(value.stats, isStat),
    turns,
    calls: entries(value.calls, isMeta),
    seen: entries(value.seen, isText),
    lost: Array.isArray(value.lost) ? value.lost.filter(isText) : [],
    starts: Array.isArray(value.starts) ? value.starts.filter(isText) : [],
  };
}

export function newSession(workspaceId: string, now: number): StoredSession {
  return {
    id: `s${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    workspaceId,
    title: '',
    created: now,
    updated: now,
    messages: [],
    transcript: [],
    todos: [],
    mode: 'ask',
    pinned: null,
    pinnedFiles: [],
    compactions: 0,
    totals: { input: 0, output: 0 },
  };
}

/** Said in the assistant's place when a turn ended without a reply, so the next user message has something to follow. */
export const MARK_STOPPED = '(The user stopped this turn before it was finished.)';
export const MARK_FAILED = '(No reply was given: the request to the model failed.)';
export const MARK_PAUSED = '(Paused here after many steps. The work is not finished. Waiting for the user to say "continue".)';
export const MARK_INTERRUPTED = '(This turn was interrupted before it was finished.)';
export const STOPPED_RESULT = 'Stopped by the user.';

/**
 * Makes a saved conversation safe to continue. A page closed in the middle of a turn can leave a tool row still
 * "running", a reply still "streaming", or a tool call with no result; most providers refuse a history like that.
 */
export function repairSession(data: StoredSession): void {
  data.transcript = data.transcript.map((item): TranscriptItem => {
    if (item.kind === 'assistant' && item.streaming) return { ...item, streaming: false };
    if (item.kind === 'tool' && item.status === 'running') {
      return { ...item, status: 'denied', result: { content: STOPPED_RESULT, isError: true } };
    }
    return item;
  });
  data.messages = repairMessages(data.messages);
}

/** Gives every tool call a result, drops results that answer no call, and never leaves the history ending mid-turn. */
export function repairMessages(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i]!;
    i += 1;
    if (m.role === 'system' || m.role === 'tool') continue;
    out.push(m);
    if (m.role !== 'assistant' || !m.toolCalls || m.toolCalls.length === 0) continue;
    const results = new Map<string, ChatMessage>();
    while (i < messages.length && messages[i]!.role === 'tool') {
      const t = messages[i]!;
      if (t.role === 'tool' && !results.has(t.callId)) results.set(t.callId, t);
      i += 1;
    }
    for (const call of m.toolCalls) {
      out.push(results.get(call.id) ?? { role: 'tool', callId: call.id, name: call.name, content: STOPPED_RESULT, isError: true });
    }
  }
  const last = out[out.length - 1];
  if (last && last.role !== 'assistant') out.push({ role: 'assistant', content: MARK_INTERRUPTED });
  return out;
}

/** A short, cheap fingerprint of a file's text. It only has to notice that a file changed. */
export function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

/** The name a conversation gets from its first message: the first line, at most 60 characters. */
export function sessionTitle(text: string): string {
  const line = (text.trim().split('\n')[0] ?? '').trim();
  return line.length <= 60 ? line : `${line.slice(0, 59).trimEnd()}…`;
}

/**
 * Builds the message list again from the rows of the transcript. Used when a rewind reaches back past a summary:
 * the summarized messages are gone from the list, but the transcript still has every word of them.
 * `places` says where each user row's message ended up.
 */
export function rebuildMessages(
  items: readonly TranscriptItem[],
  expand: (userText: string) => string = (t) => t,
  /** ids of the tool rows that begin a reply; without them, tool rows in a row are taken as one reply */
  starts: ReadonlySet<string> = new Set(),
): { messages: ChatMessage[]; places: Map<string, number> } {
  const messages: ChatMessage[] = [];
  const places = new Map<string, number>();
  /** the assistant message that the next tool rows belong to */
  let open: Extract<ChatMessage, { role: 'assistant' }> | null = null;
  const endTurn = (): void => {
    const last = messages[messages.length - 1];
    if (last && last.role !== 'assistant') messages.push({ role: 'assistant', content: MARK_INTERRUPTED });
    open = null;
  };
  for (const item of items) {
    if (item.kind === 'user') {
      endTurn();
      places.set(item.id, messages.length);
      messages.push({ role: 'user', content: expand(item.text) });
    } else if (item.kind === 'assistant') {
      open = null;
      if (item.text.trim() === '') continue;
      open = { role: 'assistant', content: item.text };
      messages.push(open);
    } else if (item.kind === 'tool') {
      if (messages.length === 0) continue;
      // A reply that had only tool calls left no assistant row: its first tool row marks where it began.
      if (open !== null && starts.has(item.id) && (open.toolCalls?.length ?? 0) > 0) open = null;
      if (open === null) {
        open = { role: 'assistant', content: '' };
        messages.push(open);
      }
      open.toolCalls = [...(open.toolCalls ?? []), item.call];
      const failed = item.status !== 'done' || item.result?.isError === true;
      messages.push({
        role: 'tool',
        callId: item.call.id,
        name: item.call.name,
        content: item.result?.content ?? STOPPED_RESULT,
        ...(failed ? { isError: true } : {}),
      });
    }
  }
  endTurn();
  return { messages, places };
}
