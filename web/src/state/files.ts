/** The project part of the store: opening and closing a project, the file list, the editor tabs and search. */
import type { Workspace, WorkspaceKind, WsPath } from '../contracts';
import { APP_NAME, WorkspaceError } from '../contracts';
import { normalizePath } from '../engine';
import {
  TEMPLATES,
  connectBridge,
  createBrowserWorkspace,
  describeImport,
  exportZipBlob,
  forgetWorkspace,
  importDirectoryHandle,
  importFileList,
  importGitHub as importFromGitHub,
  importZip,
  kvDel,
  kvGet,
  kvSet,
  listRecents,
  openBrowserWorkspace,
  pickLocalFolder,
  rememberWorkspace,
  reopenLocalFolder,
  searchWorkspace,
  templateFiles,
} from '../workspace';
import { app, attempt, debounce, explain, isAbort, toast } from './app';
import { closePreview, refreshPreview } from './preview';
import * as s from './store';

const LAST_KEY = 'lastWorkspace';
const AUTOSAVE_MS = 800;
const MAX_SEARCH_MATCHES = 500;

/** What the agent part does when a project opens and closes. Set by wire.ts, so this file does not import it. */
export const hooks = {
  opened: async (_ws: Workspace): Promise<void> => undefined,
  closing: async (): Promise<void> => undefined,
};

let unsubscribe: (() => void) | null = null;
let treeRun = 0;
let searchAbort: AbortController | null = null;
const saveTimers = new Map<WsPath, ReturnType<typeof setTimeout>>();
/** content this file wrote itself, so the change notice for it is not read back from disk */
const ownWrites = new Map<WsPath, string>();
/** tabs whose file changed on disk while they held unsaved edits: these are never auto-saved */
const conflicted = new Set<WsPath>();

const isUnder = (path: WsPath, root: WsPath): boolean => root === '' || path === root || path.startsWith(`${root}/`);
const cleanPath = (path: string): WsPath | null => {
  const r = normalizePath(path);
  return r.ok && r.path !== '' ? r.path : null;
};
const findTab = (path: WsPath): s.Tab | undefined => s.tabs.value.find((t) => t.path === path);
const patchTab = (path: WsPath, patch: Partial<s.Tab>): void => {
  s.tabs.value = s.tabs.value.map((t) => (t.path === path ? { ...t, ...patch } : t));
};

/* ───────── opening and closing ───────── */

async function refreshRecents(list?: Awaited<ReturnType<typeof listRecents>>): Promise<void> {
  try {
    const entries = list ?? (await listRecents());
    s.recents.value = entries.map((r) => ({ id: r.id, name: r.name, kind: r.kind, opened: r.opened, ...(r.detail ? { detail: r.detail } : {}) }));
  } catch {
    // the list of recent projects is a convenience; opening still works without it
  }
}

export const loadRecents = (): Promise<void> => refreshRecents();

export async function useWorkspace(ws: Workspace): Promise<void> {
  await closeCurrent();
  app.ws = ws;
  s.workspace.value = { id: ws.id, name: ws.name, kind: ws.kind, caps: ws.caps };
  document.title = `${ws.name} · ${APP_NAME}`;
  unsubscribe = ws.onChange(onWorkspaceChange);
  s.ui.pane.value = 'chat';
  if (s.ui.dialog.value === 'github' || s.ui.dialog.value === 'new-project') s.ui.dialog.value = null;

  const detail = 'detail' in ws && typeof ws.detail === 'string' ? ws.detail : undefined;
  void rememberWorkspace({ id: ws.id, name: ws.name, kind: ws.kind, ...(detail ? { detail } : {}) })
    .then(refreshRecents)
    .catch(() => undefined);
  if (ws.kind !== 'bridge') void kvSet(LAST_KEY, { id: ws.id, kind: ws.kind }).catch(() => undefined);

  void refreshFiles();
  await hooks.opened(ws);
}

async function closeCurrent(): Promise<void> {
  const ws = app.ws;
  if (!ws) return;
  await hooks.closing();
  await saveAllTabs();
  unsubscribe?.();
  unsubscribe = null;
  searchAbort?.abort();
  searchAbort = null;
  for (const timer of saveTimers.values()) clearTimeout(timer);
  saveTimers.clear();
  ownWrites.clear();
  conflicted.clear();
  treeRun++;
  app.ws = null;

  closePreview();
  s.workspace.value = null;
  s.files.value = [];
  s.filesLoading.value = false;
  s.tabs.value = [];
  s.activePath.value = null;
  s.reveal.value = null;
  s.searchResults.value = { query: '', matches: [], truncated: false, busy: false };
  s.ui.busy.value = null;
  document.title = APP_NAME;
  try {
    await ws.close();
  } catch {
    // nothing more can be done with a workspace that fails to close
  }
}

export async function closeWorkspace(): Promise<void> {
  await closeCurrent();
  await kvDel(LAST_KEY).catch(() => undefined);
}

export async function openLocalFolder(): Promise<void> {
  await attempt('That folder could not be opened.', async () => {
    const ws = await pickLocalFolder();
    if (ws) await useWorkspace(ws);
  });
}

export async function newProject(name: string, template: string): Promise<void> {
  await attempt('The project could not be created.', async () => {
    const clean = name.trim() || 'My project';
    const chosen = TEMPLATES.find((t) => t.id === template) ?? TEMPLATES[0]!;
    await useWorkspace(await createBrowserWorkspace(clean, templateFiles(chosen.id, clean)));
  });
}

export async function importGitHub(url: string, token?: string): Promise<void> {
  const typed = token?.trim();
  s.ui.busy.value = { text: 'Reading the repository…', done: 0, total: 0 };
  await attempt('That repository could not be imported.', async () => {
    const ws = await importFromGitHub(url, {
      ...(typed ? { token: typed } : {}),
      onProgress: (p) => {
        s.ui.busy.value = { text: p.phase === 'listing' ? 'Reading the repository…' : 'Downloading files…', done: p.done, total: p.total };
      },
    });
    s.ui.busy.value = null;
    if (ws.importReport) toast(describeImport(ws.importReport));
    await useWorkspace(ws);
  });
  s.ui.busy.value = null;
}

export async function importFiles(items: File[] | FileSystemDirectoryHandle): Promise<void> {
  s.ui.busy.value = { text: 'Reading the files…', done: 0, total: 0 };
  await attempt('Those files could not be opened.', async () => {
    let ws;
    if (Array.isArray(items)) {
      const first = items[0];
      if (!first) return;
      ws = items.length === 1 && /\.zip$/i.test(first.name) ? await importZip(first, first.name.replace(/\.zip$/i, '')) : await importFileList(items);
    } else {
      ws = await importDirectoryHandle(items);
    }
    s.ui.busy.value = null;
    if (ws.importReport) toast(describeImport(ws.importReport));
    await useWorkspace(ws);
  });
  s.ui.busy.value = null;
}

export async function openRecent(id: string): Promise<void> {
  const recent = s.recents.value.find((r) => r.id === id);
  if (!recent) return;
  await attempt('That project could not be opened.', async () => {
    if (recent.kind === 'local') {
      const result = await reopenLocalFolder(id);
      if (result.status === 'ready') {
        await useWorkspace(result.workspace);
      } else if (result.status === 'needs_click') {
        toast(`Tap "${result.name}" once more to let this page use the folder again.`, 'info');
      } else if (result.status === 'denied') {
        toast(`This page was not allowed to use "${result.name}". Open it again and choose Allow.`, 'warn');
      } else {
        toast('That folder is no longer there. It was removed from the list.', 'warn');
        await forgetWorkspace(id);
        await refreshRecents();
      }
      return;
    }
    if (recent.kind === 'bridge') {
      if (!app.bridge) {
        toast('That project lives on your computer. Start the bridge there and open the link it prints.', 'info');
        return;
      }
      await useWorkspace(await connectBridge(app.bridge.origin, app.bridge.token));
      return;
    }
    await useWorkspace(await openBrowserWorkspace(id));
  });
}

export async function forgetRecent(id: string): Promise<void> {
  await attempt('That project could not be removed.', async () => {
    if (app.ws?.id === id) await closeWorkspace();
    await forgetWorkspace(id);
    await refreshRecents();
  });
}

/** Opens the project that was open last time, when that needs no question to the user. */
export async function resumeLast(): Promise<boolean> {
  try {
    const last = await kvGet<{ id?: unknown; kind?: unknown }>(LAST_KEY);
    if (!last || typeof last.id !== 'string') return false;
    const kind = last.kind as WorkspaceKind;
    if (kind === 'browser' || kind === 'github') {
      await useWorkspace(await openBrowserWorkspace(last.id));
      return true;
    }
    if (kind === 'local') {
      const result = await reopenLocalFolder(last.id);
      if (result.status !== 'ready') return false;
      await useWorkspace(result.workspace);
      return true;
    }
  } catch {
    // the project may have been erased since; the welcome screen is the right place to be
  }
  return false;
}

export async function exportZip(): Promise<void> {
  const ws = app.ws;
  if (!ws) return;
  s.ui.busy.value = { text: 'Packing the project…', done: 0, total: 0 };
  await attempt('The project could not be exported.', async () => {
    await saveAllTabs();
    const blob = await exportZipBlob(ws);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${ws.name.replace(/[^\p{L}\p{N} ._-]+/gu, '-') || 'project'}.zip`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  });
  s.ui.busy.value = null;
}

/* ───────── the file list ───────── */

interface Rescannable {
  rescan(): Promise<unknown>;
}
const canRescan = (ws: Workspace): ws is Workspace & Rescannable => typeof (ws as Partial<Rescannable>).rescan === 'function';

/** Reads the file list again. With `outside`, a folder on disk is first checked for changes made by other programs. */
export async function refreshFiles(outside = false): Promise<void> {
  const ws = app.ws;
  if (!ws) return;
  const run = ++treeRun;
  if (s.files.value.length === 0) s.filesLoading.value = true;
  try {
    if (outside && canRescan(ws)) await ws.rescan();
    const list = await ws.tree();
    if (run === treeRun && app.ws === ws) s.files.value = list;
  } catch (e) {
    if (run === treeRun && app.ws === ws && !isAbort(e)) toast(`The file list could not be read. ${explain(e)}`, 'error');
  } finally {
    if (run === treeRun) s.filesLoading.value = false;
  }
}

const scheduleTree = debounce(() => void refreshFiles(), 150);
const schedulePreview = debounce(() => void refreshPreview(), 400);

function onWorkspaceChange(paths: WsPath[]): void {
  scheduleTree();
  void reloadTabs(paths);
  if (s.preview.value) schedulePreview();
}

/** Brings open tabs up to date with the disk. Unsaved edits are never thrown away. */
async function reloadTabs(paths: WsPath[]): Promise<void> {
  const ws = app.ws;
  if (!ws) return;
  const affected = s.tabs.value.filter((t) => paths.some((p) => isUnder(t.path, p))).map((t) => t.path);
  for (const path of affected) {
    const written = ownWrites.get(path);
    if (written !== undefined) {
      ownWrites.delete(path);
      continue;
    }
    let text: string | null;
    try {
      text = await ws.readText(path);
    } catch (e) {
      if (!(e instanceof WorkspaceError) || e.code !== 'not_found') continue;
      text = null;
    }
    if (app.ws !== ws) return;
    const tab = findTab(path);
    if (!tab || tab.placeholder !== undefined) continue;
    const dirty = tab.content !== tab.saved;
    if (text === null) {
      if (!dirty) dropTab(path);
    } else if (text !== tab.saved) {
      if (!dirty) {
        patchTab(path, { content: text, saved: text, revision: tab.revision + 1 });
      } else {
        patchTab(path, { saved: text });
        if (!conflicted.has(path)) {
          conflicted.add(path);
          toast(`${path} changed on disk while you were editing it. Your text is kept; saving it will replace that change.`, 'warn');
        }
      }
    }
  }
}

/* ───────── tabs ───────── */

export async function openFile(path: WsPath, line?: number): Promise<void> {
  const ws = app.ws;
  if (!ws) return;
  const p = cleanPath(path);
  if (p === null) {
    toast('That path cannot be opened.', 'error');
    return;
  }
  if (!findTab(p)) {
    let tab: s.Tab;
    try {
      const text = await ws.readText(p);
      tab = { path: p, content: text, saved: text, readOnly: !ws.caps.write, revision: 0 };
    } catch (e) {
      const code = e instanceof WorkspaceError ? e.code : '';
      if (code !== 'binary' && code !== 'too_large') {
        toast(code === 'not_found' ? `${p} is not there any more.` : `${p} could not be opened. ${explain(e)}`, 'error');
        return;
      }
      const placeholder = code === 'binary' ? 'This file is not text, so it cannot be shown here.' : 'This file is larger than 2 MB, so it is not opened in the editor.';
      tab = { path: p, content: '', saved: '', readOnly: true, revision: 0, placeholder };
    }
    if (app.ws !== ws) return;
    if (!findTab(p)) s.tabs.value = [...s.tabs.value, tab];
  }
  s.activePath.value = p;
  if (line !== undefined && line > 0) s.reveal.value = { path: p, line };
  s.ui.pane.value = 'editor';
}

function dropTab(path: WsPath): void {
  const list = s.tabs.value;
  const at = list.findIndex((t) => t.path === path);
  if (at === -1) return;
  const timer = saveTimers.get(path);
  if (timer !== undefined) clearTimeout(timer);
  saveTimers.delete(path);
  conflicted.delete(path);
  const next = list.filter((t) => t.path !== path);
  s.tabs.value = next;
  if (s.activePath.value === path) s.activePath.value = (next[at] ?? next[at - 1])?.path ?? null;
  if (s.reveal.value?.path === path) s.reveal.value = null;
}

export function closeTab(path: WsPath): void {
  const tab = findTab(path);
  if (!tab) return;
  // unsaved text is written before the tab goes, unless that would overwrite a change made on disk
  if (tab.content !== tab.saved && !tab.readOnly && !conflicted.has(path)) void writeTab(path, tab.content);
  dropTab(path);
}

export function editTab(path: WsPath, content: string): void {
  const tab = findTab(path);
  if (!tab || tab.readOnly || tab.content === content) return;
  patchTab(path, { content });
  const pending = saveTimers.get(path);
  if (pending !== undefined) clearTimeout(pending);
  if (conflicted.has(path)) return;
  saveTimers.set(
    path,
    setTimeout(() => {
      saveTimers.delete(path);
      void saveTab(path);
    }, AUTOSAVE_MS),
  );
}

async function writeTab(path: WsPath, content: string): Promise<boolean> {
  const ws = app.ws;
  if (!ws) return false;
  ownWrites.set(path, content);
  const ok = await attempt(`${path} could not be saved.`, () => ws.writeText(path, content));
  if (!ok) ownWrites.delete(path);
  return ok;
}

export async function saveTab(path: WsPath): Promise<void> {
  const tab = findTab(path);
  if (!tab || tab.readOnly) return;
  const pending = saveTimers.get(path);
  if (pending !== undefined) clearTimeout(pending);
  saveTimers.delete(path);
  if (tab.content === tab.saved && !conflicted.has(path)) return;
  const content = tab.content;
  if (await writeTab(path, content)) {
    conflicted.delete(path);
    patchTab(path, { saved: content });
  }
}

/** Writes every tab with unsaved text. Called before the agent starts a turn, so it sees what the user sees. */
export async function saveAllTabs(): Promise<void> {
  for (const tab of s.tabs.value) {
    if (!tab.readOnly && tab.content !== tab.saved && !conflicted.has(tab.path)) await saveTab(tab.path);
  }
}

/* ───────── file operations ───────── */

export async function createFile(path: WsPath): Promise<void> {
  const ws = app.ws;
  const p = cleanPath(path);
  if (!ws) return;
  if (p === null) {
    toast('That name cannot be used.', 'error');
    return;
  }
  const ok = await attempt('The file could not be created.', async () => {
    if (await ws.stat(p)) throw new Error('There is already something with that name.');
    await ws.writeText(p, '');
  });
  if (ok) await openFile(p);
}

export async function createFolder(path: WsPath): Promise<void> {
  const ws = app.ws;
  const p = cleanPath(path);
  if (!ws) return;
  if (p === null) {
    toast('That name cannot be used.', 'error');
    return;
  }
  await attempt('The folder could not be created.', async () => {
    if (await ws.stat(p)) throw new Error('There is already something with that name.');
    await ws.mkdir(p);
  });
}

export async function renamePath(from: WsPath, to: WsPath): Promise<void> {
  const ws = app.ws;
  const a = cleanPath(from);
  const b = cleanPath(to);
  if (!ws) return;
  if (a === null || b === null) {
    toast('That name cannot be used.', 'error');
    return;
  }
  if (a === b) return;
  await attempt('That could not be renamed.', async () => {
    await saveAllTabs();
    if (await ws.stat(b)) throw new Error('There is already something with that name.');
    await ws.rename(a, b);
    const moved = (path: WsPath): WsPath => (path === a ? b : `${b}${path.slice(a.length)}`);
    s.tabs.value = s.tabs.value.map((t) => (isUnder(t.path, a) ? { ...t, path: moved(t.path) } : t));
    const active = s.activePath.value;
    if (active !== null && isUnder(active, a)) s.activePath.value = moved(active);
  });
}

export async function deletePath(path: WsPath): Promise<void> {
  const ws = app.ws;
  const p = cleanPath(path);
  if (!ws || p === null) return;
  await attempt('That could not be deleted.', async () => {
    for (const tab of s.tabs.value) {
      if (isUnder(tab.path, p)) dropTab(tab.path);
    }
    await ws.remove(p);
  });
}

/* ───────── search ───────── */

export async function search(query: string, opts: { regex?: boolean; caseSensitive?: boolean } = {}): Promise<void> {
  const ws = app.ws;
  searchAbort?.abort();
  searchAbort = null;
  if (!ws || query.trim() === '') {
    s.searchResults.value = { query: '', matches: [], truncated: false, busy: false };
    return;
  }
  const control = new AbortController();
  searchAbort = control;
  s.searchResults.value = { query, matches: [], truncated: false, busy: true };
  try {
    const found = await searchWorkspace(ws, query, { ...opts, maxMatches: MAX_SEARCH_MATCHES, signal: control.signal });
    if (searchAbort === control) s.searchResults.value = { query, matches: found.matches, truncated: found.truncated, busy: false };
  } catch (e) {
    if (searchAbort !== control) return;
    s.searchResults.value = { query, matches: [], truncated: false, busy: false };
    if (!isAbort(e)) toast(`The search could not be run. ${explain(e)}`, 'error');
  }
}
