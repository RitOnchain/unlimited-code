import { describe, expect, test } from 'vitest';
import { estimateTokens } from '../../engine';
import { readArgs } from '../args';
import { FakeRuntime, MemoryWorkspace, ran, toolContext } from '../testing/harness';
import { findPage } from './check_page';
import { stripLineNumbers } from './edit_file';
import { cleanPattern } from './glob';
import { includeGlob } from './grep';
import { TOOLS, TOOL_LIST, findTool, toolsFor, type Tool, type ToolOutcome } from './index';
import { readTodo } from './todo_write';
import { excerpt } from './util';
import { findPlaceholder } from './write_file';

const FILES = {
  'README.md': '# Demo\n',
  'index.html': '<!doctype html>\n<h1>Hi</h1>\n<script src="src/app.js"></script>\n',
  'src/app.js': "import { add } from './util.js';\nconsole.log(add(1, 2));\n",
  'src/util.js': 'export function add(a, b) {\n  return a + b;\n}\n',
  'src/styles/main.css': 'h1 { color: red; }\n',
  'logo.png': new Uint8Array([137, 80, 78, 71, 0, 0]),
  'node_modules/pkg/index.js': 'module.exports = 1;\n',
};

type Ctx = ReturnType<typeof toolContext>;

function setup(files: Record<string, string | Uint8Array> = FILES, opts: Parameters<typeof toolContext>[1] & { caps?: { write?: boolean }; shell?: ConstructorParameters<typeof MemoryWorkspace>[1] extends infer O ? (O extends { shell?: infer S } ? S : never) : never } = {}) {
  const ws = new MemoryWorkspace(files, { ...(opts.caps ? { caps: opts.caps } : {}), ...(opts.shell ? { shell: opts.shell } : {}) });
  const runtime = new FakeRuntime();
  const ctx = toolContext(ws, { ...opts, runtime });
  return { ws, ctx, runtime };
}

/** Runs a tool the way the agent does: the arguments are read first, and a call that cannot be read never runs. */
async function call(name: string, raw: Record<string, unknown>, ctx: Ctx): Promise<ToolOutcome> {
  const tool = findTool(name) as Tool;
  const read = readArgs(tool.spec.name, tool.params, tool.example, raw);
  if (!read.ok) return { content: read.error, isError: true };
  return tool.run(read.args, ctx);
}
const preview = async (name: string, raw: Record<string, unknown>, ctx: Ctx) => {
  const tool = findTool(name) as Tool;
  const read = readArgs(tool.spec.name, tool.params, tool.example, raw);
  return read.ok ? tool.preview?.(read.args, ctx) : undefined;
};

describe('the tool list', () => {
  test('is small, flat and described', () => {
    expect(TOOLS.map((t) => t.spec.name)).toEqual(['read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep', 'delete_file', 'move_file', 'todo_write', 'check_page', 'run_script', 'bash']);
    expect(TOOL_LIST.map((t) => `${t.name}:${t.kind}`)).toEqual([
      'read_file:read', 'write_file:write', 'edit_file:write', 'list_dir:read', 'glob:read', 'grep:read', 'delete_file:write', 'move_file:write', 'todo_write:meta', 'check_page:read', 'run_script:read', 'bash:exec',
    ]);
    for (const t of TOOLS) {
      const schema = t.spec.parameters as { type: string; properties: Record<string, { type: string; description: string }>; required: string[] };
      expect(schema.type).toBe('object');
      expect(t.spec.description.length).toBeGreaterThan(20);
      expect(t.spec.description.length).toBeLessThan(330);
      for (const [name, prop] of Object.entries(schema.properties)) {
        expect(['string', 'integer', 'boolean', 'array']).toContain(prop.type);
        expect(prop.description, `${t.spec.name}.${name}`).not.toBe('');
      }
      for (const name of schema.required) expect(schema.properties[name]).toBeDefined();
      // The example in every error message is itself a call that can be read.
      expect(readArgs(t.spec.name, t.params, t.example, JSON.parse(t.example)).ok).toBe(true);
    }
    // All the definitions together stay small: they are sent with every request.
    expect(estimateTokens(JSON.stringify(TOOLS.map((t) => t.spec)))).toBeLessThan(1700);
  });

  test('offers what the project can do', () => {
    const names = (ws: MemoryWorkspace, mode: 'ask' | 'auto' | 'plan') => toolsFor(ws, mode).map((t) => t.spec.name);
    expect(names(new MemoryWorkspace(), 'ask')).not.toContain('bash');
    expect(names(new MemoryWorkspace({}, { shell: () => [] }), 'ask')).toContain('bash');
    expect(names(new MemoryWorkspace({}, { shell: () => [] }), 'plan')).toEqual(['read_file', 'list_dir', 'glob', 'grep', 'todo_write', 'check_page', 'run_script']);
    expect(names(new MemoryWorkspace({}, { caps: { write: false } }), 'auto')).toEqual(['read_file', 'list_dir', 'glob', 'grep', 'todo_write', 'check_page', 'run_script']);
  });

  test('finds a tool by the names models use for it', () => {
    const found = (name: string) => findTool(name)?.spec.name;
    expect(found('read_file')).toBe('read_file');
    expect(found('ReadFile')).toBe('read_file');
    expect(found('functions.read_file')).toBe('read_file');
    expect(found('default_api:write_file')).toBe('write_file');
    expect(found('str_replace_editor')).toBe('edit_file');
    expect(found('search_replace')).toBe('edit_file');
    expect(found('ls')).toBe('list_dir');
    expect(found('rg')).toBe('grep');
    expect(found('run_terminal_cmd')).toBe('bash');
    expect(found('TodoWrite')).toBe('todo_write');
    expect(found('rm')).toBe('delete_file');
    expect(found('mv')).toBe('move_file');
    expect(found('constructor')).toBeUndefined();
    expect(found('__proto__')).toBeUndefined();
    expect(found('teleport')).toBeUndefined();
    expect(found('')).toBeUndefined();
  });
});

describe('read_file', () => {
  test('returns numbered lines and says how long the file is', async () => {
    const { ctx } = setup();
    const res = await call('read_file', { path: 'src/util.js' }, ctx);
    expect(res.content).toBe('[src/util.js: 3 lines]\n    1\texport function add(a, b) {\n    2\t  return a + b;\n    3\t}');
    expect(res.isError).toBeUndefined();
    expect(res.display).toEqual({ kind: 'text', text: 'export function add(a, b) {\n  return a + b;\n}' });
    expect(res.effect).toEqual({ read: { path: 'src/util.js', from: 1, to: 3 } });
    expect(ctx.files.seen('src/util.js')).toBe(true);
  });

  test('reads 600 lines at a time and tells how to go on', async () => {
    const text = Array.from({ length: 1500 }, (_, i) => `l${i + 1}`).join('\n');
    const { ctx } = setup({ 'big.txt': text });
    const first = await call('read_file', { path: 'big.txt' }, ctx);
    expect(first.content.split('\n')[0]).toBe('[big.txt: lines 1 to 600 of 1500]');
    expect(first.content.split('\n')[600]).toBe('  600\tl600');
    expect(first.content.split('\n').at(-1)).toBe('[900 more lines below. To go on, call read_file with path "big.txt" and offset 601.]');
    const next = await call('read_file', { path: 'big.txt', offset: 601, limit: 3 }, ctx);
    expect(next.content).toBe('[big.txt: lines 601 to 603 of 1500]\n  601\tl601\n  602\tl602\n  603\tl603\n[897 more lines below. To go on, call read_file with path "big.txt" and offset 604.]');
    const tail = await call('read_file', { path: 'big.txt', offset: 1499 }, ctx);
    expect(tail.content).toBe('[big.txt: lines 1499 to 1500 of 1500]\n 1499\tl1499\n 1500\tl1500');
    // 601 lines shown in the model's copy, 60 in the row the user sees.
    expect((first.display as { text: string }).text.split('\n')).toHaveLength(61);
  });

  test('never returns more than the budget', async () => {
    const text = Array.from({ length: 600 }, (_, i) => `this is line number ${i + 1} and it has a fair number of words in it`).join('\n');
    const { ctx } = setup({ 'big.txt': text }, { budget: 1500 });
    const res = await call('read_file', { path: 'big.txt' }, ctx);
    expect(estimateTokens(res.content)).toBeLessThanOrEqual(1500);
    expect(res.content).toMatch(/\[The rest did not fit in one result\. \d+ more lines below\. To go on, call read_file with path "big\.txt" and offset \d+\.\]$/);
    const shown = Number(/lines 1 to (\d+) of 600/.exec(res.content)![1]);
    expect(res.effect).toEqual({ read: { path: 'big.txt', from: 1, to: shown } });
  });

  test('accepts other names and forms for its arguments', async () => {
    const { ctx } = setup();
    const want = (await call('read_file', { path: 'src/util.js', offset: 2, limit: 1 }, ctx)).content;
    expect(want).toBe('[src/util.js: lines 2 to 2 of 3]\n    2\t  return a + b;\n[1 more line below. To go on, call read_file with path "src/util.js" and offset 3.]');
    for (const raw of [
      { file_path: 'src/util.js', offset: '2', limit: '1' },
      { filepath: './src/util.js', start_line: 2, end_line: 2 },
      { filename: '/src/util.js', line: 2, lines: 1 },
      { FilePath: 'src\\util.js', from: 2.0, count: 1 },
      { arguments: { path: '`src/util.js`', offset: 2, limit: 1 } },
      { path: ' "src/util.js" ', offset: 2, limit: 1, explanation: 'ignored' },
    ]) {
      expect((await call('read_file', raw, ctx)).content, JSON.stringify(raw)).toBe(want);
    }
  });

  test('refuses what it cannot read, and says what to do', async () => {
    const { ctx } = setup({ ...FILES, 'empty.txt': '', 'huge.txt': 'x'.repeat(2 * 1024 * 1024 + 1), 'data.bin2': new Uint8Array([0, 1, 2]) });
    const error = async (raw: Record<string, unknown>) => {
      const res = await call('read_file', raw, ctx);
      expect(res.isError, JSON.stringify(raw)).toBe(true);
      return res.content;
    };
    expect(await error({ path: '../etc/passwd' })).toBe('"../etc/passwd" is not a path in this project: the path leaves the project. Paths are relative to the project folder, like src/app.js.');
    expect(await error({ path: 'src/../../x' })).toContain('the path leaves the project');
    expect(await error({ path: 'C:\\Users\\me\\a.txt' })).toContain('not a drive path');
    expect(await error({ path: '~/notes.txt' })).toContain('not a home folder path');
    expect(await error({ path: 'a\u0000b' })).toContain('control character');
    expect(await error({})).toBe('read_file needs "path". Example: {"path": "src/app.js"}');
    expect(await error({ path: { name: 'x' } })).toBe('read_file: "path" must be text, but got an object. Example: {"path": "src/app.js"}');
    expect(await error({ path: 'src/util.js', offset: 'ten' })).toBe('read_file: "offset" must be a whole number, but got text. Example: {"path": "src/app.js"}');
    expect(await error({ path: 'logo.png' })).toBe('logo.png is a binary file (an image, archive, font or similar), so it cannot be read as text. Do not try to read it again.');
    expect(await error({ path: 'data.bin2' })).toBe('data.bin2 is a binary file, so it cannot be read as text.');
    expect(await error({ path: 'src' })).toBe('src is a folder, not a file. Use list_dir to see what is in it.');
    expect(await error({ path: '' })).toContain('read_file needs the path of a file, not the project folder');
    expect(await error({ path: 'huge.txt' })).toBe('huge.txt is too large to read (over 2 MB). Use grep to find the part you need.');
    expect(await error({ path: 'src/utils.js' })).toBe('There is no file at src/utils.js. Did you mean src/util.js?');
    expect(await error({ path: 'app.js' })).toBe('There is no file at app.js. Did you mean src/app.js?');
    expect(await error({ path: 'zzz/qqq.txt' })).toBe('There is no file at zzz/qqq.txt. Use glob or list_dir to find the right path.');
    expect(await error({ path: 'src/util.js', offset: 9 })).toBe('src/util.js has only 3 lines, so there is nothing at line 9. Call read_file with an offset from 1 to 3.');
    expect((await call('read_file', { path: 'empty.txt' }, ctx)).content).toBe('[empty.txt is empty: it has no lines]');
  });

  test('cuts a very long line instead of letting it fill the result', async () => {
    const { ctx } = setup({ 'min.js': `${'a'.repeat(9000)}\nshort\n` });
    const res = await call('read_file', { path: 'min.js' }, ctx);
    expect(res.content).toContain('[line cut: it has 9,000 characters]');
    expect(res.content).toContain('    2\tshort');
  });
});

describe('write_file', () => {
  test('creates a file, with its folders', async () => {
    const { ctx, ws } = setup();
    const res = await call('write_file', { path: 'src/new/thing.js', content: 'export const x = 1;\n' }, ctx);
    expect(res.content).toBe('Created src/new/thing.js (1 line).');
    expect(res.display).toEqual({ kind: 'diff', path: 'src/new/thing.js', before: '', after: 'export const x = 1;\n', created: true });
    expect(res.effect).toEqual({ changed: ['src/new/thing.js'] });
    expect(ws.text('src/new/thing.js')).toBe('export const x = 1;\n');
  });

  test('will not replace a file that was not read', async () => {
    const { ctx, ws } = setup();
    const res = await call('write_file', { path: 'src/util.js', content: 'gone' }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toBe('src/util.js already exists and you have not read it in this conversation. Call read_file on it first. Then use edit_file to change part of it, or write_file to replace all of it.');
    expect(ws.text('src/util.js')).toContain('export function add');
    expect(await preview('write_file', { path: 'src/util.js', content: 'gone' }, ctx)).toBeUndefined();
  });

  test('replaces a file that was read, and shows the change before it is made', async () => {
    const { ctx, ws } = setup();
    await call('read_file', { path: 'src/util.js' }, ctx);
    const shown = await preview('write_file', { path: 'src/util.js', content: 'export const add = (a, b) => a + b;\n' }, ctx);
    expect(shown).toEqual({ kind: 'diff', path: 'src/util.js', before: 'export function add(a, b) {\n  return a + b;\n}\n', after: 'export const add = (a, b) => a + b;\n' });
    expect(ws.text('src/util.js')).toContain('export function add');
    const res = await call('write_file', { path: 'src/util.js', content: 'export const add = (a, b) => a + b;\n' }, ctx);
    expect(res.content).toBe('Replaced src/util.js (1 line; it had 3).');
    expect(ws.text('src/util.js')).toBe('export const add = (a, b) => a + b;\n');
    // What the agent wrote itself counts as seen.
    expect((await call('write_file', { path: 'src/util.js', content: 'export const add = (a, b) => b + a;\n' }, ctx)).isError).toBeUndefined();
  });

  test('will not replace a file that changed since it was read', async () => {
    const { ctx, ws } = setup();
    await call('read_file', { path: 'README.md' }, ctx);
    ws.set('README.md', '# Demo\n\nThe user added this line.\n');
    const res = await call('write_file', { path: 'README.md', content: '# New\n' }, ctx);
    expect(res.content).toBe('README.md changed since you last read it. Call read_file on it again, then make your change.');
    expect(ws.text('README.md')).toContain('The user added this line.');
  });

  test('refuses a rewrite that stands in a placeholder for real code', async () => {
    const body = Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    const { ctx, ws } = setup({ 'big.js': `${body}\n` });
    await call('read_file', { path: 'big.js' }, ctx);
    const res = await call('write_file', { path: 'big.js', content: 'export const v0 = 100;\n// ... rest of the code remains the same ...\n' }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toContain('The content has a placeholder ("// ... rest of the code remains the same ...") where the real text should be.');
    expect(res.content).toContain('this would delete 38 lines');
    expect(res.content).toContain('use edit_file to change only the part you need');
    expect(ws.text('big.js')).toBe(`${body}\n`);
  });

  test('knows a placeholder from code that only looks like one', () => {
    expect(findPlaceholder('// ... existing code ...', 'a.js')).toBe('// ... existing code ...');
    expect(findPlaceholder('  # rest of the file unchanged', 'a.py')).toBe('# rest of the file unchanged');
    expect(findPlaceholder('{/* ... rest of the component ... */}', 'a.jsx')).toBe('{/* ... rest of the component ... */}');
    expect(findPlaceholder('<!-- remaining markup omitted ... -->', 'a.html')).not.toBeNull();
    expect(findPlaceholder('... (rest of the document unchanged) ...', 'notes.md')).not.toBeNull();
    expect(findPlaceholder('const all = [...existing, item];', 'a.js')).toBeNull();
    expect(findPlaceholder('  ...previous,', 'a.js')).toBeNull();
    expect(findPlaceholder('# Existing code', 'README.md')).toBeNull();
    expect(findPlaceholder('// keep the cache warm', 'a.js')).toBeNull();
    expect(findPlaceholder('return rest.length;', 'a.js')).toBeNull();
  });

  test('keeps the line endings of the file it replaces', async () => {
    const { ctx, ws } = setup({ 'win.txt': 'a\r\nb\r\n' });
    await call('read_file', { path: 'win.txt' }, ctx);
    await call('write_file', { path: 'win.txt', content: 'a\nb\nc\n' }, ctx);
    expect(ws.text('win.txt')).toBe('a\r\nb\r\nc\r\n');
  });

  test('accepts other names for its arguments, and data where text was meant', async () => {
    const { ctx, ws } = setup();
    await call('write_file', { file_path: '/a.txt', contents: 'one' }, ctx);
    await call('write_file', { filename: 'b.txt', text: 'two' }, ctx);
    await call('write_file', { path: 'data.json', content: { name: 'demo', tags: ['a'] } }, ctx);
    await call('write_file', { path: 'n.txt', content: 42 }, ctx);
    expect(ws.text('a.txt')).toBe('one');
    expect(ws.text('b.txt')).toBe('two');
    expect(ws.text('data.json')).toBe('{\n  "name": "demo",\n  "tags": [\n    "a"\n  ]\n}\n');
    expect(ws.text('n.txt')).toBe('42');
  });

  test('says what is wrong with a call it cannot do', async () => {
    const { ctx } = setup();
    const error = async (raw: Record<string, unknown>) => (await call('write_file', raw, ctx)).content;
    expect(await error({ path: 'x.txt' })).toBe('write_file needs "content". Example: {"path": "src/hello.js", "content": "console.log(\'hello\');\\n"}');
    expect(await error({ content: 'x' })).toContain('write_file needs "path".');
    expect(await error({})).toContain('write_file needs "path" and "content".');
    expect(await error({ path: '../x.txt', content: 'x' })).toContain('the path leaves the project');
    expect(await error({ path: 'src', content: 'x' })).toBe('src is a folder. Give the path of a file inside it, like src/index.js.');
    expect(await error({ path: 'pic.png', content: 'x' })).toBe('pic.png is a binary file type. write_file only writes text files.');
    await call('read_file', { path: 'README.md' }, ctx);
    expect(await error({ path: 'README.md', content: '# Demo\n' })).toBe('README.md already has exactly this content. Nothing was changed.');
  });

  test('a read-only project is explained, not attempted', async () => {
    const { ctx } = setup(FILES, { caps: { write: false } });
    for (const [name, raw] of [
      ['write_file', { path: 'x.txt', content: 'x' }],
      ['edit_file', { path: 'README.md', old_string: 'Demo', new_string: 'X' }],
      ['delete_file', { path: 'README.md' }],
      ['move_file', { from: 'README.md', to: 'R.md' }],
    ] as const) {
      const res = await call(name, raw, ctx);
      expect(res.isError).toBe(true);
      expect(res.content).toBe('This project is read-only, so nothing in it can be changed. Tell the user what you would change instead.');
    }
  });

  test('reminds to check the page after writing one', async () => {
    const { ctx } = setup();
    expect((await call('write_file', { path: 'about.html', content: '<p>About</p>\n' }, ctx)).content).toBe('Created about.html (1 line). Call check_page to make sure the page loads without errors.');
  });
});

describe('edit_file', () => {
  const read = async (ctx: Ctx, path: string) => call('read_file', { path }, ctx);

  test('replaces exact text and shows the lines around the change', async () => {
    const { ctx, ws } = setup();
    await read(ctx, 'src/util.js');
    const res = await call('edit_file', { path: 'src/util.js', old_string: '  return a + b;', new_string: '  const sum = a + b;\n  return sum;' }, ctx);
    expect(res.content).toBe('Edited src/util.js: 1 replacement at line 2.\nThe file now reads, around the change:\n    1\texport function add(a, b) {\n    2\t  const sum = a + b;\n    3\t  return sum;\n    4\t}');
    expect(res.display).toEqual({ kind: 'diff', path: 'src/util.js', before: 'export function add(a, b) {\n  return a + b;\n}\n', after: 'export function add(a, b) {\n  const sum = a + b;\n  return sum;\n}\n' });
    expect(res.effect).toEqual({ changed: ['src/util.js'] });
    expect(ws.text('src/util.js')).toBe('export function add(a, b) {\n  const sum = a + b;\n  return sum;\n}\n');
  });

  test('needs the file to have been read', async () => {
    const { ctx, ws } = setup();
    const res = await call('edit_file', { path: 'src/util.js', old_string: 'a + b', new_string: 'b + a' }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toBe('You have not read src/util.js in this conversation. Call read_file on it first, then send the edit again with text copied from what you read.');
    expect(ws.text('src/util.js')).toContain('a + b');
  });

  test('gives the engine\'s reason and the closest line when the text is not there', async () => {
    const { ctx } = setup();
    await read(ctx, 'src/util.js');
    const res = await call('edit_file', { path: 'src/util.js', old_string: 'export function addAll(a, b) {', new_string: 'x' }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toBe(
      'src/util.js was not changed. old_string was not found in the file. Read the file again and copy the exact text, including spaces.\nThe closest line in the file is line 1: export function add(a, b) {\nLeave out the line numbers that read_file puts in front of each line.',
    );
    expect(await preview('edit_file', { path: 'src/util.js', old_string: 'nope nope', new_string: 'x' }, ctx)).toBeUndefined();
  });

  test('more than one match is refused unless replace_all is set', async () => {
    const { ctx, ws } = setup({ 'a.css': 'a { color: red; }\nb { color: red; }\n' });
    await read(ctx, 'a.css');
    const res = await call('edit_file', { path: 'a.css', old_string: 'red', new_string: 'blue' }, ctx);
    expect(res.content).toBe('a.css was not changed. old_string appears 2 times. Add more surrounding lines so it is unique, or set replace_all to true.');
    const all = await call('edit_file', { path: 'a.css', old_string: 'red', new_string: 'blue', replace_all: 'true' }, ctx);
    expect(all.content).toContain('Edited a.css: 2 replacements, the first at line 1.');
    expect(ws.text('a.css')).toBe('a { color: blue; }\nb { color: blue; }\n');
  });

  test('forgives line numbers copied from read_file', async () => {
    const { ctx, ws } = setup();
    await read(ctx, 'src/util.js');
    const res = await call('edit_file', { path: 'src/util.js', old_string: '    2\t  return a + b;', new_string: '    2\t  return b + a;' }, ctx);
    expect(res.isError).toBeUndefined();
    expect(ws.text('src/util.js')).toBe('export function add(a, b) {\n  return b + a;\n}\n');
    expect(stripLineNumbers('    1\ta\n   12\tb')).toBe('a\nb');
    expect(stripLineNumbers('    1\ta\nplain')).toBeNull();
    expect(stripLineNumbers('12 apples')).toBeNull();
  });

  test('forgives wrong indentation and says so', async () => {
    const { ctx, ws } = setup({ 'a.py': 'def f():\n    if x:\n        return 1\n' });
    await read(ctx, 'a.py');
    const res = await call('edit_file', { path: 'a.py', old_string: 'if x:\n    return 1', new_string: 'if x:\n    return 2' }, ctx);
    expect(res.content).toContain('The text matched after ignoring a difference in indentation');
    expect(ws.text('a.py')).toBe('def f():\n    if x:\n        return 2\n');
  });

  test('accepts other names for its arguments', async () => {
    const { ctx, ws } = setup();
    await read(ctx, 'README.md');
    await call('edit_file', { file_path: 'README.md', old_str: 'Demo', new_str: 'One' }, ctx);
    await call('edit_file', { filename: 'README.md', old_text: 'One', new_text: 'Two' }, ctx);
    await call('edit_file', { file: 'README.md', search: 'Two', replace: 'Three', replaceAll: false }, ctx);
    expect(ws.text('README.md')).toBe('# Three\n');
  });

  test('says what is wrong with a call it cannot do', async () => {
    const { ctx, ws } = setup();
    await read(ctx, 'README.md');
    const error = async (raw: Record<string, unknown>) => {
      const res = await call('edit_file', raw, ctx);
      expect(res.isError).toBe(true);
      return res.content;
    };
    expect(await error({ path: 'README.md', old_string: 'Demo', new_string: 'Demo' })).toBe('README.md was not changed. old_string and new_string are the same, so there is nothing to change.');
    expect(await error({ path: 'README.md', old_string: '', new_string: 'x' })).toBe('README.md was not changed. old_string is empty. Give the exact text to replace, or use write_file to replace the whole file.');
    expect(await error({ path: 'README.md', new_string: 'x' })).toContain('edit_file needs "old_string".');
    expect(await error({ path: 'missing.md', old_string: 'a', new_string: 'b' })).toBe('There is no file at missing.md. Use glob or list_dir to find the right path. To create a new file, use write_file.');
    expect(await error({ path: '../README.md', old_string: 'a', new_string: 'b' })).toContain('the path leaves the project');
    expect(await error({ path: 'src', old_string: 'a', new_string: 'b' })).toBe('src is a folder, not a file.');
    expect(await error({ path: 'logo.png', old_string: 'a', new_string: 'b' })).toBe('logo.png is a binary file, so it cannot be edited as text.');
    expect(ws.text('README.md')).toBe('# Demo\n');
  });

  test('an empty old_string on a missing file creates it', async () => {
    const { ctx, ws } = setup();
    const res = await call('edit_file', { path: 'fresh.txt', old_string: '', new_string: 'hello\n' }, ctx);
    expect(res.content).toContain('Created fresh.txt.');
    expect(ws.text('fresh.txt')).toBe('hello\n');
  });

  test('the excerpt of a long change shows its start and its end', () => {
    const text = Array.from({ length: 100 }, (_, i) => `row ${i + 1}`).join('\n');
    const out = excerpt(text, 10, 60).split('\n');
    expect(out[0]).toBe('    7\trow 7');
    expect(out).toHaveLength(31);
    expect(out[18]).toBe('      [... 36 lines not shown ...]');
    expect(out.at(-1)).toBe('   72\trow 72');
    expect(excerpt('', 1, 1)).toBe('(the file is now empty)');
  });
});

describe('list_dir', () => {
  test('lists a folder: folders first, with sizes for files', async () => {
    const { ctx } = setup();
    const root = await call('list_dir', {}, ctx);
    expect(root.content).toBe('The project folder holds 5 entries (folders end with /):\nnode_modules/\nsrc/\nREADME.md (7 B)\nindex.html (63 B)\nlogo.png (6 B)');
    expect(root.display).toEqual({ kind: 'files', paths: ['node_modules/', 'src/', 'README.md', 'index.html', 'logo.png'], note: '5 entries' });
    for (const raw of [{ path: 'src' }, { dir: './src/' }, { directory: '/src' }, { folder: 'src/styles/..' }]) {
      expect((await call('list_dir', raw, ctx)).content, JSON.stringify(raw)).toBe('src holds 3 entries (folders end with /):\nsrc/styles/\nsrc/app.js (57 B)\nsrc/util.js (46 B)');
    }
    expect((await call('list_dir', { path: '.' }, ctx)).content).toContain('The project folder holds 5 entries');
  });

  test('says when a folder is empty, missing, or a file', async () => {
    const { ctx, ws } = setup();
    ws.mkdirSync('empty');
    expect((await call('list_dir', { path: 'empty' }, ctx)).content).toBe('empty is empty.');
    expect((await call('list_dir', { path: 'nope' }, ctx)).content).toBe('There is no folder at nope. Call list_dir without a path to see the project folder.');
    expect((await call('list_dir', { path: 'README.md' }, ctx)).content).toBe('README.md is a file, not a folder. Use read_file to read it.');
    expect((await call('list_dir', { path: '../..' }, ctx)).content).toContain('the path leaves the project');
  });

  test('a very full folder is cut at 200 entries', async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 250; i++) many[`f${String(i).padStart(3, '0')}.txt`] = 'x';
    const { ctx } = setup(many);
    const res = await call('list_dir', {}, ctx);
    expect(res.content).toContain('The project folder holds 250 entries');
    expect(res.content).toContain('[... 50 more entries not shown. Use glob with a pattern to find a file.]');
  });
});

describe('glob', () => {
  test('finds files by pattern, outside ignored folders', async () => {
    const { ctx } = setup();
    expect((await call('glob', { pattern: '**/*.js' }, ctx)).content).toBe('2 files match **/*.js:\nsrc/app.js\nsrc/util.js');
    expect((await call('glob', { pattern: '*.css' }, ctx)).content).toBe('1 file matches *.css:\nsrc/styles/main.css');
    expect((await call('glob', { pattern: 'src/*.js' }, ctx)).display).toEqual({ kind: 'files', paths: ['src/app.js', 'src/util.js'], note: '2 matches' });
    expect((await call('glob', { pattern: 'src' }, ctx)).content).toContain('3 files match src:');
    expect((await call('glob', { glob: './src/**' }, ctx)).content).toContain('src/styles/main.css');
    expect((await call('glob', { pattern: '*.js', path: 'src' }, ctx)).content).toContain('2 files match src/**/*.js');
  });

  test('says when nothing matches, and how patterns look', async () => {
    const { ctx } = setup();
    const res = await call('glob', { pattern: '**/*.rs' }, ctx);
    expect(res.content).toBe('No files match **/*.rs. Patterns look like **/*.js (every .js file) or src/**/*.css (under src). Ignored folders such as node_modules are not searched.');
    expect(res.isError).toBeUndefined();
    expect((await call('glob', {}, ctx)).content).toBe('glob needs "pattern". Example: {"pattern": "**/*.css"}');
  });

  test('tidies the patterns models write', () => {
    expect(cleanPattern('./src/*.js', '')).toBe('src/*.js');
    expect(cleanPattern('/src/', '')).toBe('src/**/*');
    expect(cleanPattern('', '')).toBe('**/*');
    expect(cleanPattern('*.ts', 'src')).toBe('src/**/*.ts');
    expect(cleanPattern('lib/*.ts', 'src/')).toBe('src/lib/*.ts');
    expect(cleanPattern('src/*.ts', 'src')).toBe('src/*.ts');
  });
});

describe('grep', () => {
  test('finds lines, as path:line: text', async () => {
    const { ctx } = setup();
    const res = await call('grep', { query: 'ADD' }, ctx);
    expect(res.content).toBe("3 matches in 2 files:\nsrc/app.js:1: import { add } from './util.js';\nsrc/app.js:2: console.log(add(1, 2));\nsrc/util.js:1: export function add(a, b) {");
    expect(res.display).toEqual({
      kind: 'matches',
      matches: [
        { path: 'src/app.js', line: 1, text: "import { add } from './util.js';" },
        { path: 'src/app.js', line: 2, text: 'console.log(add(1, 2));' },
        { path: 'src/util.js', line: 1, text: 'export function add(a, b) {' },
      ],
    });
  });

  test('takes its options under the names models use', async () => {
    const { ctx } = setup();
    expect((await call('grep', { q: 'add', case_sensitive: 'true', include: 'src/util.js' }, ctx)).content).toBe('1 match in 1 file in src/util.js:\nsrc/util.js:1: export function add(a, b) {');
    expect((await call('grep', { pattern: 'ADD', caseSensitive: true }, ctx)).content).toContain('No matches for "ADD".');
    expect((await call('grep', { query: 'color', path: 'src/styles' }, ctx)).content).toContain('1 match in 1 file in src/styles/**');
    expect((await call('grep', { search: '^export\\s+function', regex: 'true' }, ctx)).content).toContain('src/util.js:1');
    expect((await call('grep', { query: 'log(', glob: '*.js' }, ctx)).content).toContain('src/app.js:2');
  });

  test('says when there is nothing, and helps with a pattern typed as plain text', async () => {
    const { ctx } = setup();
    expect((await call('grep', { query: 'zebra' }, ctx)).content).toBe('No matches for "zebra". Try a shorter or different word.');
    expect((await call('grep', { query: 'add\\(.*\\)' }, ctx)).content).toBe('No matches for "add\\(.*\\)". The query was searched as plain text; set regex to true if it is a pattern.');
    expect((await call('grep', { query: '(', regex: true }, ctx)).content).toMatch(/^The search failed: .*If the query is not meant as a regular expression, set regex to false\.$/);
    expect((await call('grep', { query: '  ' }, ctx)).content).toBe('grep needs a "query": the text to search for.');
    expect((await call('grep', {}, ctx)).content).toContain('grep needs "query".');
  });

  test('says when matches were left out', async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 150; i++) many[`f${i}.txt`] = 'needle\n';
    const { ctx } = setup(many);
    const res = await call('grep', { query: 'needle' }, ctx);
    expect(res.content).toContain('100 matches in 100 files');
    expect(res.content).toContain('[More matches were left out. Narrow the search with a longer query or with include.]');
    expect(res.display).toMatchObject({ kind: 'matches', truncated: true });
  });

  test('turns a folder or file name into a glob', () => {
    expect(includeGlob('src')).toBe('src/**');
    expect(includeGlob('./src/')).toBe('src/**');
    expect(includeGlob('src/app.js')).toBe('src/app.js');
    expect(includeGlob('**/*.ts')).toBe('**/*.ts');
    expect(includeGlob('')).toBeUndefined();
    expect(includeGlob('.')).toBeUndefined();
  });
});

describe('delete_file', () => {
  test('deletes a file and shows what it held', async () => {
    const { ctx, ws } = setup();
    expect(await preview('delete_file', { path: 'README.md' }, ctx)).toEqual({ kind: 'diff', path: 'README.md', before: '# Demo\n', after: '' });
    expect(ws.has('README.md')).toBe(true);
    const res = await call('delete_file', { file_path: './README.md' }, ctx);
    expect(res.content).toBe('Deleted README.md (1 line).');
    expect(res.effect).toEqual({ changed: ['README.md'] });
    expect(ws.has('README.md')).toBe(false);
  });

  test('deletes a binary file and an empty folder, but not a folder with files', async () => {
    const { ctx, ws } = setup();
    ws.mkdirSync('empty');
    expect((await call('delete_file', { path: 'logo.png' }, ctx)).content).toBe('Deleted logo.png.');
    expect((await call('delete_file', { path: 'empty' }, ctx)).content).toBe('Deleted the empty folder empty.');
    const res = await call('delete_file', { path: 'src' }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toBe('src is a folder with 3 entries in it. delete_file removes one file at a time, or an empty folder. Delete the files you mean one by one.');
    expect(ws.has('src/app.js')).toBe(true);
  });

  test('says what is wrong with a call it cannot do', async () => {
    const { ctx } = setup();
    expect((await call('delete_file', { path: 'nope.txt' }, ctx)).content).toBe('There is no file at nope.txt. Use glob or list_dir to find the right path.');
    expect((await call('delete_file', { path: '' }, ctx)).content).toBe('delete_file needs the path of a file. The project folder itself cannot be deleted.');
    expect((await call('delete_file', { path: '../x' }, ctx)).content).toContain('the path leaves the project');
    expect((await call('delete_file', {}, ctx)).content).toContain('delete_file needs "path".');
  });
});

describe('move_file', () => {
  test('moves a file', async () => {
    const { ctx, ws } = setup();
    expect(await preview('move_file', { from: 'src/util.js', to: 'src/lib/util.js' }, ctx)).toEqual({ kind: 'files', paths: ['src/util.js', 'src/lib/util.js'], note: 'Move src/util.js to src/lib/util.js' });
    const res = await call('move_file', { source: 'src/util.js', destination: '/src/lib/util.js' }, ctx);
    expect(res.content).toContain('Moved src/util.js to src/lib/util.js.');
    expect(res.content).toContain('use grep to find them');
    expect(res.effect).toEqual({ changed: ['src/util.js', 'src/lib/util.js'] });
    expect(ws.has('src/util.js')).toBe(false);
    expect(ws.text('src/lib/util.js')).toContain('export function add');
    await call('move_file', { old_path: 'README.md', new_path: 'docs/README.md' }, ctx);
    expect(ws.has('docs/README.md')).toBe(true);
  });

  test('says what is wrong with a call it cannot do', async () => {
    const { ctx, ws } = setup();
    const error = async (raw: Record<string, unknown>) => {
      const res = await call('move_file', raw, ctx);
      expect(res.isError).toBe(true);
      return res.content;
    };
    expect(await error({ from: 'src/util.js', to: 'src/app.js' })).toBe('src/app.js already exists. Choose another name, or delete it first with delete_file.');
    expect(await error({ from: 'src/util.js', to: 'src/styles' })).toBe('src/styles is a folder. Give the full new path of the file, like src/styles/util.js.');
    expect(await error({ from: 'src', to: 'lib' })).toBe('src is a folder. move_file moves one file at a time: move the files inside it one by one.');
    expect(await error({ from: 'nope.js', to: 'x.js' })).toContain('There is no file at nope.js.');
    expect(await error({ from: 'README.md', to: 'README.md' })).toBe('"from" and "to" are both README.md. Nothing to move.');
    expect(await error({ from: 'README.md', to: '../README.md' })).toContain('the path leaves the project');
    expect(await error({ from: 'README.md' })).toContain('move_file needs "to".');
    expect(ws.has('src/util.js')).toBe(true);
  });
});

describe('todo_write', () => {
  test('replaces the list and counts it', async () => {
    const { ctx } = setup();
    const res = await call('todo_write', { todos: [{ text: 'Read the page', status: 'done' }, { text: 'Fix the button', status: 'in_progress' }, { text: 'Check it', status: 'pending' }] }, ctx);
    expect(res.content).toBe('Todo list saved: 1 done, 1 in progress, 1 pending.');
    expect(res.display).toEqual({ kind: 'todos', todos: ctx.todoList });
    expect(ctx.todoList).toHaveLength(3);
    expect((await call('todo_write', { todos: [] }, ctx)).content).toBe('The todo list is now empty.');
    expect(ctx.todoList).toEqual([]);
  });

  test('reads the shapes models use', async () => {
    const { ctx } = setup();
    expect(readTodo('Just a sentence')).toEqual({ text: 'Just a sentence', status: 'pending' });
    expect(readTodo({ content: 'A', status: 'completed' })).toEqual({ text: 'A', status: 'done' });
    expect(readTodo({ title: 'B', status: 'In-Progress' })).toEqual({ text: 'B', status: 'in_progress' });
    expect(readTodo({ task: 'C', done: true })).toEqual({ text: 'C', status: 'done' });
    expect(readTodo({ description: 'D', status: 'constructor' })).toEqual({ text: 'D', status: 'pending' });
    expect(readTodo({ status: 'done' })).toBeNull();
    expect(readTodo(7)).toBeNull();
    expect(readTodo('   ')).toBeNull();

    const res = await call('todo_write', { items: '[{"text":"A","status":"in_progress"},{"text":"B","status":"doing"},{"nope":1}]' }, ctx);
    expect(res.content).toBe('Todo list saved: 0 done, 2 in progress, 0 pending. Keep only one item in progress at a time. 1 item could not be read and was left out.');
    expect((await call('todo_write', { todos: [{ text: 'A', status: 'done' }] }, ctx)).content).toBe('Todo list saved: 1 done, 0 in progress, 0 pending. Every item is done.');
    expect((await call('todo_write', { todos: [{ x: 1 }] }, ctx)).isError).toBe(true);
    expect((await call('todo_write', { todos: 'do things' }, ctx)).content).toContain('todo_write: "todos" must be a list, but got text.');
    expect((await call('todo_write', {}, ctx)).content).toContain('todo_write needs "todos".');
  });
});

describe('check_page', () => {
  test('says plainly when the page is fine and printed nothing', async () => {
    const { ctx, runtime } = setup();
    const res = await call('check_page', { path: 'index.html' }, ctx);
    expect(res.content).toBe('index.html loaded without errors (5 ms).\nNothing was printed to the console.');
    expect(res.isError).toBeUndefined();
    expect(res.display).toEqual({ kind: 'text', text: 'No errors. Nothing was printed.' });
    expect(runtime.checked).toEqual(['index.html']);
  });

  test('returns the console output and the errors', async () => {
    const { ctx, runtime } = setup();
    runtime.answers.set('index.html', ran([['log', 'starting'], ['log', 'starting'], ['warn', 'slow'], ['error', "Uncaught TypeError: Cannot read properties of undefined (reading 'time')"]], { ok: false, error: 'TypeError at src/app.js:2' }));
    const res = await call('check_page', {}, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toBe(
      "index.html loaded with an error.\nError: TypeError at src/app.js:2\nConsole output:\n[log] starting (2 times)\n[warn] slow\n[error] Uncaught TypeError: Cannot read properties of undefined (reading 'time')\nFix the cause in the code, then call check_page again.",
    );
    runtime.answers.set('index.html', ran([['log', '3']]));
    expect((await call('check_page', { page: 'index.html' }, ctx)).content).toBe('index.html loaded without errors (5 ms).\nConsole output:\n[log] 3');
    runtime.answers.set('index.html', ran([['error', 'Failed to load x.css']]));
    expect((await call('check_page', {}, ctx)).content).toContain('index.html loaded, but the console shows 1 error.');
    runtime.answers.set('index.html', ran([], { ok: false, timedOut: true, ms: 8000 }));
    expect((await call('check_page', {}, ctx)).content).toContain('index.html did not finish in time (stopped after 8000 ms).');
  });

  test('finds the page to check, or says there is none', async () => {
    const pages = new MemoryWorkspace({ 'site/about.html': 'x', 'site/index.html': 'x', 'deep/er/index.html': 'x', 'a.js': 'x' });
    expect(await findPage(pages, new AbortController().signal)).toBe('site/index.html');
    const { ctx } = setup({ 'a.js': 'x', 'site/index.html': 'x' });
    expect((await call('check_page', { path: 'site' }, ctx)).content).toContain('site/index.html loaded without errors');
    expect((await call('check_page', { path: 'a.js' }, ctx)).content).toBe('check_page loads HTML pages, and a.js is not one. Give the path of the .html file that uses it. To run a script by itself, use run_script.');
    expect((await call('check_page', { path: 'missing.html' }, ctx)).content).toContain('There is no file at missing.html.');
    expect((await call('check_page', { path: '../index.html' }, ctx)).content).toContain('the path leaves the project');
    const none = setup({ 'a.js': 'x' });
    expect((await call('check_page', {}, none.ctx)).content).toBe('There is no HTML page in this project, so there is nothing to check. Create one first, or give its path.');
  });

  test('a run that breaks is an error result, not an exception', async () => {
    const { ctx, runtime } = setup();
    runtime.answers.set('index.html', () => {
      throw new Error('the sandbox could not start');
    });
    const res = await call('check_page', {}, ctx);
    expect(res).toEqual({ content: 'index.html could not be checked: the sandbox could not start', isError: true });
  });
});

describe('run_script', () => {
  test('runs a script and returns what it printed', async () => {
    const { ctx, runtime } = setup();
    runtime.answers.set('src/app.js', ran([['log', '3']]));
    expect((await call('run_script', { path: 'src/app.js' }, ctx)).content).toBe('src/app.js ran without errors (5 ms).\nConsole output:\n[log] 3');
    expect((await call('run_script', { script: 'src/util.js' }, ctx)).content).toBe('src/util.js ran without errors (5 ms).\nNothing was printed to the console.');
    runtime.answers.set('src/app.js', ran([], { ok: false, error: 'ReferenceError: add is not defined' }));
    const failed = await call('run_script', { path: 'src/app.js' }, ctx);
    expect(failed.isError).toBe(true);
    expect(failed.content).toBe('src/app.js ran with an error.\nError: ReferenceError: add is not defined\nNothing was printed to the console.\nFix the cause in the code, then call run_script again.');
    expect(runtime.scripts).toEqual(['src/app.js', 'src/util.js', 'src/app.js']);
  });

  test('says what it cannot run', async () => {
    const { ctx } = setup({ ...FILES, 'main.py': 'print(1)\n' });
    expect((await call('run_script', { path: 'main.py' }, ctx)).content).toBe('run_script runs .js, .mjs and .ts files, and main.py is not one. There is no shell in this project, so other languages cannot be run here.');
    expect((await call('run_script', { path: 'index.html' }, ctx)).content).toBe('index.html is an HTML page. Use check_page to load it.');
    expect((await call('run_script', { path: 'src/nope.js' }, ctx)).content).toContain('There is no file at src/nope.js.');
    expect((await call('run_script', { path: '../x.js' }, ctx)).content).toContain('the path leaves the project');
    expect((await call('run_script', {}, ctx)).content).toContain('run_script needs "path".');
  });
});

describe('bash', () => {
  const shell = (command: string) => {
    if (command === 'npm test') return [{ kind: 'out' as const, data: 'PASS a.test.js\n' }, { kind: 'err' as const, data: 'warn: slow\n' }, { kind: 'exit' as const, code: 0 }];
    if (command === 'false') return [{ kind: 'exit' as const, code: 1 }];
    if (command === 'true') return [{ kind: 'exit' as const, code: 0 }];
    if (command === 'yes') return [...Array.from({ length: 3000 }, (_, i) => ({ kind: 'out' as const, data: `line ${i}\n` })), { kind: 'exit' as const, code: 0 }];
    if (command === 'sleep 999') return [{ kind: 'out' as const, data: 'waiting\n' }, { kind: 'exit' as const, code: null }];
    throw new Error('spawn failed');
  };

  test('runs a command, streams its output and reports the exit code', async () => {
    const { ctx } = setup(FILES, { shell });
    const res = await call('bash', { command: 'npm test' }, ctx);
    expect(res.content).toBe('PASS a.test.js\nwarn: slow\n[exit code 0]');
    expect(res.isError).toBeUndefined();
    expect(res.display).toEqual({ kind: 'output', command: 'npm test', output: 'PASS a.test.js\nwarn: slow\n', exitCode: 0 });
    expect(ctx.shown).toEqual([
      { kind: 'output', command: 'npm test', output: 'PASS a.test.js\n', exitCode: null },
      { kind: 'output', command: 'npm test', output: 'PASS a.test.js\nwarn: slow\n', exitCode: null },
    ]);
    expect(await preview('bash', { cmd: ' npm test ' }, ctx)).toEqual({ kind: 'output', command: 'npm test', output: '', exitCode: null });
  });

  test('says plainly when nothing was printed, and marks a failing command', async () => {
    const { ctx } = setup(FILES, { shell });
    expect((await call('bash', { cmd: 'true' }, ctx)).content).toBe('The command printed nothing.\n[exit code 0]');
    const failed = await call('bash', { command: 'false' }, ctx);
    expect(failed).toMatchObject({ content: 'The command printed nothing.\n[exit code 1]', isError: true });
    const killed = await call('bash', { command: 'sleep 999', timeout_ms: '2000' }, ctx);
    expect(killed.content).toBe('waiting\n[The command did not finish: it was stopped, or ran longer than 2 s.]');
    expect((await call('bash', { command: 'boom' }, ctx)).content).toBe('The command could not be run: spawn failed');
  });

  test('cuts long output from the middle', async () => {
    const { ctx } = setup(FILES, { shell, budget: 1500 });
    const res = await call('bash', { command: 'yes' }, ctx);
    expect(estimateTokens(res.content)).toBeLessThanOrEqual(1500);
    expect(res.content).toContain('line 0\n');
    expect(res.content).toMatch(/\[\.\.\. \d+ lines omitted \.\.\.\]/);
    expect(res.content).toContain('line 2999\n[exit code 0]');
  });

  test('needs a command, a shell, and a yes', async () => {
    const { ctx } = setup(FILES, { shell });
    expect((await call('bash', { command: '  ' }, ctx)).content).toBe('bash needs a "command" to run, like npm test.');
    expect((await call('bash', {}, ctx)).content).toContain('bash needs "command".');
    expect(await preview('bash', { command: '' }, ctx)).toBeUndefined();
    const none = setup();
    expect((await call('bash', { command: 'ls' }, none.ctx)).content).toContain('There is no shell in this project');
    const denied = setup(FILES, { shell, approved: false });
    expect((await call('bash', { command: 'npm test' }, denied.ctx)).content).toBe('The command could not be run: not approved');
  });
});
