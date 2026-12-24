/**
 * What a tool is, and what it is given to work with.
 *
 * A tool never gets the workspace itself. It gets a read-only view of it, and a `ToolFiles` object that is the only
 * way to change the project. Every change therefore passes the permission check and leaves a checkpoint, whatever
 * the tool's own code does.
 */
import type {
  ExecChunk,
  RunResult,
  SearchMatch,
  SearchOptions,
  Todo,
  ToolDisplay,
  ToolKind,
  ToolResult,
  ToolSpec,
  Workspace,
  WsPath,
} from '../../contracts';

export type Args = Record<string, unknown>;

/** The parts of a workspace that cannot change anything. */
export type ReadWorkspace = Pick<Workspace, 'name' | 'kind' | 'caps' | 'list' | 'tree' | 'stat' | 'readText' | 'readBytes'>;

/** What a finished call did, for the context manager: which lines it showed and which files it changed. */
export interface ToolEffect {
  read?: { path: WsPath; from: number; to: number };
  changed?: WsPath[];
}

export interface ToolOutcome extends ToolResult {
  effect?: ToolEffect;
}

/** The only way a tool changes the project. Each method checks that the call was allowed, then keeps a checkpoint. */
export interface ToolFiles {
  write(path: WsPath, content: string): Promise<void>;
  remove(path: WsPath): Promise<void>;
  rename(from: WsPath, to: WsPath): Promise<void>;
  /** true when the model was shown this file in this conversation */
  seen(path: WsPath): boolean;
  /** true when the file is not what the model was last shown */
  changedSince(path: WsPath, content: string): boolean;
  markSeen(path: WsPath, content: string): void;
}

export interface ToolContext {
  ws: ReadWorkspace;
  files: ToolFiles;
  /** Only when the workspace has a shell. Checks that the call was allowed. */
  exec(command: string, opts: { timeoutMs?: number }): AsyncIterable<ExecChunk>;
  search(query: string, opts: SearchOptions): Promise<{ matches: SearchMatch[]; truncated: boolean }>;
  checkPage(entry: WsPath): Promise<RunResult>;
  runScript(path: WsPath, opts?: { timeoutMs?: number }): Promise<RunResult>;
  signal: AbortSignal;
  /** most tokens the result may use */
  budget: number;
  todos(): Todo[];
  setTodos(todos: Todo[]): void;
  /** shows output so far in the tool's row while it is still running */
  progress(display: ToolDisplay): void;
}

export interface Tool {
  spec: ToolSpec;
  kind: ToolKind;
  /** one line for the tool's row, for example "Edit src/app.ts" */
  title(args: Args): string;
  available?(ws: Pick<Workspace, 'caps' | 'exec'>): boolean;
  /**
   * What the call would do, worked out without changing anything. `undefined` means the call cannot succeed as it
   * is; `run` then says why, so the user is not asked about a change that would fail anyway.
   */
  preview?(args: Args, ctx: ToolContext): Promise<ToolDisplay | undefined>;
  /** Errors come back as a result with `isError`. A tool never throws for something the model can fix. */
  run(args: Args, ctx: ToolContext): Promise<ToolOutcome>;
  /** how to read the model's arguments; see args.ts */
  params: Param[];
  /** a correct call, shown to the model when its arguments are wrong */
  example: string;
}

export type ParamType = 'string' | 'number' | 'boolean' | 'array';

export interface Param {
  name: string;
  type: ParamType;
  description: string;
  required?: boolean;
  /** other names models use for this argument */
  aliases?: string[];
  /** 'path': a project path. 'body': file text, so an object or list is written out as JSON. */
  role?: 'path' | 'body';
  /** accepted but not advertised in the schema */
  hidden?: boolean;
  /** JSON Schema for the items of an array */
  items?: Record<string, unknown>;
}
