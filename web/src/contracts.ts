/**
 * Shared contracts. Every module builds against the types in this file and nothing else
 * from its neighbours, so the pieces can be written and tested apart.
 *
 * Module map (one folder each under web/src):
 *   engine/     pure logic, no DOM, no network: edits, diff, SSE, tool calls, router, context, paths.
 *               Mirrored line for line by the Rattle crates in /crates.
 *   providers/  the free-API catalog, keys, the streaming chat client, model discovery.
 *   workspace/  where the files live: a local folder, a project kept in the browser, a GitHub import, the bridge.
 *   runtime/    live preview and the JavaScript runner, both in a sandbox.
 *   agent/      the coding agent: loop, tools, permissions, checkpoints, compaction, sessions.
 *   state/      the app store (signals + actions) that wires the modules to the UI.
 *   ui/         Preact components. They read the store and call its actions. Nothing else.
 */

/* ────────────────────────────── workspace ────────────────────────────── */

/** POSIX path relative to the workspace root. No leading slash, no "..", "" is the root. */
export type WsPath = string;

export type FileKind = 'file' | 'dir';

export interface FileEntry {
  path: WsPath;
  kind: FileKind;
  /** bytes, files only */
  size?: number;
  /** ms since the epoch, when the backend knows it */
  mtime?: number;
}

export type WorkspaceKind = 'local' | 'browser' | 'github' | 'bridge';

export interface WorkspaceCaps {
  /** false for read-only sources */
  write: boolean;
  /** true only on the self-host bridge */
  shell: boolean;
  /** true when changes made outside the app are noticed */
  watch: boolean;
}

export type WorkspaceErrorCode =
  | 'not_found'
  | 'exists'
  | 'is_dir'
  | 'not_dir'
  | 'binary'
  | 'too_large'
  | 'denied'
  | 'bad_path'
  | 'read_only'
  | 'io';

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;
  readonly path: WsPath;
  constructor(code: WorkspaceErrorCode, path: WsPath, message?: string) {
    super(message ?? `${code}: ${path}`);
    this.name = 'WorkspaceError';
    this.code = code;
    this.path = path;
  }
}

export interface ExecChunk {
  kind: 'out' | 'err' | 'exit';
  /** text for out/err */
  data?: string;
  /** exit code for exit (null when killed) */
  code?: number | null;
}

export interface Workspace {
  /** stable id; sessions and recents are keyed by it */
  readonly id: string;
  readonly name: string;
  readonly kind: WorkspaceKind;
  readonly caps: WorkspaceCaps;

  /** Direct children of a folder: folders first, then files, each sorted by name. Ignored entries are included. */
  list(dir: WsPath): Promise<FileEntry[]>;
  /** Every file (not folder) outside the ignore rules, sorted by path. Stops at opts.max (default 20000). */
  tree(opts?: { signal?: AbortSignal; max?: number }): Promise<FileEntry[]>;
  stat(path: WsPath): Promise<FileEntry | null>;
  /** UTF-8 text. Throws WorkspaceError: not_found, is_dir, binary, too_large (over 2 MB). */
  readText(path: WsPath): Promise<string>;
  readBytes(path: WsPath): Promise<Uint8Array>;
  /** Creates parent folders. Throws read_only when caps.write is false. */
  writeText(path: WsPath, content: string): Promise<void>;
  writeBytes(path: WsPath, data: Uint8Array): Promise<void>;
  mkdir(path: WsPath): Promise<void>;
  /** A file, or a folder with everything in it. */
  remove(path: WsPath): Promise<void>;
  rename(from: WsPath, to: WsPath): Promise<void>;
  /** Only when caps.shell. Streams output, ends with an exit chunk. */
  exec?(command: string, opts?: { cwd?: WsPath; timeoutMs?: number; signal?: AbortSignal }): AsyncIterable<ExecChunk>;
  /** Called after every write, remove or rename made through this object, and for outside changes when caps.watch. */
  onChange(listener: (paths: WsPath[]) => void): () => void;
  close(): Promise<void>;
}

export interface SearchMatch {
  path: WsPath;
  /** 1-based */
  line: number;
  /** the matching line, trimmed to 300 characters */
  text: string;
}

export interface SearchOptions {
  regex?: boolean;
  caseSensitive?: boolean;
  /** glob that paths must match, for example "src/**\/*.ts" */
  include?: string;
  maxMatches?: number;
  signal?: AbortSignal;
}

/* ────────────────────────────── providers ────────────────────────────── */

export interface Limits {
  /** requests per minute / hour / day */
  rpm?: number;
  rph?: number;
  rpd?: number;
  /** tokens per minute / day */
  tpm?: number;
  tpd?: number;
}

export type ToolSupport = 'native' | 'text' | 'unknown';

export interface ModelDef {
  /** the id sent to the provider */
  id: string;
  name: string;
  /** context window in tokens (0 when unknown) */
  context: number;
  maxOutput?: number;
  tools: ToolSupport;
  vision?: boolean;
  /** 0-100, how well it does as a coding agent; drives the Auto order */
  rank: number;
  /** the host says it may train on prompts */
  trains?: boolean;
}

export type ProviderTier = 'keyless' | 'permanent' | 'renewable' | 'trial' | 'local' | 'custom';

export interface ProviderDef {
  id: string;
  name: string;
  /** OpenAI-compatible base URL, no trailing slash; the client adds /chat/completions and /models */
  baseUrl: string;
  /** none: never send a key. optional: works without one. bearer: a key is required. */
  auth: 'none' | 'optional' | 'bearer';
  tier: ProviderTier;
  signup: 'none' | 'email' | 'phone' | 'card';
  /** where to get a free key */
  keyUrl?: string;
  /** whether the API answers a web page directly (CORS), as last checked */
  browser: 'yes' | 'no' | 'unknown';
  limits?: Limits;
  /** the limits in words, from the provider list */
  limitsText?: string;
  /** how to refresh the model list live */
  discover: 'kilo' | 'openrouter' | 'openai' | 'ollama' | 'none';
  models: ModelDef[];
  trains?: boolean;
  notes?: string;
  /** date the entry was last checked, YYYY-MM-DD */
  verified?: string;
}

export interface RouteRef {
  provider: string;
  model: string;
}

/** provider id, two colons, model id */
export const routeKey = (r: RouteRef): string => `${r.provider}::${r.model}`;

export interface Usage {
  input: number;
  output: number;
}

export type ErrorClass =
  | 'rate_short' // per-minute style limit: wait a little or use another route
  | 'rate_long' // daily or monthly cap: this route is done for now
  | 'auth' // missing or wrong key
  | 'payment' // the provider wants money
  | 'model_gone' // model id no longer served
  | 'context' // prompt too long for this model
  | 'overloaded' // 503 / 529 / timeout
  | 'server' // other 5xx
  | 'network' // no answer at all: offline, DNS, or blocked by CORS
  | 'bad_request' // the provider rejected the request shape
  | 'filtered' // content filter
  | 'aborted'; // stopped by the user

export class ProviderError extends Error {
  readonly cls: ErrorClass;
  readonly route: RouteRef;
  readonly status?: number;
  readonly retryAfterMs?: number;
  /** first 300 characters of the error body, never contains the key */
  readonly detail?: string;
  constructor(cls: ErrorClass, route: RouteRef, init: { status?: number; retryAfterMs?: number; detail?: string; message?: string } = {}) {
    super(init.message ?? `${route.provider}: ${cls}${init.status ? ` (HTTP ${init.status})` : ''}`);
    this.name = 'ProviderError';
    this.cls = cls;
    this.route = route;
    this.status = init.status;
    this.retryAfterMs = init.retryAfterMs;
    this.detail = init.detail;
  }
}

/* ────────────────────────────── chat ────────────────────────────── */

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; callId: string; name: string; content: string; isError?: boolean };

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema, type "object" */
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  route: RouteRef;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  /** native: the provider's function calling. text: tool calls written in the reply as <tool_call> blocks. */
  toolMode: 'native' | 'text';
  maxOutputTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'filtered' | 'unknown';

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  /** a complete call, sent once its arguments parsed */
  | { type: 'tool_call'; call: ToolCall }
  /** a call whose arguments could not be parsed; the agent tells the model */
  | { type: 'tool_call_error'; id: string; name: string; raw: string; error: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; finish: FinishReason; model?: string };

export interface ChatClient {
  /** Streams one reply. Throws ProviderError before or during the stream. */
  stream(req: ChatRequest): AsyncIterable<StreamEvent>;
}

/* ────────────────────────────── routing ────────────────────────────── */

export interface RouteInfo extends RouteRef {
  key: string;
  providerName: string;
  modelName: string;
  rank: number;
  context: number;
  maxOutput: number;
  tools: ToolSupport;
  limits: Limits;
  /** keyless, local, or a key is saved */
  ready: boolean;
  trains: boolean;
}

export type PickResult =
  | { kind: 'go'; route: RouteInfo }
  /** every route is cooling down; this one is free first */
  | { kind: 'wait'; route: RouteInfo; waitMs: number }
  /** nothing is set up that could ever answer */
  | { kind: 'none'; reason: string };

export interface ProviderUsage {
  provider: string;
  minute: number;
  hour: number;
  day: number;
  tokensDay: number;
  /** 0 when available now */
  cooldownMs: number;
  lastError?: ErrorClass;
}

/** What the agent needs from the provider layer. Implemented in providers/hub.ts. */
export interface ProviderHub {
  readonly client: ChatClient;
  /** every route that could be used now or later, best first */
  routes(): RouteInfo[];
  /** pinned: a route key the user chose, or undefined for Auto */
  pick(need: { inputTokens: number; pinned?: string; current?: string; exclude?: string[] }): PickResult;
  reportSuccess(route: RouteRef, usage: Usage): void;
  /** returns how long the route now rests */
  reportFailure(route: RouteRef, err: ProviderError): number;
  /** remembers that a model needs the text tool protocol, or can use the native one */
  toolMode(route: RouteRef): 'native' | 'text';
  setToolMode(route: RouteRef, mode: 'native' | 'text'): void;
  usage(): ProviderUsage[];
}

/* ────────────────────────────── agent ────────────────────────────── */

/** ask: confirm every change. auto: apply edits without asking. plan: read only, propose a plan. */
export type PermissionMode = 'ask' | 'auto' | 'plan';

export type ToolKind = 'read' | 'write' | 'exec' | 'meta';

/** What the UI draws for a finished tool call. */
export type ToolDisplay =
  | { kind: 'text'; text: string }
  | { kind: 'diff'; path: WsPath; before: string; after: string; created?: boolean }
  | { kind: 'files'; paths: WsPath[]; note?: string }
  | { kind: 'matches'; matches: SearchMatch[]; truncated?: boolean }
  | { kind: 'output'; command: string; output: string; exitCode: number | null }
  | { kind: 'todos'; todos: Todo[] };

export interface ToolResult {
  /** what the model reads */
  content: string;
  isError?: boolean;
  display?: ToolDisplay;
}

export interface Todo {
  text: string;
  status: 'pending' | 'in_progress' | 'done';
}

export type AgentStatus =
  | 'idle'
  | 'thinking' // request sent, nothing back yet
  | 'streaming'
  | 'tool' // a tool is running
  | 'asking' // waiting for the user to allow something
  | 'waiting'; // every route is resting; resumes by itself

export type PermissionDecision = 'allow' | 'allow_session' | 'deny';

export interface PermissionRequest {
  id: string;
  call: ToolCall;
  kind: ToolKind;
  /** one line, for example "Edit src/app.ts" or "Run npm test" */
  title: string;
  /** a diff or command preview */
  preview?: ToolDisplay;
}

/** One row of the conversation as the UI shows it. */
export type TranscriptItem =
  | { kind: 'user'; id: string; text: string; time: number }
  | { kind: 'assistant'; id: string; text: string; reasoning: string; route?: RouteRef; streaming: boolean; time: number }
  | {
      kind: 'tool';
      id: string;
      call: ToolCall;
      toolKind: ToolKind;
      title: string;
      status: 'running' | 'done' | 'error' | 'denied';
      result?: ToolResult;
      ms?: number;
    }
  | { kind: 'notice'; id: string; level: 'info' | 'warn' | 'error'; text: string }
  | { kind: 'summary'; id: string; text: string };

export type AgentEvent =
  | { type: 'status'; status: AgentStatus }
  | { type: 'transcript'; items: TranscriptItem[] }
  | { type: 'route'; route: RouteRef | null; reason: 'start' | 'failover' | 'user' }
  | { type: 'permission'; request: PermissionRequest | null }
  | { type: 'wait'; untilMs: number; reason: string }
  | { type: 'usage'; route: RouteRef; usage: Usage }
  | { type: 'todos'; todos: Todo[] }
  | { type: 'files_changed'; paths: WsPath[] }
  | { type: 'context'; report: ContextReport }
  | { type: 'turn_end'; reason: 'done' | 'stopped' | 'error' | 'max_steps' };

/** How much context to use. The user sets these; the agent obeys them on every request. */
export interface ContextOptions {
  /** most input tokens to send in one request; 0 means Auto (fit the model and its rate limits, at most 60,000) */
  cap: number;
  /** summarize the older part of the conversation by itself when it gets full */
  autoCompact: boolean;
  /** how full (0.5 to 0.95 of the budget) before auto-compact runs */
  compactAt: number;
}

export const DEFAULT_CONTEXT: ContextOptions = { cap: 0, autoCompact: true, compactAt: 0.8 };

/** Where the context goes, in estimated tokens. The UI draws this as the context meter and panel. */
export interface ContextReport {
  /** what the next request may use: the smaller of the model's room and the user's cap */
  budget: number;
  /** the model's own window (0 when unknown) */
  window: number;
  /** the fixed instructions and the description of the project */
  system: number;
  /** the tool definitions */
  tools: number;
  /** project notes: AGENTS.md and files like it */
  notes: number;
  /** files the user pinned */
  pinned: number;
  /** what the user and the model wrote */
  messages: number;
  /** what tools returned */
  toolResults: number;
  /** the sum of the parts above */
  used: number;
  /** times this conversation was compacted */
  compactions: number;
  pinnedFiles: { path: WsPath; tokens: number }[];
}

export interface ChangedFile {
  path: WsPath;
  status: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
  /** content before the agent first touched it in this session (null when it did not exist) */
  before: string | null;
}

/** What is saved for one conversation. */
export interface SessionData {
  id: string;
  workspaceId: string;
  title: string;
  created: number;
  updated: number;
  messages: ChatMessage[];
  transcript: TranscriptItem[];
  todos: Todo[];
  mode: PermissionMode;
  /** route key, or null for Auto */
  pinned: string | null;
  /** files kept in context on every request */
  pinnedFiles: WsPath[];
  compactions: number;
  totals: Usage;
  /** the agent's own saved state (checkpoints for undo, the list of changes, what was read); stored as it is */
  extra?: unknown;
}

export interface SessionMeta {
  id: string;
  title: string;
  updated: number;
}

/** Implemented in agent/agent.ts. One instance per open conversation. */
export interface Agent {
  readonly data: SessionData;
  on(listener: (e: AgentEvent) => void): () => void;
  /** Starts a turn. Slash commands (/clear, /compact, /init, /help, /model, /usage) are handled here too. */
  send(text: string): Promise<void>;
  /** Stops the current turn. Safe to call any time. */
  stop(): void;
  resolvePermission(id: string, decision: PermissionDecision): void;
  setMode(mode: PermissionMode): void;
  setPinned(routeKey: string | null): void;
  /** Files changed by the agent in this session, with their first-seen content. */
  changes(): ChangedFile[];
  /** Puts a file back to how it was before the agent touched it. */
  revert(path: WsPath): Promise<void>;
  /** Removes this user message and everything after it, and puts the files back. */
  rewind(userItemId: string): Promise<void>;
  /** Summarizes the older part of the conversation now. `focus` says what must be kept. */
  compact(focus?: string): Promise<void>;
  /** Forgets the conversation (the files stay as they are). */
  clear(): Promise<void>;
  /** Keeps a file in context on every request, or stops doing so. */
  pin(path: WsPath): Promise<void>;
  unpin(path: WsPath): void;
  setContext(options: ContextOptions): void;
  /** The current breakdown, for the meter and the panel. */
  context(): ContextReport;
  busy(): boolean;
}

export interface RuntimeLog {
  level: 'log' | 'info' | 'warn' | 'error';
  text: string;
  time: number;
}

export interface RunResult {
  ok: boolean;
  logs: RuntimeLog[];
  /** uncaught error text, when any */
  error?: string;
  timedOut?: boolean;
  ms: number;
}

/**
 * The sandbox attribute of every frame that runs project code: the visible preview and the hidden runners.
 * It must never contain allow-same-origin. Without it the frame has its own empty origin and cannot read
 * this site's storage, keys or files. Frames are always set up with mountSandbox() from sandbox-frame.ts.
 */
export const SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups';

/** Implemented in runtime/. Everything runs in a sandboxed frame that cannot see the app's storage. */
export interface Runtime {
  /** Builds one self-contained HTML document for the page at `entry` (CSS, scripts and images inlined). */
  buildPreview(ws: Workspace, entry: WsPath): Promise<{ html: string; warnings: string[]; token: string }>;
  /** Reads a message posted by a preview frame built with that token. Returns null for anything else. */
  readMessage(data: unknown, token: string): { kind: 'log'; log: RuntimeLog } | { kind: 'open'; path: WsPath } | null;
  /** Runs a JavaScript or TypeScript file and returns what it printed. */
  runScript(ws: Workspace, path: WsPath, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RunResult>;
  /** Loads a page off screen for a moment and returns its console output and errors. */
  checkPage(ws: Workspace, entry: WsPath, opts?: { settleMs?: number; signal?: AbortSignal }): Promise<RunResult>;
}

export interface AgentDeps {
  workspace: Workspace;
  hub: ProviderHub;
  runtime: Runtime;
  /** saved after every step */
  save(data: SessionData): Promise<void>;
  now?: () => number;
  /** project search; implemented in workspace/search.ts */
  search(ws: Workspace, query: string, opts?: SearchOptions): Promise<{ matches: SearchMatch[]; truncated: boolean }>;
  /** steps (model calls) allowed in one turn before the agent stops and asks to continue */
  maxSteps?: number;
  context?: ContextOptions;
}

/* ────────────────────────────── settings ────────────────────────────── */

export interface Settings {
  theme: 'dark' | 'light' | 'system';
  mode: PermissionMode;
  /** route key, or null for Auto */
  pinned: string | null;
  /** provider ids switched off by the user */
  disabledProviders: string[];
  /** extra OpenAI-compatible endpoints added by the user */
  customProviders: ProviderDef[];
  /** show model reasoning in the chat */
  showReasoning: boolean;
  editorFontSize: number;
  wordWrap: boolean;
  /** steps per turn */
  maxSteps: number;
  context: ContextOptions;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  mode: 'ask',
  pinned: null,
  disabledProviders: [],
  customProviders: [],
  showReasoning: true,
  editorFontSize: 13,
  wordWrap: false,
  maxSteps: 40,
  context: { cap: 0, autoCompact: true, compactAt: 0.8 },
};

/** The product name lives here and nowhere else in the code. */
export const APP_NAME = 'Unlimited Code';
export const APP_TAGLINE = 'The free, open-source Claude Code alternative that runs in your browser.';
export const APP_REPO = 'https://github.com/RitOnchain/unlimited-code';
export const APP_VERSION = '0.1.0';
