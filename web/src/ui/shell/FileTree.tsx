/**
 * The file tree. The store hands over a flat list of files; folders are derived from it (tree.ts).
 * Only the rows of open folders exist, and of those only the ones on screen are drawn, so 10,000 files stay smooth.
 *
 * The tree is one tab stop. Arrow keys move a cursor through it; the cursor row's "more" button is the next tab stop.
 */
import { computed } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ChangedFile, WsPath } from '../../contracts';
import { actions, activePath, changes, context, files, filesLoading, support, workspace } from '../../state/store';
import { openDiff, showFile } from '../editor/tabs';
import { Icon } from '../icons';
import { Menu } from '../kit';
import type { MenuItem } from '../kit';
import { FileGlyph, Glyph } from './glyphs';
import { menuKeys } from './menuKeys';
import { loadOpenFolders, madeFolders, notify, openFolders, saveOpenFolders, shellDialog, treeCursor } from './state';
import { buildTree, flattenTree, foldersWithChanges, rowWindow, scrollToRow, targetDir, treeKey, withAncestorsOpen } from './tree';
import type { TreeRow } from './tree';
import { isPhone } from './viewport';
import './tree.css';

const STATUS_LETTER: Record<ChangedFile['status'], string> = { added: 'A', modified: 'M', deleted: 'D' };
const STATUS_WORD: Record<ChangedFile['status'], string> = { added: 'added', modified: 'changed', deleted: 'deleted' };

let lastPinned: ReadonlySet<WsPath> = new Set();
/** Files pinned to the chat context. Keeps its identity while the set is the same, since the context report changes often. */
const pinnedPaths = computed<ReadonlySet<WsPath>>(() => {
  const next = (context.value?.pinnedFiles ?? []).map((item) => item.path);
  if (next.length !== lastPinned.size || next.some((path) => !lastPinned.has(path))) lastPinned = new Set(next);
  return lastPinned;
});

async function copyPath(path: WsPath): Promise<void> {
  try {
    await navigator.clipboard.writeText(path);
    notify('Path copied.');
  } catch {
    notify('The browser did not allow copying. Select the path and copy it by hand.', 'warn');
  }
}

function rowItems(row: TreeRow, canWrite: boolean, pinned: boolean): MenuItem[] {
  if (row.ghost) {
    return [
      { id: 'diff', label: 'Show what was deleted', icon: 'changes' },
      { id: 'copy', label: 'Copy path', icon: 'copy' },
    ];
  }
  const items: MenuItem[] = [
    { id: 'new-file', label: 'New file', icon: 'file', disabled: !canWrite },
    { id: 'new-folder', label: 'New folder', icon: 'folder', disabled: !canWrite },
    { id: 'rename', label: 'Rename', icon: 'pencil', disabled: !canWrite },
    { id: 'delete', label: 'Delete', icon: 'trash', danger: true, disabled: !canWrite },
  ];
  if (row.kind === 'file') items.push({ id: 'pin', label: pinned ? 'Unpin from chat context' : 'Pin to chat context', icon: 'pin' });
  items.push({ id: 'copy', label: 'Copy path', icon: 'copy' });
  return items;
}

function onRowAction(row: TreeRow, id: string, pinned: boolean): void {
  const isDir = row.kind === 'dir';
  if (id === 'new-file') shellDialog.value = { kind: 'new-file', dir: targetDir(row) };
  else if (id === 'new-folder') shellDialog.value = { kind: 'new-folder', dir: targetDir(row) };
  else if (id === 'rename') shellDialog.value = { kind: 'rename', path: row.path, isDir };
  else if (id === 'delete') shellDialog.value = { kind: 'delete', path: row.path, isDir };
  else if (id === 'copy') void copyPath(row.path);
  else if (id === 'diff') void openDiff(row.path);
  else if (id === 'pin') {
    if (pinned) actions.unpinFile(row.path);
    else void actions.pinFile(row.path);
  }
}

/**
 * Places a row's menu. The kit Menu opens under its button inside the scrolling list, where it would be cut off
 * near the bottom; here it is pinned to the window instead and flips upward when there is more room above.
 */
function placeMenu(box: HTMLElement, items: number, itemHeight: number): void {
  const trigger = box.querySelector<HTMLElement>('.menu-trigger');
  if (!trigger) return;
  const rect = trigger.getBoundingClientRect();
  const need = items * itemHeight + 14;
  const below = window.innerHeight - rect.bottom - 12;
  const above = rect.top - 12;
  const up = below < need && above > below;
  box.style.setProperty('--menu-top', up ? 'auto' : `${Math.round(rect.bottom + 4)}px`);
  box.style.setProperty('--menu-bottom', up ? `${Math.round(window.innerHeight - rect.top + 4)}px` : 'auto');
  box.style.setProperty('--menu-right', `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`);
  box.style.setProperty('--menu-max', `${Math.max(120, Math.round(up ? above : below))}px`);
}

function RowMenu(props: { row: TreeRow; canWrite: boolean; pinned: boolean; itemHeight: number }) {
  const { row } = props;
  const items = rowItems(row, props.canWrite, props.pinned);
  const place = (event: Event): void => placeMenu(event.currentTarget as HTMLElement, items.length, props.itemHeight);
  return (
    <span class="tree-more" data-items={items.length} onPointerDownCapture={place} onKeyDownCapture={place} onKeyDown={menuKeys} onClick={(event) => event.stopPropagation()}>
      <Menu label={`More actions for ${row.name}`} items={items} onSelect={(id) => onRowAction(row, id, props.pinned)} align="right">
        <Icon name="more" size={16} />
      </Menu>
    </span>
  );
}

export function FileTree() {
  const project = workspace.value;
  const list = files.value;
  const changed = changes.value;
  const active = activePath.value;
  const open = openFolders.value;
  const cursorPath = treeCursor.value;
  const made = madeFolders.value;
  const pinned = pinnedPaths.value;
  const coarse = support.value.touch || isPhone.value;
  const rowHeight = coarse ? 44 : 28;
  const canWrite = project?.caps.write !== false;
  const projectId = project?.id ?? '';

  const statusOf = useMemo(() => new Map(changed.map((change) => [change.path, change.status])), [changed]);
  const ghosts = useMemo(() => changed.filter((change) => change.status === 'deleted').map((change) => change.path), [changed]);
  const changedFolders = useMemo(() => foldersWithChanges(changed.map((change) => change.path)), [changed]);
  const root = useMemo(() => buildTree(list, { dirs: made, ghosts }), [list, made, ghosts]);
  const rows = useMemo(() => flattenTree(root, open), [root, open]);

  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 0 });
  const frame = useRef(0);

  // each project has its own open folders; they come back when it is opened again
  useLayoutEffect(() => {
    openFolders.value = loadOpenFolders(projectId);
    treeCursor.value = null;
    madeFolders.value = [];
  }, [projectId]);
  useEffect(() => {
    if (projectId) saveOpenFolders(projectId, open);
  }, [projectId, open]);

  // the list is measured, not assumed: the sidebar can be resized and the phone can rotate
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = (): void => setView((old) => (old.height === el.clientHeight ? old : { top: el.scrollTop, height: el.clientHeight }));
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, []);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const onScroll = (): void => {
    const el = scroller.current;
    if (!el || frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      // redraw only when the first row on screen changes, not on every pixel
      setView((old) => (Math.floor(old.top / rowHeight) === Math.floor(el.scrollTop / rowHeight) && old.height === el.clientHeight ? old : { top: el.scrollTop, height: el.clientHeight }));
      const openMenu = el.querySelector<HTMLElement>('.tree-more:has([aria-expanded="true"])');
      if (openMenu) placeMenu(openMenu, Number(openMenu.dataset.items) || 6, coarse ? 44 : 34);
    });
  };

  const bringIntoView = (index: number): void => {
    const el = scroller.current;
    if (!el || index < 0) return;
    const top = scrollToRow(index, el.scrollTop, el.clientHeight, rowHeight);
    if (top !== el.scrollTop) el.scrollTop = top;
  };

  // opening a file anywhere in the app opens the folders above it here and scrolls to it
  const shown = useRef<WsPath | null>(null);
  useEffect(() => {
    if (!active) {
      shown.current = null;
      return;
    }
    const next = withAncestorsOpen(openFolders.peek(), active);
    if (next !== openFolders.peek()) {
      openFolders.value = next;
      return;
    }
    if (shown.current === active) return;
    const index = rows.findIndex((row) => row.path === active);
    if (index < 0) return;
    shown.current = active;
    bringIntoView(index);
  }, [active, rows]);

  const toggle = (path: WsPath): void => {
    const next = new Set(openFolders.peek());
    if (!next.delete(path)) next.add(path);
    openFolders.value = next;
  };

  const pick = (row: TreeRow): void => {
    treeCursor.value = row.path;
    if (row.kind === 'dir') toggle(row.path);
    else if (row.ghost) void openDiff(row.path);
    else void showFile(row.path);
  };

  const cursorIndex = cursorPath === null ? -1 : rows.findIndex((row) => row.path === cursorPath);
  const cursorRow = cursorIndex >= 0 ? rows[cursorIndex]! : null;

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.target !== event.currentTarget) return;
    const row = cursorRow;
    const move = treeKey(rows, cursorIndex, event.key);
    if (move) {
      event.preventDefault();
      if (move.toggle !== undefined) toggle(move.toggle);
      const target = rows[move.index];
      if (target) treeCursor.value = target.path;
      bringIntoView(move.index);
      return;
    }
    if (!row) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      pick(row);
    } else if (event.key === 'F2' && canWrite && !row.ghost) {
      event.preventDefault();
      shellDialog.value = { kind: 'rename', path: row.path, isDir: row.kind === 'dir' };
    } else if (event.key === 'Delete' && canWrite && !row.ghost) {
      event.preventDefault();
      shellDialog.value = { kind: 'delete', path: row.path, isDir: row.kind === 'dir' };
    } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault();
      openRowMenu(scroller.current?.querySelector<HTMLElement>('.tree-row.is-cursor') ?? null);
    }
  };

  const openRowMenu = (rowEl: HTMLElement | null): void => {
    const box = rowEl?.querySelector<HTMLElement>('.tree-more');
    const trigger = box?.querySelector<HTMLElement>('.menu-trigger');
    if (!box || !trigger) return;
    placeMenu(box, Number(box.dataset.items) || 6, coarse ? 44 : 34);
    trigger.focus();
    trigger.click();
  };

  const win = rowWindow(view.top, view.height, rowHeight, rows.length);
  const dir = targetDir(cursorRow);

  return (
    <div class="tree">
      <div class="tree-tools" role="toolbar" aria-label="File actions">
        <span class="tree-tools-name" title={project?.name}>
          {project?.name ?? 'Files'}
        </span>
        <button class="icon-btn" aria-label="New file" title="New file" disabled={!canWrite} onClick={() => (shellDialog.value = { kind: 'new-file', dir })}>
          <Glyph name="file-plus" size={17} />
        </button>
        <button class="icon-btn" aria-label="New folder" title="New folder" disabled={!canWrite} onClick={() => (shellDialog.value = { kind: 'new-folder', dir })}>
          <Glyph name="folder-plus" size={17} />
        </button>
        <button class="icon-btn" aria-label="Refresh files" title="Refresh files" onClick={() => void actions.refreshFiles()}>
          <Icon name="refresh" size={17} />
        </button>
        <button class="icon-btn" aria-label="Collapse all folders" title="Collapse all folders" disabled={!open.size} onClick={() => (openFolders.value = new Set())}>
          <Glyph name="collapse" size={17} />
        </button>
      </div>

      <div
        ref={scroller}
        class="tree-list scroll"
        role="tree"
        aria-label={`Files of ${project?.name ?? 'the project'}`}
        tabIndex={0}
        aria-activedescendant={cursorIndex >= win.start && cursorIndex < win.end ? `tree-row-${cursorIndex}` : undefined}
        style={{ '--tree-row-h': `${rowHeight}px` }}
        onScroll={onScroll}
        onKeyDown={onKeyDown}
        onFocus={(event) => {
          if (event.target === event.currentTarget && cursorIndex < 0 && rows.length) treeCursor.value = (rows.find((row) => row.path === active) ?? rows[0]!).path;
        }}
      >
        {rows.length ? (
          <div class="tree-sizer" role="none" style={{ height: `${win.total}px` }}>
            <div class="tree-window" role="none" style={{ top: `${win.offset}px` }}>
              {rows.slice(win.start, win.end).map((row, offset) => {
                const index = win.start + offset;
                const status = statusOf.get(row.path);
                const isDir = row.kind === 'dir';
                const isPinned = pinned.has(row.path);
                return (
                  <div
                    key={row.path}
                    id={`tree-row-${index}`}
                    role="treeitem"
                    aria-level={row.depth + 1}
                    aria-expanded={isDir ? row.open : undefined}
                    aria-selected={row.path === active}
                    aria-label={`${row.name}${status ? `, ${STATUS_WORD[status]}` : ''}${isPinned ? ', pinned to chat' : ''}`}
                    class={`tree-row${row.path === active ? ' is-active' : ''}${index === cursorIndex ? ' is-cursor' : ''}${row.ghost ? ' is-ghost' : ''}`}
                    style={{ paddingLeft: `${8 + row.depth * 14}px` }}
                    title={row.path}
                    onClick={() => pick(row)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      treeCursor.value = row.path;
                      openRowMenu(event.currentTarget as HTMLElement);
                    }}
                  >
                    <span class="tree-twist">{isDir ? <Icon name={row.open ? 'chevron-down' : 'chevron-right'} size={14} /> : null}</span>
                    {isDir ? <Icon name={row.open ? 'folder-open' : 'folder'} size={16} class="tree-glyph tint-folder" /> : <FileGlyph path={row.path} />}
                    <span class="tree-name">{row.name}</span>
                    {isPinned ? <Icon name="pin" size={13} class="tree-pin" /> : null}
                    {status ? <span class={`tree-mark ${status}`}>{STATUS_LETTER[status]}</span> : isDir && changedFolders.has(row.path) ? <i class="tree-dot" /> : null}
                    <RowMenu row={row} canWrite={canWrite} pinned={isPinned} itemHeight={coarse ? 44 : 34} />
                  </div>
                );
              })}
            </div>
          </div>
        ) : filesLoading.value ? (
          <div class="shell-empty">
            <i class="shell-spin" />
            <p>Reading the files</p>
          </div>
        ) : (
          <div class="shell-empty">
            <Icon name="folder-open" size={28} />
            <p>
              <strong>No files yet.</strong>
            </p>
            <p>Make one here, or ask the agent to start the project.</p>
            {canWrite ? (
              <button class="btn" onClick={() => (shellDialog.value = { kind: 'new-file', dir: '' })}>
                New file
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
