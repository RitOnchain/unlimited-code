/**
 * State that belongs to the shell alone: its own small dialogs, the search field, and the file tree's open folders.
 * Everything the rest of the app cares about lives in state/store.ts; nothing here is read outside ui/shell and ui/editor.
 */
import { signal } from '@preact/signals';
import type { WsPath } from '../../contracts';
import { actions } from '../../state/store';
import { loadLayout } from './layout';
import type { LayoutSizes } from './layout';

/** The shell's own dialogs. The app-wide ones (settings, models, ...) are in the store's ui.dialog. */
export type ShellDialog =
  | null
  | { kind: 'new-file'; dir: WsPath }
  | { kind: 'new-folder'; dir: WsPath }
  | { kind: 'rename'; path: WsPath; isDir: boolean }
  | { kind: 'delete'; path: WsPath; isDir: boolean }
  | { kind: 'undo-all' }
  | { kind: 'close-tab'; path: WsPath }
  | { kind: 'close-project' }
  | { kind: 'forget-recent'; id: string; name: string }
  | { kind: 'open-dropped'; label: string; open: () => Promise<void> };

export const shellDialog = signal<ShellDialog>(null);

/** The search panel's field and switches. Kept here so they survive a change of sidebar tab or pane. */
export const searchUi = {
  text: signal(''),
  regex: signal(false),
  matchCase: signal(false),
};

/** What an error means for the person looking at the screen: its message, or a plain fallback. */
export function errorText(err: unknown, fallback = 'That did not work. Try again.'): string {
  const text = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return text.trim() || fallback;
}

function say(text: string, level: 'info' | 'warn' | 'error'): void {
  try {
    actions.toast(text, level);
  } catch {
    // no toast host yet: nothing more can be done here
  }
}

export function notify(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
  say(text, level);
}

/* ───────── file tree ───────── */

export const TREE_KEY = 'uc.tree.v1';
const MAX_PROJECTS = 12;
const MAX_FOLDERS = 400;

/** folders shown open in the file tree */
export const openFolders = signal<ReadonlySet<WsPath>>(new Set());
/** the row the keyboard is on */
export const treeCursor = signal<WsPath | null>(null);
/** folders made in this visit that have no file in them yet; the store lists files only, so the tree keeps them itself */
export const madeFolders = signal<readonly WsPath[]>([]);

type Store = Pick<Storage, 'getItem' | 'setItem'>;

function storage(): Store | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Reads the saved open folders of every project. Anything unreadable counts as nothing saved. */
export function parseOpenFolders(raw: string | null | undefined): Map<string, WsPath[]> {
  const out = new Map<string, WsPath[]>();
  if (!raw) return out;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return out;
    for (const [id, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) out.set(id, value.filter((item): item is string => typeof item === 'string').slice(0, MAX_FOLDERS));
    }
  } catch {
    // not JSON
  }
  return out;
}

/** Adds one project's open folders to what was saved, newest last, keeping only the latest few projects. */
export function mergeOpenFolders(saved: Map<string, WsPath[]>, workspaceId: string, open: Iterable<WsPath>): Record<string, WsPath[]> {
  const next = new Map(saved);
  next.delete(workspaceId);
  next.set(workspaceId, [...open].sort().slice(0, MAX_FOLDERS));
  return Object.fromEntries([...next].slice(-MAX_PROJECTS));
}

export function loadOpenFolders(workspaceId: string, store: Store | null = storage()): ReadonlySet<WsPath> {
  try {
    return new Set(parseOpenFolders(store?.getItem(TREE_KEY)).get(workspaceId) ?? []);
  } catch {
    return new Set();
  }
}

export function saveOpenFolders(workspaceId: string, open: Iterable<WsPath>, store: Store | null = storage()): void {
  try {
    if (!store) return;
    store.setItem(TREE_KEY, JSON.stringify(mergeOpenFolders(parseOpenFolders(store.getItem(TREE_KEY)), workspaceId, open)));
  } catch {
    // storage full or switched off: the tree still works, it just starts closed next time
  }
}

/* ───────── panel sizes ───────── */

/** the desktop panel sizes; the handles write here while they are dragged and save when they are let go */
export const layoutSizes = signal<LayoutSizes>(loadLayout());

/** true while files are being dragged over the window */
export const draggingFiles = signal(false);
