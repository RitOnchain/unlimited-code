import { describe, expect, test } from 'vitest';
import { createKeyStore, KeyError, keyProblem, KEYS_STORAGE_KEY, MAX_KEY_LENGTH, type KeyStorage } from './keys';

/** A stand-in for localStorage that also shows what was written. */
function memoryStorage(): KeyStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, String(value)),
    removeItem: (key) => void data.delete(key),
  };
}

const SECRET = 'sk-test-9f8e7d6c5b4a3210';

/** Runs `fn`, expects a KeyError, and returns it. */
function refusal(fn: () => void): KeyError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(KeyError);
    return err as KeyError;
  }
  throw new Error('expected the key to be refused');
}

describe('createKeyStore', () => {
  test('saves, reads, lists and forgets keys', () => {
    const keys = createKeyStore(memoryStorage());
    expect(keys.has('groq')).toBe(false);
    expect(keys.get('groq')).toBeUndefined();
    expect(keys.ids()).toEqual([]);

    keys.set('groq', SECRET);
    keys.set('cohere', 'co-123');
    expect(keys.get('groq')).toBe(SECRET);
    expect(keys.has('groq')).toBe(true);
    expect(keys.ids()).toEqual(['cohere', 'groq']);

    keys.clear('groq');
    expect(keys.has('groq')).toBe(false);
    expect(keys.ids()).toEqual(['cohere']);
    keys.clear('never-saved');
    expect(keys.ids()).toEqual(['cohere']);
  });

  test('keeps everything in one storage entry and removes it with the last key', () => {
    const storage = memoryStorage();
    const keys = createKeyStore(storage);
    keys.set('groq', SECRET);
    keys.set('cohere', 'co-123');
    expect([...storage.data.keys()]).toEqual([KEYS_STORAGE_KEY]);
    expect(KEYS_STORAGE_KEY).toBe('uc.keys.v1');
    expect(JSON.parse(storage.data.get(KEYS_STORAGE_KEY) ?? '')).toEqual({ groq: SECRET, cohere: 'co-123' });

    keys.clear('groq');
    keys.clear('cohere');
    expect(storage.data.size).toBe(0);
  });

  test('clearAll forgets every key', () => {
    const storage = memoryStorage();
    const keys = createKeyStore(storage);
    keys.set('groq', SECRET);
    keys.set('cohere', 'co-123');
    keys.clearAll();
    expect(keys.ids()).toEqual([]);
    expect(storage.data.size).toBe(0);
  });

  test('trims a key before saving it', () => {
    const keys = createKeyStore(memoryStorage());
    keys.set('groq', `  ${SECRET}\n`);
    expect(keys.get('groq')).toBe(SECRET);
  });

  test('replaces an older key', () => {
    const keys = createKeyStore(memoryStorage());
    keys.set('groq', 'old-key');
    keys.set('groq', 'new-key');
    expect(keys.get('groq')).toBe('new-key');
    expect(keys.ids()).toEqual(['groq']);
  });

  const bad: [string, string][] = [
    ['an empty key', ''],
    ['only spaces', '   \n\t'],
    ['a space inside', 'sk-abc def'],
    ['a line break inside', 'sk-abc\ndef'],
    ['a tab inside', 'sk-abc\tdef'],
    ['a "Bearer " prefix', `Bearer ${SECRET}`],
    ['more than 512 characters', 'k'.repeat(MAX_KEY_LENGTH + 1)],
    ['characters a header cannot carry', 'sk-ключ-secret'],
    ['a control character', 'sk-abc\u0007def'],
  ];
  test.each(bad)('refuses %s and never repeats it', (_label, key) => {
    const storage = memoryStorage();
    const keys = createKeyStore(storage);
    const err = refusal(() => keys.set('groq', key));
    expect(err.message.length).toBeGreaterThan(10);
    const trimmed = key.trim();
    if (trimmed.length > 0) {
      expect(err.message).not.toContain(trimmed);
      expect(String(err)).not.toContain(trimmed);
      expect(err.stack ?? '').not.toContain(trimmed);
    }
    expect(keys.has('groq')).toBe(false);
    expect(storage.data.size).toBe(0);
  });

  test('accepts a key of exactly 512 characters', () => {
    const keys = createKeyStore(memoryStorage());
    const longest = 'k'.repeat(MAX_KEY_LENGTH);
    keys.set('groq', longest);
    expect(keys.get('groq')).toBe(longest);
  });

  test('a refused key leaves the saved one alone', () => {
    const keys = createKeyStore(memoryStorage());
    keys.set('groq', SECRET);
    refusal(() => keys.set('groq', 'has a space'));
    expect(keys.get('groq')).toBe(SECRET);
  });

  test('needs a provider id', () => {
    const keys = createKeyStore(memoryStorage());
    const err = refusal(() => keys.set('', SECRET));
    expect(err.message).not.toContain(SECRET);
  });

  test('says so, without the key, when the browser will not store it', () => {
    const storage = memoryStorage();
    const keys = createKeyStore({
      getItem: storage.getItem,
      removeItem: storage.removeItem,
      setItem: () => {
        throw new Error(`QuotaExceededError while writing ${SECRET}`);
      },
    });
    const err = refusal(() => keys.set('groq', SECRET));
    expect(err.message).toBe('The key could not be saved in this browser. Check that site storage is allowed.');
    expect(String(err)).not.toContain(SECRET);
    expect(keys.has('groq')).toBe(false);
  });

  test('treats storage that cannot be read as empty', () => {
    const keys = createKeyStore({
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => undefined,
      removeItem: () => undefined,
    });
    expect(keys.ids()).toEqual([]);
    expect(keys.get('groq')).toBeUndefined();
  });

  test.each([['not json', '{oops'], ['a list', '["a"]'], ['a number', '7'], ['null', 'null']])('ignores a damaged entry: %s', (_label, raw) => {
    const storage = memoryStorage();
    storage.data.set(KEYS_STORAGE_KEY, raw);
    const keys = createKeyStore(storage);
    expect(keys.ids()).toEqual([]);
    keys.set('groq', SECRET);
    expect(keys.get('groq')).toBe(SECRET);
  });

  test('drops saved values that are not usable keys', () => {
    const storage = memoryStorage();
    storage.data.set(KEYS_STORAGE_KEY, JSON.stringify({ groq: SECRET, a: 7, b: 'has space', c: '', d: null, e: { nested: true } }));
    expect(createKeyStore(storage).ids()).toEqual(['groq']);
  });

  test('two stores on the same storage see each other, as two tabs do', () => {
    const storage = memoryStorage();
    const one = createKeyStore(storage);
    const two = createKeyStore(storage);
    one.set('groq', SECRET);
    expect(two.get('groq')).toBe(SECRET);
    two.clear('groq');
    expect(one.has('groq')).toBe(false);
  });

  test('a provider id that looks like an object property is an ordinary id', () => {
    const storage = memoryStorage();
    const keys = createKeyStore(storage);
    keys.set('__proto__', SECRET);
    keys.set('constructor', 'other-key');
    expect(keys.get('__proto__')).toBe(SECRET);
    expect(keys.ids()).toEqual(['__proto__', 'constructor']);
    expect(createKeyStore(storage).get('__proto__')).toBe(SECRET);
    expect(keys.has('toString')).toBe(false);
  });
});

describe('keyProblem', () => {
  test('is null for ordinary keys', () => {
    for (const key of [SECRET, 'gsk_AbC123', 'AIzaSy-abc_DEF.123', 'sk-or-v1-0123456789abcdef', 'a']) expect(keyProblem(key)).toBeNull();
  });
});
