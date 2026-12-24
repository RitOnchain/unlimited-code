/**
 * What the editor area shows: the file tabs from the store plus one tab of its own, the diff tab.
 *
 * The diff tab is a view of a change, not a file being edited, so it is kept here and not in the store's `tabs`.
 * There is one at a time: opening another change reuses it, like a preview tab.
 */
import { computed, effect, signal } from '@preact/signals';
import type { ChangedFile, WsPath } from '../../contracts';
import { actions, activePath, activeTab, changes, draft, reveal, tabs, ui } from '../../state/store';

export interface TabHead {
  path: WsPath;
  dirty: boolean;
  readOnly: boolean;
}

let lastHeads: TabHead[] = [];

/**
 * What the tab row draws. The store replaces `tabs` on every keystroke; this keeps the same array until a path,
 * an unsaved mark or a read-only mark really changes, so typing does not redraw the row.
 */
export const tabHeads = computed<TabHead[]>(() => {
  const next = tabs.value.map((tab) => ({ path: tab.path, dirty: tab.content !== tab.saved, readOnly: tab.readOnly }));
  const same =
    next.length === lastHeads.length &&
    next.every((head, i) => {
      const old = lastHeads[i]!;
      return old.path === head.path && old.dirty === head.dirty && old.readOnly === head.readOnly;
    });
  if (!same) lastHeads = next;
  return lastHeads;
});

/** the file whose change the diff tab shows; null when there is no diff tab */
export const diffPath = signal<WsPath | null>(null);
const diffInFront = signal(false);

export const diffChange = computed<ChangedFile | null>(() => {
  const path = diffPath.value;
  return path === null ? null : (changes.value.find((change) => change.path === path) ?? null);
});

/** true when the diff tab is the one on screen */
export const showingDiff = computed(() => diffInFront.value && diffChange.value !== null);

let openingDiff = 0;

// Whenever a file is opened or picked anywhere in the app, that file's tab wins over the diff tab.
effect(() => {
  void activePath.value;
  void reveal.value;
  if (!openingDiff) diffInFront.value = false;
});

// The change was undone or the conversation was cleared: nothing left to show.
effect(() => {
  if (diffPath.value !== null && diffChange.value === null) diffPath.value = null;
});

/** Shows the change to `path` in the diff tab. The file is opened behind it, so the diff has its current text. */
export async function openDiff(path: WsPath): Promise<void> {
  const change = changes.value.find((item) => item.path === path);
  if (!change) return;
  diffPath.value = path;
  diffInFront.value = true;
  ui.pane.value = 'editor';
  if (change.status === 'deleted' || tabs.value.some((tab) => tab.path === path)) return;
  openingDiff++;
  try {
    await actions.openFile(path);
  } finally {
    openingDiff--;
  }
  if (diffPath.value === path) {
    diffInFront.value = true;
    ui.pane.value = 'editor';
  }
}

export function closeDiff(): void {
  diffPath.value = null;
  diffInFront.value = false;
}

/** Brings the diff tab back in front. */
export function showDiff(): void {
  if (diffChange.value) diffInFront.value = true;
}

/** Opens a file in the editor, optionally at a line, and leaves the diff tab. */
export async function showFile(path: WsPath, line?: number): Promise<void> {
  diffInFront.value = false;
  ui.pane.value = 'editor';
  await actions.openFile(path, line);
}

/** Puts "@path " in the chat box, keeping what is already typed, and goes to the chat. */
export function askAbout(path: WsPath): void {
  const mention = `@${path}`;
  const typed = draft.value;
  if (!typed.includes(mention)) draft.value = typed.trim() ? `${typed.replace(/\s+$/, '')} ${mention} ` : `${mention} `;
  ui.pane.value = 'chat';
  focusChat();
}

/** Puts the cursor in the chat box when it is on screen. The chat panel owns the field; this only finds it. */
export function focusChat(): void {
  requestAnimationFrame(() => {
    const field = document.querySelector<HTMLElement>('.shell-agent textarea, .shell-agent [contenteditable="true"]');
    if (field && field.offsetParent !== null) field.focus();
  });
}

/** where the cursor is in the open file, for the status bar; null when no editor has focus */
export const cursorInfo = signal<{ path: WsPath; line: number; column: number; selected: number } | null>(null);

/** whether the open file has edits to undo or redo, for the bar above the phone keyboard */
export const historyInfo = signal({ undo: false, redo: false });

export type EditorCommand = 'undo' | 'redo' | 'tab' | 'save' | 'find' | 'focus';

/**
 * How the buttons outside the editor reach it. The editor is a chunk of its own that loads on demand, so it
 * registers itself here instead of being imported.
 */
export const editorCommand: { run: ((name: EditorCommand) => void) | null } = { run: null };

/** the note shown in place of the editor for a file that is not text; changes far less often than the tab itself */
export const activeNote = computed(() => activeTab.value?.placeholder);
