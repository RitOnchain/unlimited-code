/**
 * API keys, kept in this browser and nowhere else.
 *
 * Every key lives in one storage entry so "forget my keys" is one removal. A key is read only here and by the chat
 * client that sends it to its own provider. Nothing in this file puts a key into a message, a log or an error.
 */

export const KEYS_STORAGE_KEY = 'uc.keys.v1';
export const MAX_KEY_LENGTH = 512;

export type KeyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface KeyStore {
  /** the saved key, or undefined */
  get(providerId: string): string | undefined;
  /** Saves a key after trimming it. Throws a KeyError with a plain sentence when the key cannot be used. */
  set(providerId: string, key: string): void;
  clear(providerId: string): void;
  has(providerId: string): boolean;
  /** provider ids that have a key, sorted */
  ids(): string[];
  /** forgets every key */
  clearAll(): void;
}

/** Why a key was refused. The message is safe to show: it never holds the key. */
export class KeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyError';
  }
}

/**
 * Returns the reason a key cannot be used, or null when it is fine. `key` must already be trimmed.
 * Keys travel in an HTTP header, so only visible ASCII is allowed: anything else makes the browser refuse the request.
 */
export function keyProblem(key: string): string | null {
  if (key.length === 0) return 'The key is empty. Paste the key from the provider.';
  if (/\s/.test(key)) return 'A key cannot contain spaces or line breaks. Paste only the key itself.';
  if (key.length > MAX_KEY_LENGTH) return `That is too long to be a key (more than ${MAX_KEY_LENGTH} characters).`;
  if (!/^[\x21-\x7e]+$/.test(key)) return 'A key can only contain plain letters, digits and symbols. Copy it again from the provider.';
  return null;
}

export function createKeyStore(storage: KeyStorage): KeyStore {
  // A Map, not a plain object: a provider id such as "__proto__" must stay an ordinary entry.
  const read = (): Map<string, string> => {
    const out = new Map<string, string>();
    let raw: string | null;
    try {
      raw = storage.getItem(KEYS_STORAGE_KEY);
    } catch {
      return out;
    }
    if (!raw) return out;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return out;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    for (const [id, value] of Object.entries(parsed)) {
      if (id && typeof value === 'string' && keyProblem(value) === null) out.set(id, value);
    }
    return out;
  };

  const write = (keys: Map<string, string>): void => {
    try {
      if (keys.size === 0) storage.removeItem(KEYS_STORAGE_KEY);
      else storage.setItem(KEYS_STORAGE_KEY, JSON.stringify(Object.fromEntries(keys)));
    } catch {
      throw new KeyError('The key could not be saved in this browser. Check that site storage is allowed.');
    }
  };

  return {
    get(providerId) {
      return read().get(providerId);
    },
    set(providerId, key) {
      if (!providerId) throw new KeyError('Choose a provider first.');
      const trimmed = typeof key === 'string' ? key.trim() : '';
      const problem = keyProblem(trimmed);
      if (problem) throw new KeyError(problem);
      const keys = read();
      keys.set(providerId, trimmed);
      write(keys);
    },
    clear(providerId) {
      const keys = read();
      if (keys.delete(providerId)) write(keys);
    },
    has(providerId) {
      return read().has(providerId);
    },
    ids() {
      return [...read().keys()].sort();
    },
    clearAll() {
      write(new Map());
    },
  };
}
