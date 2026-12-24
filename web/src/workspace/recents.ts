/** The short list of projects opened lately, for the welcome screen. Kept as one record in the "meta" store. */
import type { WorkspaceKind } from '../contracts';
import { deleteBrowserWorkspace } from './browser';
import { tx } from './db';
import { forgetLocalFolder } from './local';
import { deleteSessionsOf } from './sessions';

export interface RecentEntry {
  id: string;
  name: string;
  kind: WorkspaceKind;
  /** ms since the epoch */
  opened: number;
  /** for example "owner/repo, branch main" for a GitHub import */
  detail?: string;
}

const KEY = 'recents';
export const MAX_RECENTS = 12;
const KINDS: readonly string[] = ['local', 'browser', 'github', 'bridge'];

function isEntry(x: unknown): x is RecentEntry {
  if (typeof x !== 'object' || x === null) return false;
  const e = x as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    typeof e.name === 'string' &&
    typeof e.kind === 'string' &&
    KINDS.includes(e.kind) &&
    typeof e.opened === 'number' &&
    (e.detail === undefined || typeof e.detail === 'string')
  );
}

function clean(stored: unknown): RecentEntry[] {
  return Array.isArray(stored) ? stored.filter(isEntry) : [];
}

function update(change: (list: RecentEntry[]) => RecentEntry[]): Promise<RecentEntry[]> {
  return tx('meta', 'readwrite', async (t) => {
    const next = change(clean(await t.get('meta', KEY)))
      .sort((a, b) => b.opened - a.opened)
      .slice(0, MAX_RECENTS);
    await t.put('meta', next, KEY);
    return next;
  });
}

/** Newest first, at most 12. */
export async function listRecents(): Promise<RecentEntry[]> {
  return tx('meta', 'readonly', async (t) => clean(await t.get('meta', KEY)));
}

/** Puts a workspace at the top of the list, or moves it there. Returns the new list. */
export function rememberWorkspace(
  workspace: { id: string; name: string; kind: WorkspaceKind; detail?: string },
  now: number = Date.now(),
): Promise<RecentEntry[]> {
  const entry: RecentEntry = { id: workspace.id, name: workspace.name, kind: workspace.kind, opened: now };
  if (workspace.detail !== undefined) entry.detail = workspace.detail;
  return update((list) => [entry, ...list.filter((e) => e.id !== entry.id)]);
}

/** Takes a workspace off the list. Its files and conversations stay. Returns the new list. */
export function forgetRecent(id: string): Promise<RecentEntry[]> {
  return update((list) => list.filter((e) => e.id !== id));
}

/**
 * Removes everything this browser keeps about a workspace: its place in the list, its conversations, its files
 * when it is a project kept in the browser, and the remembered handle when it is a folder on the computer.
 * A folder on the computer is not touched.
 */
export async function forgetWorkspace(id: string): Promise<void> {
  await forgetRecent(id);
  await deleteSessionsOf(id);
  await deleteBrowserWorkspace(id);
  await forgetLocalFolder(id);
}
