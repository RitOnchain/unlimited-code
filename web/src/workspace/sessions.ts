/** Saved conversations, one row each in the "sessions" store, found by workspace through an index. */
import type { SessionData, SessionMeta } from '../contracts';
import { del, get, put, tx } from './db';

const ofWorkspace = (workspaceId: string) => ({ lower: [workspaceId], upper: [workspaceId, []] });

function storageFull(e: unknown): boolean {
  return e instanceof Error && e.name === 'QuotaExceededError';
}

/** Saves a conversation, replacing the one with the same id. */
export async function saveSession(data: SessionData): Promise<void> {
  // The index that lists conversations needs these three to be plain values.
  const row: SessionData = { ...data, title: String(data.title), updated: Number(data.updated) || 0, workspaceId: String(data.workspaceId) };
  try {
    await put('sessions', row);
  } catch (e) {
    if (storageFull(e)) throw new Error('The conversation could not be saved: the browser has no room left for this site.');
    if (!(e instanceof Error) || e.name !== 'DataCloneError') throw e;
    // Something in it cannot be stored as it is (a function, say). Plain data always can.
    await put('sessions', JSON.parse(JSON.stringify(row)) as SessionData);
  }
}

export async function loadSession(id: string): Promise<SessionData | null> {
  return (await get<SessionData>('sessions', id)) ?? null;
}

/** The conversations of one workspace, newest first. Only titles and dates are read, not the conversations themselves. */
export async function listSessions(workspaceId: string): Promise<SessionMeta[]> {
  const rows = await tx('sessions', 'readonly', (t) => t.indexKeys('sessions', 'byWorkspace', ofWorkspace(workspaceId), { reverse: true }));
  return rows.map(({ key, primaryKey }) => {
    const [, updated, title] = key as [string, number, string];
    return { id: String(primaryKey), title, updated };
  });
}

export async function deleteSession(id: string): Promise<void> {
  await del('sessions', id);
}

/** Deletes every conversation of a workspace. */
export async function deleteSessionsOf(workspaceId: string): Promise<void> {
  await tx('sessions', 'readwrite', async (t) => {
    for (const row of await t.indexKeys('sessions', 'byWorkspace', ofWorkspace(workspaceId))) await t.del('sessions', row.primaryKey);
  });
}
