/**
 * Who has to say yes before a tool runs.
 *
 *   ask   tools that change files and tools that run commands need the user's yes
 *   auto  tools that change files run at once; commands still need a yes
 *   plan  nothing that changes anything runs at all
 *
 * "Allow for this session" is remembered here, in memory only: after a reload the user is asked again.
 */
import type { PermissionDecision, PermissionMode, PermissionRequest, ToolKind } from '../contracts';

export type Verdict = 'run' | 'ask' | 'plan';

/** A decision, or the turn was stopped while the question was open. */
export type Answer = PermissionDecision | 'stopped';

const OPERATORS = /&&|\|\||[;|&\n]/;
/** Anything that can start another program or write a file from inside an allowed command. */
const UNSAFE = /[`<>]|\$\(|\$\{/;

/**
 * The program names a command line runs, one per part. `null` when the line does something that the first word
 * cannot vouch for (a redirect, a command substitution), so that it is never remembered by name.
 */
export function commandWords(command: string): string[] | null {
  if (UNSAFE.test(command)) return null;
  const words: string[] = [];
  for (const part of command.split(OPERATORS)) {
    const tokens = part.trim().split(/\s+/).filter((t) => t !== '');
    // `NAME=value` in front of a command sets a variable for it; the command is the word after.
    const word = tokens.find((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
    if (word === undefined) {
      if (tokens.length > 0) return null;
      continue;
    }
    // A program named by a variable could be anything.
    if (word.includes('$')) return null;
    words.push(word);
  }
  return words.length > 0 ? words : null;
}

export class Permissions {
  private writeAllowed = false;
  private readonly words = new Set<string>();
  private readonly exact = new Set<string>();
  private pending: { request: PermissionRequest; resolve: (a: Answer) => void } | null = null;
  private counter = 0;

  constructor(
    private readonly mode: () => PermissionMode,
    private readonly emit: (request: PermissionRequest | null) => void,
  ) {}

  /** What has to happen before this call runs. */
  check(kind: ToolKind, command?: string): Verdict {
    if (kind === 'read' || kind === 'meta') return 'run';
    const mode = this.mode();
    if (mode === 'plan') return 'plan';
    if (kind === 'write') return mode === 'auto' || this.writeAllowed ? 'run' : 'ask';
    return this.commandAllowed(command ?? '') ? 'run' : 'ask';
  }

  private commandAllowed(command: string): boolean {
    const line = command.trim();
    if (this.exact.has(line)) return true;
    const words = commandWords(line);
    return words !== null && words.every((w) => this.words.has(w));
  }

  /** What "allow for this session" would cover, in words for the request's title. */
  sessionScope(kind: ToolKind, command?: string): string {
    if (kind === 'write') return 'all file changes';
    const words = commandWords((command ?? '').trim());
    return words === null ? 'this exact command' : `commands starting with ${[...new Set(words)].join(', ')}`;
  }

  /** Asks the user and waits. Only one question is open at a time. */
  ask(request: Omit<PermissionRequest, 'id'>): Promise<Answer> {
    this.cancel();
    this.counter += 1;
    const full: PermissionRequest = { ...request, id: `p${this.counter}` };
    return new Promise<Answer>((resolve) => {
      this.pending = { request: full, resolve };
      this.emit(full);
    });
  }

  /** The user's answer. An answer for a question that is no longer open is ignored. */
  resolve(id: string, decision: PermissionDecision): void {
    const open = this.pending;
    if (!open || open.request.id !== id) return;
    this.pending = null;
    if (decision === 'allow_session') this.remember(open.request);
    this.emit(null);
    open.resolve(decision);
  }

  /** Closes an open question without an answer, when the turn is stopped. */
  cancel(): void {
    const open = this.pending;
    if (!open) return;
    this.pending = null;
    this.emit(null);
    open.resolve('stopped');
  }

  get open(): PermissionRequest | null {
    return this.pending?.request ?? null;
  }

  private remember(request: PermissionRequest): void {
    if (request.kind === 'write') {
      this.writeAllowed = true;
      return;
    }
    if (request.kind !== 'exec') return;
    const command = typeof request.call.args.command === 'string' ? request.call.args.command.trim() : '';
    const words = commandWords(command);
    if (words === null) this.exact.add(command);
    else for (const w of words) this.words.add(w);
  }
}

export const DENIED_RESULT =
  'The user said no to this. It was not done. Do not try it again in another way. Ask the user what they would like instead, in one short question.';
export const SKIPPED_RESULT = 'Not run, because the user said no to an earlier step in this reply. Ask the user what they would like instead.';
export const PLAN_RESULT = (tool: string): string =>
  `Plan mode is on, so ${tool} was not run and nothing was changed. Describe this change as a step in your numbered plan instead.`;
export const NOT_APPROVED = 'This change was not approved, so nothing was changed.';
