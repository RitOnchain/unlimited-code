/**
 * A small promise layer over IndexedDB. One database, five stores:
 *
 *   kv        general key/value                     key: string
 *   files     in-browser project files              key: [workspaceId, path]
 *   meta      workspace records and the recent list key: string
 *   handles   FileSystemDirectoryHandle objects     key: workspace id
 *   sessions  saved conversations                   key: id, index by workspace
 *
 * Some browsers refuse IndexedDB (private windows of older browsers, locked-down webviews). The same calls then
 * work on a store kept in memory, and `isPersistent()` answers false so the app can warn that nothing will be kept.
 */

export const DB_NAME = 'unlimited-code';
const DB_VERSION = 1;
/** Some browsers never answer the open request. After this long the app carries on in memory. */
const OPEN_TIMEOUT_MS = 6000;

export type StoreName = 'kv' | 'files' | 'meta' | 'handles' | 'sessions';
export type DbKey = string | number | DbKey[];

export interface KeyRange {
  lower?: DbKey;
  upper?: DbKey;
  lowerOpen?: boolean;
  upperOpen?: boolean;
}

/** One row of the `files` store. Folders the user made by hand are rows with kind "dir" and no content. */
export interface FileRecord {
  ws: string;
  path: string;
  kind: 'file' | 'dir';
  size: number;
  mtime: number;
  content?: Uint8Array;
}

interface StoreSchema {
  /** set when the key is read from the stored value */
  keyPath?: string | string[];
  indexes?: Record<string, string[]>;
}

/**
 * Both indexes carry every field a listing needs, so a listing walks index keys only and never loads a file body
 * or a whole conversation.
 */
const SCHEMA: Record<StoreName, StoreSchema> = {
  kv: {},
  meta: {},
  handles: {},
  files: { keyPath: ['ws', 'path'], indexes: { entries: ['ws', 'path', 'kind', 'size', 'mtime'] } },
  sessions: { keyPath: 'id', indexes: { byWorkspace: ['workspaceId', 'updated', 'title'] } },
};

const STORES = Object.keys(SCHEMA) as StoreName[];

/** The calls available inside `tx`. Await nothing but these calls in there: the browser ends the transaction otherwise. */
export interface DbTx {
  get<T>(store: StoreName, key: DbKey): Promise<T | undefined>;
  getAll<T>(store: StoreName, range?: KeyRange): Promise<T[]>;
  getAllKeys(store: StoreName, range?: KeyRange): Promise<DbKey[]>;
  /** `key` is needed for kv, meta and handles; files and sessions carry their key in the value. */
  put(store: StoreName, value: unknown, key?: DbKey): Promise<void>;
  del(store: StoreName, key: DbKey | KeyRange): Promise<void>;
  /** Walks an index without loading the stored values. */
  indexKeys(
    store: StoreName,
    index: string,
    range?: KeyRange,
    opts?: { reverse?: boolean; limit?: number },
  ): Promise<{ key: DbKey; primaryKey: DbKey }[]>;
}

interface Backend {
  readonly persistent: boolean;
  run<T>(stores: StoreName[], mode: IDBTransactionMode, fn: (t: DbTx) => Promise<T> | T): Promise<T>;
  erase(): Promise<void>;
}

/* ───────── keys ───────── */

function isRange(x: DbKey | KeyRange): x is KeyRange {
  return typeof x === 'object' && !Array.isArray(x);
}

function typeRank(k: DbKey): number {
  return typeof k === 'number' ? 0 : typeof k === 'string' ? 1 : 2;
}

/** The order IndexedDB uses: numbers, then strings (by UTF-16 unit), then arrays (item by item, shorter first). */
export function compareKeys(a: DbKey, b: DbKey): number {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const c = compareKeys(a[i] as DbKey, b[i] as DbKey);
      if (c !== 0) return c;
    }
    return a.length - b.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function inRange(key: DbKey, range: KeyRange | undefined): boolean {
  if (!range) return true;
  if (range.lower !== undefined) {
    const c = compareKeys(key, range.lower);
    if (c < 0 || (c === 0 && range.lowerOpen === true)) return false;
  }
  if (range.upper !== undefined) {
    const c = compareKeys(key, range.upper);
    if (c > 0 || (c === 0 && range.upperOpen === true)) return false;
  }
  return true;
}

/** Every file row of a workspace, or only the rows inside one of its folders. */
export function fileRange(workspaceId: string, dir = ''): KeyRange {
  // An array sorts after every string, so [id, []] is just past the last path of this workspace.
  if (dir === '') return { lower: [workspaceId], upper: [workspaceId, []] };
  // "0" is the character after "/", so this is exactly the paths that start with dir + "/".
  return { lower: [workspaceId, `${dir}/`], upper: [workspaceId, `${dir}0`], upperOpen: true };
}

/** Every string key that starts with `prefix`. */
export function prefixRange(prefix: string): KeyRange {
  if (prefix === '') return {};
  const last = prefix.charCodeAt(prefix.length - 1);
  return { lower: prefix, upper: prefix.slice(0, -1) + String.fromCharCode(last + 1), upperOpen: true };
}

/* ───────── IndexedDB ───────── */

function toIdbRange(range: KeyRange | undefined): IDBKeyRange | undefined {
  if (!range) return undefined;
  const { lower, upper } = range;
  if (lower !== undefined && upper !== undefined) {
    return IDBKeyRange.bound(lower, upper, range.lowerOpen === true, range.upperOpen === true);
  }
  if (lower !== undefined) return IDBKeyRange.lowerBound(lower, range.lowerOpen === true);
  if (upper !== undefined) return IDBKeyRange.upperBound(upper, range.upperOpen === true);
  return undefined;
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('The browser storage request failed.'));
  });
}

function idbTx(t: IDBTransaction): DbTx {
  return {
    get: <T>(store: StoreName, key: DbKey) => done(t.objectStore(store).get(key) as IDBRequest<T | undefined>),
    getAll: <T>(store: StoreName, range?: KeyRange) => done(t.objectStore(store).getAll(toIdbRange(range)) as IDBRequest<T[]>),
    getAllKeys: (store, range) => done(t.objectStore(store).getAllKeys(toIdbRange(range))) as Promise<DbKey[]>,
    put: async (store, value, key) => {
      await done(t.objectStore(store).put(value, key));
    },
    del: async (store, key) => {
      const target = isRange(key) ? toIdbRange(key) : key;
      // An empty range object means "everything in the store".
      await done(target === undefined ? t.objectStore(store).clear() : t.objectStore(store).delete(target));
    },
    indexKeys: (store, index, range, opts) =>
      new Promise((resolve, reject) => {
        const out: { key: DbKey; primaryKey: DbKey }[] = [];
        const limit = opts?.limit ?? Infinity;
        const req = t
          .objectStore(store)
          .index(index)
          .openKeyCursor(toIdbRange(range), opts?.reverse === true ? 'prev' : 'next');
        req.onerror = () => reject(req.error ?? new Error('The browser storage request failed.'));
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor || out.length >= limit) {
            resolve(out);
            return;
          }
          out.push({ key: cursor.key as DbKey, primaryKey: cursor.primaryKey as DbKey });
          cursor.continue();
        };
      }),
  };
}

function abortError(): Error {
  return new DOMException('The storage transaction was stopped.', 'AbortError');
}

/** The connection was closed under us: another tab erased the data, or the browser dropped it. */
class ConnectionClosed extends Error {}

function idbBackend(db: IDBDatabase, forget: () => void): Backend {
  // Another tab wants to delete or upgrade the database: let go, and reopen on the next call.
  db.onversionchange = () => {
    db.close();
    forget();
  };
  db.onclose = forget;
  return {
    persistent: true,
    run<T>(stores: StoreName[], mode: IDBTransactionMode, fn: (t: DbTx) => Promise<T> | T): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        let t: IDBTransaction;
        try {
          t = db.transaction(stores, mode);
        } catch {
          reject(new ConnectionClosed());
          return;
        }
        // fn starts in this same turn, while the new transaction still takes requests.
        const result = (async () => fn(idbTx(t)))();
        t.oncomplete = () => {
          result.then(resolve, reject);
        };
        t.onabort = () => {
          result.then(() => reject(t.error ?? abortError()), reject);
        };
        result.catch(() => {
          try {
            t.abort();
          } catch {
            // it has already ended
          }
        });
      });
    },
    erase(): Promise<void> {
      db.close();
      forget();
      return new Promise<void>((resolve, reject) => {
        const req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error ?? new Error('The browser did not delete the stored data.'));
        // Blocked means another tab still holds it; that tab lets go on versionchange and the delete then runs.
      });
    },
  };
}

function openIdb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of STORES) {
        if (db.objectStoreNames.contains(name)) continue;
        const schema = SCHEMA[name];
        const store = db.createObjectStore(name, schema.keyPath === undefined ? undefined : { keyPath: schema.keyPath });
        for (const [index, keyPath] of Object.entries(schema.indexes ?? {})) store.createIndex(index, keyPath);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('The browser storage could not be opened.'));
  });
}

/* ───────── in memory ───────── */

interface Row {
  key: DbKey;
  value: unknown;
}

type MemoryStores = Record<StoreName, Map<string, Row>>;

function emptyStores(): MemoryStores {
  return { kv: new Map(), files: new Map(), meta: new Map(), handles: new Map(), sessions: new Map() };
}

function isKey(x: unknown): x is DbKey {
  if (typeof x === 'string') return true;
  if (typeof x === 'number') return !Number.isNaN(x);
  return Array.isArray(x) && x.every(isKey);
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

function keyFromPath(value: unknown, keyPath: string | string[]): DbKey | undefined {
  const key = typeof keyPath === 'string' ? field(value, keyPath) : keyPath.map((p) => field(value, p));
  return isKey(key) ? key : undefined;
}

/** IndexedDB hands out copies. A directory handle cannot be copied outside a real browser, so those are kept as they are. */
function copy<T>(store: StoreName, value: T): T {
  return store === 'handles' || typeof structuredClone !== 'function' ? value : structuredClone(value);
}

function rowsOf(map: Map<string, Row>, range: KeyRange | undefined): Row[] {
  const rows: Row[] = [];
  for (const row of map.values()) if (inRange(row.key, range)) rows.push(row);
  return rows.sort((a, b) => compareKeys(a.key, b.key));
}

function memoryTx(stores: MemoryStores): DbTx {
  return {
    get: async <T>(store: StoreName, key: DbKey) => {
      const row = stores[store].get(JSON.stringify(key));
      return row ? (copy(store, row.value) as T) : undefined;
    },
    getAll: async <T>(store: StoreName, range?: KeyRange) => rowsOf(stores[store], range).map((r) => copy(store, r.value) as T),
    getAllKeys: async (store, range) => rowsOf(stores[store], range).map((r) => r.key),
    put: async (store, value, key) => {
      const keyPath = SCHEMA[store].keyPath;
      const k = keyPath === undefined ? key : keyFromPath(value, keyPath);
      if (k === undefined) throw new DOMException('The value has no usable key.', 'DataError');
      stores[store].set(JSON.stringify(k), { key: k, value: copy(store, value) });
    },
    del: async (store, key) => {
      if (!isRange(key)) {
        stores[store].delete(JSON.stringify(key));
        return;
      }
      for (const [id, row] of stores[store]) if (inRange(row.key, key)) stores[store].delete(id);
    },
    indexKeys: async (store, index, range, opts) => {
      const keyPath = SCHEMA[store].indexes?.[index];
      if (!keyPath) throw new DOMException(`There is no index "${index}".`, 'NotFoundError');
      const out: { key: DbKey; primaryKey: DbKey }[] = [];
      for (const row of stores[store].values()) {
        const key = keyFromPath(row.value, keyPath);
        if (key !== undefined && inRange(key, range)) out.push({ key, primaryKey: row.key });
      }
      out.sort((a, b) => compareKeys(a.key, b.key) || compareKeys(a.primaryKey, b.primaryKey));
      if (opts?.reverse === true) out.reverse();
      return opts?.limit === undefined ? out : out.slice(0, opts.limit);
    },
  };
}

function memoryBackend(): Backend {
  let stores = emptyStores();
  // One at a time, as IndexedDB does for transactions that write to the same stores.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    persistent: false,
    run<T>(names: StoreName[], mode: IDBTransactionMode, fn: (t: DbTx) => Promise<T> | T): Promise<T> {
      const job = queue.then(async () => {
        if (mode === 'readonly') return fn(memoryTx(stores));
        // All or nothing: work on copies of the maps and swap them in only when fn succeeds.
        const draft = { ...stores };
        for (const name of names) draft[name] = new Map(stores[name]);
        const result = await fn(memoryTx(draft));
        stores = draft;
        return result;
      });
      queue = job.catch(() => undefined);
      return job;
    },
    async erase(): Promise<void> {
      stores = emptyStores();
    },
  };
}

/* ───────── the open database ───────── */

let backend: Promise<Backend> | null = null;
let forceMemory = false;
/** Kept apart from `backend` so that data put in memory survives the IndexedDB handle being dropped and reopened. */
let memory: Backend | null = null;

function getMemory(): Backend {
  memory ??= memoryBackend();
  return memory;
}

async function open(forget: () => void): Promise<Backend> {
  if (forceMemory || typeof indexedDB === 'undefined') return getMemory();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const opening = openIdb();
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), OPEN_TIMEOUT_MS);
  });
  try {
    const db = await Promise.race([opening, timeout]);
    if (db === null) {
      // A late answer must not leave a second connection open behind our back.
      opening.then((late) => late.close()).catch(() => undefined);
      return getMemory();
    }
    return idbBackend(db, forget);
  } catch {
    return getMemory();
  } finally {
    clearTimeout(timer);
  }
}

function getBackend(): Promise<Backend> {
  if (backend) return backend;
  // A dropped connection forgets only itself, never a newer one opened after it.
  const mine: Promise<Backend> = open(() => {
    if (backend === mine) backend = null;
  });
  backend = mine;
  return mine;
}

/**
 * Runs `fn` in one transaction over the named stores. Everything it writes is kept together or not at all.
 * Inside `fn`, await only the calls of the `DbTx` it is given.
 */
export async function tx<T>(
  stores: StoreName | StoreName[],
  mode: 'readonly' | 'readwrite',
  fn: (t: DbTx) => Promise<T> | T,
): Promise<T> {
  const names = typeof stores === 'string' ? [stores] : stores;
  const current = getBackend();
  try {
    return await (await current).run(names, mode, fn);
  } catch (e) {
    if (!(e instanceof ConnectionClosed)) throw e;
    // fn has not run yet, so it is safe to open again and start over, once.
    if (backend === current) backend = null;
    return (await getBackend()).run(names, mode, fn);
  }
}

export function get<T>(store: StoreName, key: DbKey): Promise<T | undefined> {
  return tx(store, 'readonly', (t) => t.get<T>(store, key));
}

export function getAll<T>(store: StoreName, range?: KeyRange): Promise<T[]> {
  return tx(store, 'readonly', (t) => t.getAll<T>(store, range));
}

export function getAllKeys(store: StoreName, range?: KeyRange): Promise<DbKey[]> {
  return tx(store, 'readonly', (t) => t.getAllKeys(store, range));
}

export function put(store: StoreName, value: unknown, key?: DbKey): Promise<void> {
  return tx(store, 'readwrite', (t) => t.put(store, value, key));
}

export function del(store: StoreName, key: DbKey | KeyRange): Promise<void> {
  return tx(store, 'readwrite', (t) => t.del(store, key));
}

/** General settings and small values. */
export function kvGet<T>(key: string): Promise<T | undefined> {
  return get<T>('kv', key);
}

export function kvSet(key: string, value: unknown): Promise<void> {
  return put('kv', value, key);
}

export function kvDel(key: string): Promise<void> {
  return del('kv', key);
}

/** False when the browser gave no storage and everything lives in memory until the tab closes. */
export async function isPersistent(): Promise<boolean> {
  return (await getBackend()).persistent;
}

/**
 * Asks the browser not to clear this site's data when space runs low. Safari clears script storage of sites that
 * were not visited for a week unless this was granted. Resolves to whether the data is now protected.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) return false;
    return (await navigator.storage.persisted()) || (await navigator.storage.persist());
  } catch {
    return false;
  }
}

/** Deletes the whole database: every in-browser project, session, saved folder handle and setting. */
export async function eraseAll(): Promise<void> {
  const b = await getBackend();
  backend = null;
  await b.erase();
  if (memory && memory !== b) await memory.erase();
}

/** For tests, and for trying the app as a browser without storage would run it. Pass false to go back. */
export function forceMemoryDb(on = true): void {
  forceMemory = on;
  backend = null;
  if (!on) memory = null;
}
