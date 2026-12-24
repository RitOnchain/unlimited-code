import { describe, expect, it } from 'vitest';
import { TREE_KEY, errorText, loadOpenFolders, mergeOpenFolders, parseOpenFolders, saveOpenFolders } from './state';

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe('errorText', () => {
  it('uses the message of an error and falls back when there is none', () => {
    expect(errorText(new Error('The repo was not found.'))).toBe('The repo was not found.');
    expect(errorText('Plain text reason')).toBe('Plain text reason');
    expect(errorText(new Error(''))).toBe('That did not work. Try again.');
    expect(errorText(undefined, 'Could not save.')).toBe('Could not save.');
    expect(errorText({ code: 42 })).toBe('That did not work. Try again.');
  });
});

describe('open folders', () => {
  it('remembers the open folders of each project apart', () => {
    const store = memoryStore();
    saveOpenFolders('one', ['src', 'src/util'], store);
    saveOpenFolders('two', ['docs'], store);
    expect([...loadOpenFolders('one', store)].sort()).toEqual(['src', 'src/util']);
    expect([...loadOpenFolders('two', store)]).toEqual(['docs']);
    expect([...loadOpenFolders('never-seen', store)]).toEqual([]);
    expect([...store.data.keys()]).toEqual([TREE_KEY]);
  });

  it('replaces what was saved for a project', () => {
    const store = memoryStore();
    saveOpenFolders('one', ['a', 'b'], store);
    saveOpenFolders('one', [], store);
    expect([...loadOpenFolders('one', store)]).toEqual([]);
  });

  it('keeps only the latest projects', () => {
    let saved = new Map<string, string[]>();
    for (let i = 0; i < 20; i++) saved = new Map(Object.entries(mergeOpenFolders(saved, `p${i}`, ['src'])));
    expect(saved.size).toBe(12);
    expect(saved.has('p19')).toBe(true);
    expect(saved.has('p7')).toBe(false);
    // touching an old project moves it to the newest place
    saved = new Map(Object.entries(mergeOpenFolders(saved, 'p8', ['lib'])));
    expect([...saved.keys()].at(-1)).toBe('p8');
  });

  it('ignores saved data that is broken', () => {
    expect(parseOpenFolders('nope').size).toBe(0);
    expect(parseOpenFolders('[1]').size).toBe(0);
    expect(parseOpenFolders('{"a":"src","b":[1,"ok",null]}')).toEqual(new Map([['b', ['ok']]]));
    expect([...loadOpenFolders('a', memoryStore({ [TREE_KEY]: '{{{' }))]).toEqual([]);
  });

  it('does not throw when storage is missing or broken', () => {
    expect([...loadOpenFolders('one', null)]).toEqual([]);
    expect(() => saveOpenFolders('one', ['src'], null)).not.toThrow();
    const broken = {
      getItem: (): string | null => {
        throw new Error('off');
      },
      setItem: (): void => {
        throw new Error('full');
      },
    };
    expect([...loadOpenFolders('one', broken)]).toEqual([]);
    expect(() => saveOpenFolders('one', ['src'], broken)).not.toThrow();
  });
});
