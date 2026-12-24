/**
 * The file tree as data: builds folders from the flat file list, flattens what is open into rows,
 * and works out which rows are on screen. No DOM here, so it can be tested alone and stays fast with 10,000 files.
 */
import type { FileKind, WsPath } from '../../contracts';
import { ancestors } from './paths';

export interface TreeNode {
  name: string;
  /** "" for the root */
  path: WsPath;
  kind: FileKind;
  /** folders only: folders first, then files, each by name */
  children: TreeNode[];
  /** a file the agent deleted, kept in the tree so the change can be seen */
  ghost: boolean;
}

export interface TreeRow {
  path: WsPath;
  name: string;
  kind: FileKind;
  /** 0 for entries of the root */
  depth: number;
  /** folders only */
  open: boolean;
  ghost: boolean;
}

export interface TreeSource {
  path: WsPath;
  kind?: FileKind;
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function byKindThenName(a: TreeNode, b: TreeNode): number {
  if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
  return collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/**
 * Builds the tree. `entries` is the store's file list; folders are derived from the paths, and entries that are
 * folders themselves (kind "dir") are kept, so an empty folder shows once the store lists it.
 * `extraDirs` are folders to show even though nothing is in them yet; `ghosts` are deleted files.
 */
export function buildTree(entries: readonly TreeSource[], extra: { dirs?: readonly WsPath[]; ghosts?: readonly WsPath[] } = {}): TreeNode {
  const root: TreeNode = { name: '', path: '', kind: 'dir', children: [], ghost: false };
  const dirs = new Map<WsPath, TreeNode>([['', root]]);
  const seen = new Set<WsPath>();

  const dir = (path: WsPath): TreeNode => {
    const known = dirs.get(path);
    if (known) return known;
    const cut = path.lastIndexOf('/');
    const node: TreeNode = { name: path.slice(cut + 1), path, kind: 'dir', children: [], ghost: false };
    dirs.set(path, node);
    dir(cut < 0 ? '' : path.slice(0, cut)).children.push(node);
    return node;
  };

  const file = (path: WsPath, ghost: boolean): void => {
    if (!path || seen.has(path) || dirs.has(path)) return;
    seen.add(path);
    const cut = path.lastIndexOf('/');
    dir(cut < 0 ? '' : path.slice(0, cut)).children.push({ name: path.slice(cut + 1), path, kind: 'file', children: [], ghost });
  };

  for (const entry of entries) {
    if (entry.kind === 'dir') {
      if (entry.path && !seen.has(entry.path)) dir(entry.path);
    } else {
      file(entry.path, false);
    }
  }
  for (const path of extra.dirs ?? []) if (path && !seen.has(path)) dir(path);
  for (const path of extra.ghosts ?? []) file(path, true);

  for (const node of dirs.values()) if (node.children.length > 1) node.children.sort(byKindThenName);
  return root;
}

/** The rows to draw: every entry whose parents are all open, in display order. Closed folders are not walked. */
export function flattenTree(root: TreeNode, open: ReadonlySet<WsPath>): TreeRow[] {
  const rows: TreeRow[] = [];
  const walk = (node: TreeNode, depth: number): void => {
    for (const child of node.children) {
      const isOpen = child.kind === 'dir' && open.has(child.path);
      rows.push({ path: child.path, name: child.name, kind: child.kind, depth, open: isOpen, ghost: child.ghost });
      if (isOpen) walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return rows;
}

export interface RowWindow {
  /** first row to draw */
  start: number;
  /** one past the last row to draw */
  end: number;
  /** where the first drawn row sits, in px from the top of the list */
  offset: number;
  /** height of the whole list in px */
  total: number;
}

/** Which rows of a fixed-height list are on screen, plus a few above and below so a scroll never shows a gap. */
export function rowWindow(scrollTop: number, viewport: number, rowHeight: number, count: number, overscan = 8): RowWindow {
  const total = count * rowHeight;
  if (count <= 0 || rowHeight <= 0) return { start: 0, end: 0, offset: 0, total: 0 };
  const top = Math.min(Math.max(0, scrollTop), Math.max(0, total - viewport));
  const start = Math.max(0, Math.floor(top / rowHeight) - overscan);
  const end = Math.min(count, Math.ceil((top + Math.max(0, viewport)) / rowHeight) + overscan);
  return { start, end: Math.max(start, end), offset: start * rowHeight, total };
}

/** The scroll position that brings row `index` fully into view, or the current one when it already is. */
export function scrollToRow(index: number, scrollTop: number, viewport: number, rowHeight: number): number {
  const top = index * rowHeight;
  if (top < scrollTop) return top;
  if (top + rowHeight > scrollTop + viewport) return top + rowHeight - viewport;
  return scrollTop;
}

/** Returns `open` with every folder above `path` added, or the same set when nothing was missing. */
export function withAncestorsOpen(open: ReadonlySet<WsPath>, path: WsPath): ReadonlySet<WsPath> {
  const missing = ancestors(path).filter((dirPath) => !open.has(dirPath));
  return missing.length ? new Set([...open, ...missing]) : open;
}

/** Every folder that has a changed file somewhere inside it. */
export function foldersWithChanges(changed: readonly WsPath[]): Set<WsPath> {
  const out = new Set<WsPath>();
  for (const path of changed) for (const dirPath of ancestors(path)) out.add(dirPath);
  return out;
}

/** The folder a new file or folder goes into when this row is the one picked: the folder itself, or a file's parent. */
export function targetDir(row: Pick<TreeRow, 'path' | 'kind'> | null): WsPath {
  if (!row) return '';
  if (row.kind === 'dir') return row.path;
  const cut = row.path.lastIndexOf('/');
  return cut < 0 ? '' : row.path.slice(0, cut);
}

/**
 * Where the keyboard moves the cursor in the tree.
 * Returns the row index to go to and, when a folder should open or close, its path.
 */
export function treeKey(rows: readonly TreeRow[], index: number, key: string): { index: number; toggle?: WsPath } | null {
  if (!rows.length) return null;
  const at = Math.min(Math.max(index, 0), rows.length - 1);
  const row = rows[at]!;
  switch (key) {
    case 'ArrowDown':
      return { index: Math.min(rows.length - 1, index < 0 ? 0 : at + 1) };
    case 'ArrowUp':
      return { index: Math.max(0, at - 1) };
    case 'Home':
      return { index: 0 };
    case 'End':
      return { index: rows.length - 1 };
    case 'ArrowRight':
      if (row.kind !== 'dir') return { index: at };
      if (!row.open) return { index: at, toggle: row.path };
      return { index: rows[at + 1] && rows[at + 1]!.depth > row.depth ? at + 1 : at };
    case 'ArrowLeft': {
      if (row.kind === 'dir' && row.open) return { index: at, toggle: row.path };
      for (let i = at - 1; i >= 0; i--) if (rows[i]!.depth < row.depth) return { index: i };
      return { index: at };
    }
    default:
      return null;
  }
}
