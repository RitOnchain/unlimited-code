/**
 * Undo for everything the agent changes.
 *
 * Two things are kept. `base` is each file as it was before the agent first changed it in this session: it feeds
 * the Changes list and "revert this file". Each turn also keeps the files it changed as they were before that
 * turn: it feeds "rewind to this message".
 *
 * A file over 1 MB, or one that is not text, is not kept. The change still happens; the caller is told so it can
 * say that this one cannot be undone.
 */
import { diffStat } from '../engine';
import type { ChangedFile, Todo, Workspace, WsPath } from '../contracts';
import type { FileStat, SessionExtra, TurnRecord } from './session';

export const MAX_CHECKPOINT_CHARS = 1024 * 1024;

const LOST = Symbol('lost');
type Kept = string | null | typeof LOST;

interface Turn {
  item: string;
  at: number | null;
  files: Map<WsPath, string | null>;
  todos: Todo[];
  seen: Map<WsPath, string>;
}

export interface CheckpointHost {
  workspace: Pick<Workspace, 'stat' | 'readText' | 'writeText' | 'remove'>;
  /** a file is about to change and could not be kept */
  lost(path: WsPath): void;
}

const lineCount = (text: string): number => {
  if (text === '') return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
};

const codeOf = (err: unknown): string => (err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : '');

export class Checkpoints {
  private readonly base = new Map<WsPath, string | null>();
  private readonly stats = new Map<WsPath, FileStat>();
  /** files that were too large when first changed: their `base` must never be taken from a later, changed state */
  private readonly noBase = new Set<WsPath>();
  private turns: Turn[] = [];
  private active: Turn | null = null;

  constructor(
    private readonly host: CheckpointHost,
    saved?: SessionExtra,
  ) {
    if (!saved) return;
    for (const [path, text] of saved.base) this.base.set(path, text);
    for (const [path, stat] of saved.stats) if (this.base.has(path)) this.stats.set(path, stat);
    for (const path of saved.lost ?? []) this.noBase.add(path);
    this.turns = saved.turns.map((t) => ({ item: t.item, at: t.at, files: new Map(t.files), todos: t.todos, seen: new Map(t.seen) }));
  }

  /** Starts recording a turn. `at` is where its user message sits in the message list. */
  beginTurn(item: string, at: number, todos: Todo[], seen: Map<WsPath, string>): void {
    this.active = { item, at, files: new Map(), todos: todos.map((t) => ({ ...t })), seen: new Map(seen) };
    this.turns.push(this.active);
  }

  endTurn(): void {
    this.active = null;
  }

  private async read(path: WsPath): Promise<Kept> {
    try {
      const entry = await this.host.workspace.stat(path);
      if (!entry) return null;
      if (entry.kind === 'dir') return LOST;
      if (entry.size !== undefined && entry.size > MAX_CHECKPOINT_CHARS * 4) return LOST;
      const text = await this.host.workspace.readText(path);
      return text.length > MAX_CHECKPOINT_CHARS ? LOST : text;
    } catch (err) {
      return codeOf(err) === 'not_found' ? null : LOST;
    }
  }

  /**
   * Remembers how `path` is right now, where that is not known yet. Call it before every change.
   * Resolves to false when the file could not be kept, so this change to it cannot be undone.
   */
  async capture(path: WsPath): Promise<boolean> {
    const turn = this.active;
    const needBase = !this.base.has(path) && !this.noBase.has(path);
    const needTurn = turn !== null && !turn.files.has(path);
    if (!needBase && !needTurn) return this.base.has(path) || (turn !== null && turn.files.has(path));
    const now = await this.read(path);
    if (now === LOST) {
      if (needBase) this.noBase.add(path);
      this.host.lost(path);
      return false;
    }
    if (needBase) this.base.set(path, now);
    if (needTurn) turn.files.set(path, now);
    return true;
  }

  /** Records how `path` is after a change (`null`: it is gone), for the Changes list. */
  commit(path: WsPath, after: string | null): void {
    if (!this.base.has(path)) return;
    const before = this.base.get(path) ?? null;
    if (before === after) {
      // Back to how it was: nothing to list, and nothing to keep until it changes again.
      this.stats.delete(path);
      this.base.delete(path);
    } else if (before === null) {
      this.stats.set(path, { status: 'added', added: lineCount(after ?? ''), removed: 0 });
    } else if (after === null) {
      this.stats.set(path, { status: 'deleted', added: 0, removed: lineCount(before) });
    } else {
      this.stats.set(path, { status: 'modified', ...diffStat(before, after) });
    }
  }

  changes(): ChangedFile[] {
    const out: ChangedFile[] = [];
    for (const [path, stat] of this.stats) out.push({ path, ...stat, before: this.base.get(path) ?? null });
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  private async put(path: WsPath, content: string | null): Promise<void> {
    if (content !== null) {
      await this.host.workspace.writeText(path, content);
      return;
    }
    try {
      await this.host.workspace.remove(path);
    } catch (err) {
      if (codeOf(err) !== 'not_found') throw err;
    }
  }

  /** Puts one file back to how it was before the agent first changed it. Returns false when there is nothing to put back. */
  async revert(path: WsPath): Promise<boolean> {
    if (!this.stats.has(path) || !this.base.has(path)) return false;
    await this.put(path, this.base.get(path) ?? null);
    this.stats.delete(path);
    this.base.delete(path);
    return true;
  }

  /** True when a turn of this user row is on record. */
  hasTurn(item: string): boolean {
    return this.turns.some((t) => t.item === item);
  }

  /**
   * Puts every file changed in this turn and the turns after it back to how it was before this turn, and forgets
   * those turns. Returns what the caller needs to roll the conversation back too.
   */
  async rewind(item: string): Promise<{ at: number | null; todos: Todo[]; seen: Map<WsPath, string>; restored: WsPath[]; failed: WsPath[] } | null> {
    const index = this.turns.findIndex((t) => t.item === item);
    if (index < 0) return null;
    const record = this.turns[index]!;
    // For each file, the earliest of these turns to touch it holds its content before all of them.
    const target = new Map<WsPath, string | null>();
    for (let i = index; i < this.turns.length; i++) {
      for (const [path, text] of this.turns[i]!.files) if (!target.has(path)) target.set(path, text);
    }
    this.turns.length = index;
    this.active = null;

    const restored: WsPath[] = [];
    const failed: WsPath[] = [];
    for (const [path, text] of target) {
      try {
        await this.capture(path);
        await this.put(path, text);
        this.commit(path, text);
        restored.push(path);
      } catch {
        failed.push(path);
      }
    }
    return { at: record.at, todos: record.todos, seen: record.seen, restored, failed };
  }

  /** After the first `cut` messages were replaced by `offset` new ones: moves every turn's place in the list. */
  shift(cut: number, offset: number): void {
    for (const t of this.turns) {
      if (t.at === null) continue;
      t.at = t.at < cut ? null : t.at - cut + offset;
    }
  }

  /** After the message list was rebuilt: `places` maps a user row to its new index. */
  place(places: Map<string, number>): void {
    for (const t of this.turns) t.at = places.get(t.item) ?? null;
  }

  /** Forgets the turns (the conversation was cleared). The Changes list stays. */
  clearTurns(): void {
    this.turns = [];
    this.active = null;
  }

  save(): Pick<SessionExtra, 'base' | 'stats' | 'turns' | 'lost'> {
    const turns: TurnRecord[] = this.turns.map((t) => ({ item: t.item, at: t.at, files: [...t.files], todos: t.todos, seen: [...t.seen] }));
    return { base: [...this.base], stats: [...this.stats], turns, lost: [...this.noBase] };
  }
}
