import { describe, expect, it } from 'vitest';
import { COMMANDS, filterCommands, findCommand } from './commands';
import { detectTrigger, fuzzyFilter, fuzzyScore, insertAt, insertCommand, insertFile, markMatches, parseCommand } from './composerLogic';

/** "fix @src/vi| now" -> the text without the bar, and where the bar was. */
function caretAt(marked: string): { text: string; caret: number } {
  const caret = marked.indexOf('|');
  return { text: marked.replace('|', ''), caret };
}

const trigger = (marked: string) => {
  const { text, caret } = caretAt(marked);
  return detectTrigger(text, caret);
};

describe('detectTrigger: files', () => {
  it('opens on "@" at the start and after a space', () => {
    expect(trigger('@|')).toEqual({ kind: 'file', query: '', start: 0, end: 1 });
    expect(trigger('look at @|')).toEqual({ kind: 'file', query: '', start: 8, end: 9 });
    expect(trigger('look at @src/vi|')).toEqual({ kind: 'file', query: 'src/vi', start: 8, end: 15 });
  });

  it('opens after a new line, a bracket or a quote', () => {
    expect(trigger('first\n@ma|')?.query).toBe('ma');
    expect(trigger('(@ma|')?.query).toBe('ma');
    expect(trigger('"@ma|')?.query).toBe('ma');
  });

  it('does not open inside a word, so an e-mail address is left alone', () => {
    expect(trigger('mail me@example.com|')).toBeNull();
    expect(trigger('a@b|')).toBeNull();
  });

  it('closes once a space is typed after the mention', () => {
    expect(trigger('see @src/view.js |')).toBeNull();
    expect(trigger('see @src/view.js and|')).toBeNull();
  });

  it('covers the whole word when the caret is in the middle of it', () => {
    expect(trigger('see @src/vi|ew.js please')).toEqual({ kind: 'file', query: 'src/vi', start: 4, end: 16 });
  });

  it('keeps going for a path that holds an "@" itself', () => {
    expect(trigger('@packages/@scope/li|')).toEqual({ kind: 'file', query: 'packages/@scope/li', start: 0, end: 19 });
  });

  it('gives up on an absurdly long word', () => {
    expect(trigger(`@${'a'.repeat(300)}|`)).toBeNull();
  });

  it('clamps a caret that is out of range', () => {
    expect(detectTrigger('@ab', 99)).toEqual({ kind: 'file', query: 'ab', start: 0, end: 3 });
    expect(detectTrigger('@ab', -4)).toBeNull();
  });
});

describe('detectTrigger: commands', () => {
  it('opens on "/" at the very start', () => {
    expect(trigger('/|')).toEqual({ kind: 'command', query: '', start: 0, end: 1 });
    expect(trigger('/co|')).toEqual({ kind: 'command', query: 'co', start: 0, end: 3 });
    expect(trigger('/CO|mpact')).toEqual({ kind: 'command', query: 'co', start: 0, end: 8 });
  });

  it('does not open in the middle of a message', () => {
    expect(trigger('run /co|')).toBeNull();
    expect(trigger(' /co|')).toBeNull();
    expect(trigger('line\n/co|')).toBeNull();
  });

  it('closes once the command word is finished', () => {
    expect(trigger('/compact |')).toBeNull();
    expect(trigger('/compact keep the notes|')).toBeNull();
  });

  it('does not treat a path as a command for long', () => {
    expect(trigger('/src/app|')).toBeNull();
  });
});

describe('insertFile', () => {
  it('replaces what was typed with the path and one space', () => {
    const { text, caret } = caretAt('look at @vi|');
    expect(insertFile(text, detectTrigger(text, caret)!, 'src/view.js')).toEqual({ text: 'look at @src/view.js ', caret: 21 });
  });

  it('replaces the whole word, not only the part left of the caret', () => {
    const { text, caret } = caretAt('see @src/vi|ew.js please');
    expect(insertFile(text, detectTrigger(text, caret)!, 'src/view.js')).toEqual({ text: 'see @src/view.js please', caret: 17 });
  });

  it('never leaves two spaces behind', () => {
    const { text, caret } = caretAt('@a| b');
    expect(insertFile(text, detectTrigger(text, caret)!, 'README.md').text).toBe('@README.md b');
  });

  it('keeps the text before and after', () => {
    const { text, caret } = caretAt('first line\nfix @|\nlast line');
    const edit = insertFile(text, detectTrigger(text, caret)!, 'src/api.js');
    expect(edit.text).toBe('first line\nfix @src/api.js \nlast line');
    expect(edit.text.slice(0, edit.caret)).toBe('first line\nfix @src/api.js ');
  });
});

describe('insertCommand and insertAt', () => {
  it('completes a command and leaves room for words after it', () => {
    const { text, caret } = caretAt('/co|');
    expect(insertCommand(text, detectTrigger(text, caret)!, 'compact')).toEqual({ text: '/compact ', caret: 9 });
  });

  it('adds an "@" with a space only when it would stick to a word', () => {
    expect(insertAt('', 0)).toEqual({ text: '@', caret: 1 });
    expect(insertAt('fix ', 4)).toEqual({ text: 'fix @', caret: 5 });
    expect(insertAt('fix', 3)).toEqual({ text: 'fix @', caret: 5 });
    expect(insertAt('fix this', 3)).toEqual({ text: 'fix @ this', caret: 5 });
  });

  it('makes text that opens the file picker', () => {
    const edit = insertAt('fix', 3);
    expect(detectTrigger(edit.text, edit.caret)).toMatchObject({ kind: 'file', query: '' });
  });
});

describe('parseCommand', () => {
  it('reads the name and what follows', () => {
    expect(parseCommand('/help')).toEqual({ name: 'help', args: '' });
    expect(parseCommand('  /Compact   keep the API notes ')).toEqual({ name: 'compact', args: 'keep the API notes' });
    expect(parseCommand('/compact first line\nsecond line')).toEqual({ name: 'compact', args: 'first line\nsecond line' });
  });

  it('leaves ordinary messages and paths alone', () => {
    expect(parseCommand('hello')).toBeNull();
    expect(parseCommand('/src/app.ts is broken')).toBeNull();
    expect(parseCommand('/')).toBeNull();
    expect(parseCommand('see /help')).toBeNull();
  });
});

describe('commands', () => {
  it('lists the eleven commands, each with one line about it', () => {
    expect(COMMANDS.map((c) => c.name)).toEqual(['help', 'clear', 'compact', 'context', 'init', 'model', 'usage', 'plan', 'ask', 'auto', 'undo']);
    for (const c of COMMANDS) {
      expect(c.about.length).toBeGreaterThan(10);
      expect(c.about).not.toMatch(/\n/);
    }
  });

  it('puts names that start with the typed letters first', () => {
    expect(filterCommands('').length).toBe(COMMANDS.length);
    expect(filterCommands('c').map((c) => c.name)).toEqual(['clear', 'compact', 'context']);
    expect(filterCommands('co').map((c) => c.name)).toEqual(['compact', 'context']);
    expect(filterCommands('a').map((c) => c.name)).toEqual(['ask', 'auto', 'clear', 'compact', 'usage', 'plan']);
    expect(filterCommands('zzz')).toEqual([]);
  });

  it('finds a command by name, whatever the case', () => {
    expect(findCommand('PLAN')?.name).toBe('plan');
    expect(findCommand('nope')).toBeNull();
  });
});

describe('fuzzy file filter', () => {
  const files = [
    '.gitignore',
    'README.md',
    'index.html',
    'package.json',
    'src/api.js',
    'src/main.js',
    'src/preview/overview.txt',
    'src/util/format.js',
    'src/view.js',
    'styles/main.css',
    'tests/api.test.js',
  ];
  const names = (query: string, limit?: number): string[] => fuzzyFilter(files, query, limit).map((h) => h.path);

  it('lists the first files when nothing is typed', () => {
    expect(names('', 3)).toEqual(['.gitignore', 'README.md', 'index.html']);
  });

  it('ranks a file name that starts with the query first', () => {
    expect(names('view')[0]).toBe('src/view.js');
    expect(names('view')).toContain('src/preview/overview.txt');
    expect(names('main').slice(0, 2)).toEqual(['src/main.js', 'styles/main.css']);
    expect(names('api').slice(0, 2)).toEqual(['src/api.js', 'tests/api.test.js']);
  });

  it('ignores case', () => {
    expect(names('readme')).toEqual(['README.md']);
    expect(names('README')).toEqual(['README.md']);
  });

  it('matches part of a path with its slashes', () => {
    expect(names('src/vi')[0]).toBe('src/view.js');
    expect(names('util/')).toEqual(['src/util/format.js']);
    expect(names('./src/vi')[0]).toBe('src/view.js');
    expect(names('/src/vi')[0]).toBe('src/view.js');
    expect(names('src/view.js')).toEqual(['src/view.js']);
  });

  it('matches scattered letters in order, after whole matches', () => {
    expect(names('svj')).toContain('src/view.js');
    expect(names('pkg')).toEqual(['package.json']);
    const mixed = names('fmt');
    expect(mixed[0]).toBe('src/util/format.js');
  });

  it('returns nothing when the letters are not there in order', () => {
    expect(names('zzz')).toEqual([]);
    expect(names('jsview')).toEqual([]);
  });

  it('respects the limit', () => {
    expect(names('s', 2)).toHaveLength(2);
    expect(fuzzyFilter(files, 's').length).toBeGreaterThan(2);
  });

  it('reports which letters matched', () => {
    expect(fuzzyScore('view', 'src/view.js')?.positions).toEqual([4, 5, 6, 7]);
    expect(fuzzyScore('svj', 'src/view.js')?.positions).toEqual([0, 4, 9]);
    expect(fuzzyScore('x', 'src/view.js')).toBeNull();
    expect(fuzzyScore('a-very-long-query', 'a.js')).toBeNull();
  });

  it('stays quick on a large project', () => {
    const many = Array.from({ length: 20000 }, (_, i) => `packages/pkg-${i % 50}/src/components/Widget${i}.tsx`);
    const started = performance.now();
    const hits = fuzzyFilter(many, 'widget1999');
    expect(performance.now() - started).toBeLessThan(400);
    expect(hits[0]!.path).toBe('packages/pkg-49/src/components/Widget1999.tsx');
  });
});

describe('markMatches', () => {
  it('cuts a path into plain and matched runs', () => {
    expect(markMatches('src/view.js', [4, 5, 6, 7])).toEqual([
      { text: 'src/', hit: false },
      { text: 'view', hit: true },
      { text: '.js', hit: false },
    ]);
    expect(markMatches('a.js', [])).toEqual([{ text: 'a.js', hit: false }]);
    expect(markMatches('', [])).toEqual([]);
  });
});
