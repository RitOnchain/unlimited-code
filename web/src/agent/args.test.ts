import { describe, expect, test } from 'vitest';
import { clip, readArgs, schemaOf, stableJson } from './args';
import type { Param } from './tools/types';

const params: Param[] = [
  { name: 'path', type: 'string', role: 'path', required: true, description: 'a path', aliases: ['file_path', 'filename'] },
  { name: 'content', type: 'string', role: 'body', description: 'text', aliases: ['text'] },
  { name: 'limit', type: 'number', description: 'a number', aliases: ['count'] },
  { name: 'all', type: 'boolean', description: 'a flag' },
  { name: 'items', type: 'array', description: 'a list', items: { type: 'string' } },
  { name: 'secret', type: 'number', description: 'not advertised', hidden: true },
];
const read = (raw: unknown) => readArgs('demo', params, '{"path": "a.txt"}', raw);
const args = (raw: unknown) => {
  const r = read(raw);
  if (!r.ok) throw new Error(r.error);
  return r.args;
};
const error = (raw: unknown) => {
  const r = read(raw);
  return r.ok ? '' : r.error;
};

describe('readArgs', () => {
  test('maps other names onto the tool\'s own, whatever the spelling', () => {
    expect(args({ file_path: 'a.txt' })).toEqual({ path: 'a.txt' });
    expect(args({ filePath: 'a.txt' })).toEqual({ path: 'a.txt' });
    expect(args({ 'File-Name': 'a.txt' })).toEqual({ path: 'a.txt' });
    expect(args({ PATH: 'a.txt', TEXT: 'x', Count: 3 })).toEqual({ path: 'a.txt', content: 'x', limit: 3 });
  });

  test('the tool\'s own name wins over an alias, in either order', () => {
    expect(args({ filename: 'old.txt', path: 'new.txt' })).toEqual({ path: 'new.txt' });
    expect(args({ path: 'new.txt', filename: 'old.txt' })).toEqual({ path: 'new.txt' });
    expect(args({ file_path: 'first.txt', filename: 'second.txt' })).toEqual({ path: 'first.txt' });
  });

  test('turns text into numbers and flags', () => {
    expect(args({ path: 'a', limit: '12', all: 'true' })).toEqual({ path: 'a', limit: 12, all: true });
    expect(args({ path: 'a', limit: ' 7 ', all: 'FALSE' })).toEqual({ path: 'a', limit: 7, all: false });
    expect(args({ path: 'a', limit: 3.9, all: 1 })).toEqual({ path: 'a', limit: 3, all: true });
    expect(args({ path: 'a', all: 'no' })).toEqual({ path: 'a', all: false });
    expect(args({ path: 'a', items: '["x","y"]' })).toEqual({ path: 'a', items: ['x', 'y'] });
    expect(args({ path: 5 })).toEqual({ path: '5' });
  });

  test('writes data out as JSON where file text is expected', () => {
    expect(args({ path: 'a.json', content: { a: 1 } })).toEqual({ path: 'a.json', content: '{\n  "a": 1\n}\n' });
    expect(args({ path: 'a.json', content: [1, 2] })).toEqual({ path: 'a.json', content: '[\n  1,\n  2\n]\n' });
    expect(args({ path: 'a.txt', content: true })).toEqual({ path: 'a.txt', content: 'true' });
  });

  test('unwraps arguments that came wrapped', () => {
    expect(args({ arguments: { path: 'a.txt' } })).toEqual({ path: 'a.txt' });
    expect(args({ input: '{"path":"a.txt","limit":2}' })).toEqual({ path: 'a.txt', limit: 2 });
    expect(args({ params: { file_path: 'a.txt' } })).toEqual({ path: 'a.txt' });
    // Not unwrapped when the wrapper's name is one of the tool's own arguments.
    expect(error({ args: 'not json' })).toContain('demo needs "path"');
  });

  test('drops what the tool does not know, and empty values', () => {
    expect(args({ path: 'a.txt', explanation: 'because', limit: null, all: undefined })).toEqual({ path: 'a.txt' });
    expect(args({ path: 'a.txt', secret: '4' })).toEqual({ path: 'a.txt', secret: 4 });
    expect(args({ path: 'a.txt', __proto__: { x: 1 }, constructor: 'x' })).toEqual({ path: 'a.txt' });
  });

  test('normalizes paths, and refuses one that leaves the project', () => {
    expect(args({ path: './src//a.txt' })).toEqual({ path: 'src/a.txt' });
    expect(args({ path: '/src/a.txt' })).toEqual({ path: 'src/a.txt' });
    expect(args({ path: 'src\\lib\\..\\a.txt' })).toEqual({ path: 'src/a.txt' });
    expect(args({ path: ' "src/a.txt" ' })).toEqual({ path: 'src/a.txt' });
    expect(args({ path: '`a.txt`' })).toEqual({ path: 'a.txt' });
    expect(args({ path: '.' })).toEqual({ path: '' });
    expect(error({ path: '../x' })).toBe('"../x" is not a path in this project: the path leaves the project. Paths are relative to the project folder, like src/app.js.');
    expect(error({ path: 'a/../../x' })).toContain('the path leaves the project');
    expect(error({ path: 'D:/x' })).toContain('not a drive path');
    expect(error({ path: '~/.ssh/id_rsa' })).toContain('not a home folder path');
  });

  test('says what is missing or of the wrong kind, with a correct call', () => {
    expect(error({})).toBe('demo needs "path". Example: {"path": "a.txt"}');
    expect(error({ limit: 3 })).toBe('demo needs "path". Example: {"path": "a.txt"}');
    expect(error({ path: 'a', limit: 'many' })).toBe('demo: "limit" must be a whole number, but got text. Example: {"path": "a.txt"}');
    expect(error({ path: 'a', all: 'maybe' })).toBe('demo: "all" must be true or false, but got text. Example: {"path": "a.txt"}');
    expect(error({ path: 'a', items: 'x, y' })).toBe('demo: "items" must be a list, but got text. Example: {"path": "a.txt"}');
    expect(error({ path: ['a'] })).toBe('demo: "path" must be text, but got a list. Example: {"path": "a.txt"}');
    expect(error('a.txt')).toBe('demo needs its arguments as a JSON object, but got text. Example: {"path": "a.txt"}');
    expect(error(null)).toBe('demo needs its arguments as a JSON object, but got null. Example: {"path": "a.txt"}');
    expect(error([1])).toContain('but got a list');
  });
});

describe('schemaOf', () => {
  test('builds a flat JSON Schema and leaves hidden arguments out', () => {
    expect(schemaOf(params)).toEqual({
      type: 'object',
      properties: {
        path: { type: 'string', description: 'a path' },
        content: { type: 'string', description: 'text' },
        limit: { type: 'integer', description: 'a number' },
        all: { type: 'boolean', description: 'a flag' },
        items: { type: 'array', description: 'a list', items: { type: 'string' } },
      },
      required: ['path'],
    });
  });
});

describe('helpers', () => {
  test('stableJson does not depend on key order', () => {
    expect(stableJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: 'x' } })).toBe('{"a":{"c":"x","d":[1,{"y":2,"z":1}]},"b":1}');
    expect(stableJson({ a: 1, b: 2 })).toBe(stableJson({ b: 2, a: 1 }));
    expect(stableJson(undefined)).toBe('null');
  });

  test('clip shortens with an ellipsis', () => {
    expect(clip('short', 10)).toBe('short');
    expect(clip('a longer sentence', 9)).toBe('a longer…');
    expect(clip('a longer sentence', 9)).toHaveLength(9);
  });
});
