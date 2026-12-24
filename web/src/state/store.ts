/**
 * The app store: every piece of state the UI shows, as signals, and every thing the UI can ask for, as actions.
 *
 * UI components read the signals and call `actions.*`. They never import providers/, agent/, workspace/ or runtime/.
 * The real action bodies are attached at startup by state/wire.ts. Until then each one is a harmless stub,
 * so components can be built and tested alone (see state/demo.ts).
 */
import { signal, computed } from '@preact/signals';
import type {
  AgentStatus,
  ChangedFile,
  ContextReport,
  FileEntry,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  ProviderDef,
  ProviderUsage,
  RouteInfo,
  RouteRef,
  RuntimeLog,
  SearchMatch,
  SessionMeta,
  Settings,
  Todo,
  TranscriptItem,
  WorkspaceCaps,
  WorkspaceKind,
  WsPath,
} from '../contracts';
import { DEFAULT_SETTINGS } from '../contracts';

/* ───────── workspace ───────── */

export interface WorkspaceInfo {
  id: string;
  name: string;
  kind: WorkspaceKind;
  caps: WorkspaceCaps;
}

export interface RecentWorkspace {
  id: string;
  name: string;
  kind: WorkspaceKind;
  /** ms since the epoch */
  opened: number;
  /** e.g. "owner/repo" for GitHub imports */
  detail?: string;
}

/** null on the welcome screen */
export const workspace = signal<WorkspaceInfo | null>(null);
/** every file in the project (no folders), sorted by path; the tree view derives folders from it */
export const files = signal<FileEntry[]>([]);
/** true while the file list is first loading */
export const filesLoading = signal(false);
export const recents = signal<RecentWorkspace[]>([]);
/** what this browser can do */
export const support = signal({ localFolders: false, touch: false });

/* ───────── editor ───────── */

export interface Tab {
  path: WsPath;
  /** text currently in the editor */
  content: string;
  /** text as last read from or written to the workspace */
  saved: string;
  /** true when the file is not text or is too large to edit */
  readOnly: boolean;
  /** shown in place of the editor, e.g. "Binary file" */
  placeholder?: string;
  /** set by the store when the file changed on disk; the editor swaps its text when this number changes */
  revision: number;
}

export const tabs = signal<Tab[]>([]);
export const activePath = signal<WsPath | null>(null);
export const activeTab = computed(() => tabs.value.find((t) => t.path === activePath.value) ?? null);
/** a place the editor should scroll to after opening (1-based line), cleared once used */
export const reveal = signal<{ path: WsPath; line: number } | null>(null);

/* ───────── agent ───────── */

export const transcript = signal<TranscriptItem[]>([]);
export const agentStatus = signal<AgentStatus>('idle');
/** the route answering right now (or last), null before the first reply */
export const route = signal<RouteRef | null>(null);
export const permission = signal<PermissionRequest | null>(null);
/** when every route is resting: the time work resumes, and why */
export const waiting = signal<{ untilMs: number; reason: string } | null>(null);
export const todos = signal<Todo[]>([]);
export const changes = signal<ChangedFile[]>([]);
/** the context breakdown of the open conversation; null before the first message */
export const context = signal<ContextReport | null>(null);
export const sessions = signal<SessionMeta[]>([]);
export const sessionId = signal<string | null>(null);
/** text waiting in the composer; lets other parts of the UI prefill it */
export const draft = signal('');

/* ───────── providers ───────── */

export interface ProviderView {
  def: ProviderDef;
  /** a key is saved for it (never the key itself) */
  hasKey: boolean;
  enabled: boolean;
  /** keyless, local and running, or has a key */
  ready: boolean;
  usage?: ProviderUsage;
  /** result of the last "Test" press */
  test?: { ok: boolean; text: string; time: number };
}

export const providers = signal<ProviderView[]>([]);
/** every route that is ready now, best first; the model picker lists these */
export const routes = signal<RouteInfo[]>([]);

/* ───────── preview and console ───────── */

export interface PreviewState {
  entry: WsPath;
  /** the self-contained document; the preview pane shows it with mountSandbox() from sandbox-frame.ts */
  html: string;
  warnings: string[];
  /** bumps on every rebuild */
  version: number;
  /** the secret this document uses when it posts its console output back */
  token: string;
}

export const preview = signal<PreviewState | null>(null);
export const consoleLogs = signal<RuntimeLog[]>([]);

/* ───────── search ───────── */

export const searchResults = signal<{ query: string; matches: SearchMatch[]; truncated: boolean; busy: boolean }>({
  query: '',
  matches: [],
  truncated: false,
  busy: false,
});

/* ───────── settings and chrome ───────── */

export const settings = signal<Settings>({ ...DEFAULT_SETTINGS });

/** phone layout shows one of these at a time; desktop shows them side by side */
export type Pane = 'chat' | 'files' | 'editor' | 'preview';
export type SideTab = 'files' | 'search' | 'changes';
export type Dialog = null | 'settings' | 'models' | 'github' | 'new-project' | 'sessions' | 'help' | 'palette';

export const ui = {
  pane: signal<Pane>('chat'),
  sideTab: signal<SideTab>('files'),
  dialog: signal<Dialog>(null),
  /** desktop: is the preview shown beside the editor */
  previewOpen: signal(false),
  /** desktop: is the left sidebar shown */
  sidebarOpen: signal(true),
  toasts: signal<{ id: string; level: 'info' | 'warn' | 'error'; text: string }[]>([]),
  /** a long job in progress (an import, an export), with its progress when known; null when nothing is running */
  busy: signal<{ text: string; done: number; total: number } | null>(null),
};

/* ───────── actions ───────── */

export interface Actions {
  /* opening a project */
  openLocalFolder(): Promise<void>;
  newProject(name: string, template: string): Promise<void>;
  importGitHub(url: string, token?: string): Promise<void>;
  /** a .zip file, or files picked or dropped as a folder */
  importFiles(items: File[] | FileSystemDirectoryHandle): Promise<void>;
  openRecent(id: string): Promise<void>;
  forgetRecent(id: string): Promise<void>;
  closeWorkspace(): Promise<void>;
  exportZip(): Promise<void>;
  refreshFiles(): Promise<void>;

  /* files and tabs */
  openFile(path: WsPath, line?: number): Promise<void>;
  closeTab(path: WsPath): void;
  editTab(path: WsPath, content: string): void;
  saveTab(path: WsPath): Promise<void>;
  createFile(path: WsPath): Promise<void>;
  createFolder(path: WsPath): Promise<void>;
  renamePath(from: WsPath, to: WsPath): Promise<void>;
  deletePath(path: WsPath): Promise<void>;
  search(query: string, opts?: { regex?: boolean; caseSensitive?: boolean }): Promise<void>;

  /* the agent */
  send(text: string): Promise<void>;
  stop(): void;
  resolvePermission(id: string, decision: PermissionDecision): void;
  setMode(mode: PermissionMode): void;
  /** a route key, or null for Auto */
  setModel(routeKey: string | null): void;
  newSession(): Promise<void>;
  openSession(id: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  rewind(userItemId: string): Promise<void>;
  /** summarize the older part of the conversation now; `focus` says what must be kept */
  compact(focus?: string): Promise<void>;
  /** forget the conversation, keep the files */
  clearConversation(): Promise<void>;
  /** keep a file in context on every request / stop doing so */
  pinFile(path: WsPath): Promise<void>;
  unpinFile(path: WsPath): void;
  revertChange(path: WsPath): Promise<void>;
  revertAllChanges(): Promise<void>;

  /* providers */
  setKey(providerId: string, key: string): Promise<void>;
  clearKey(providerId: string): Promise<void>;
  setProviderEnabled(providerId: string, on: boolean): void;
  testProvider(providerId: string): Promise<void>;
  refreshModels(providerId: string): Promise<void>;
  addCustomProvider(def: { name: string; baseUrl: string; key?: string; model: string }): Promise<void>;
  removeCustomProvider(providerId: string): void;

  /* preview */
  runPreview(entry?: WsPath): Promise<void>;
  closePreview(): void;
  /** the preview frame posted a message; call only when event.source is that frame's window */
  previewMessage(data: unknown): void;
  clearConsole(): void;

  /* settings and chrome */
  updateSettings(patch: Partial<Settings>): void;
  toast(text: string, level?: 'info' | 'warn' | 'error'): void;
  dismissToast(id: string): void;
  /** deletes every key, session and in-browser project kept by this site */
  eraseEverything(): Promise<void>;
}

const notWired = (name: string) => (): never => {
  throw new Error(`action "${name}" is not wired yet`);
};

const names: (keyof Actions)[] = [
  'openLocalFolder', 'newProject', 'importGitHub', 'importFiles', 'openRecent', 'forgetRecent', 'closeWorkspace',
  'exportZip', 'refreshFiles', 'openFile', 'closeTab', 'editTab', 'saveTab', 'createFile', 'createFolder',
  'renamePath', 'deletePath', 'search', 'send', 'stop', 'resolvePermission', 'setMode', 'setModel', 'newSession',
  'openSession', 'deleteSession', 'rewind', 'compact', 'clearConversation', 'pinFile', 'unpinFile', 'revertChange', 'revertAllChanges', 'setKey', 'clearKey',
  'setProviderEnabled', 'testProvider', 'refreshModels', 'addCustomProvider', 'removeCustomProvider', 'runPreview',
  'closePreview', 'previewMessage', 'clearConsole', 'updateSettings', 'toast', 'dismissToast', 'eraseEverything',
];

/** Filled in by state/wire.ts (the real app) or state/demo.ts (UI work and tests). */
export const actions = Object.fromEntries(names.map((n) => [n, notWired(n)])) as unknown as Actions;

export function wireActions(impl: Partial<Actions>): void {
  Object.assign(actions, impl);
}
