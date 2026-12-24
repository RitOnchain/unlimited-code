import { describe, expect, test } from 'vitest';
import type { PermissionMode, PermissionRequest } from '../contracts';
import { Permissions, commandWords } from './permissions';

const request = (kind: 'write' | 'exec', args: Record<string, unknown> = {}): Omit<PermissionRequest, 'id'> => ({
  call: { id: 'c', name: kind === 'write' ? 'edit_file' : 'bash', args },
  kind,
  title: 'x',
});

function setup(initial: PermissionMode = 'ask') {
  const state = { mode: initial };
  const emitted: (PermissionRequest | null)[] = [];
  const p = new Permissions(
    () => state.mode,
    (r) => emitted.push(r),
  );
  return { p, state, emitted };
}

describe('commandWords', () => {
  test('finds the program of each part of a command line', () => {
    expect(commandWords('npm test')).toEqual(['npm']);
    expect(commandWords('  npm run build && node dist/index.js; ls -la | wc -l')).toEqual(['npm', 'node', 'ls', 'wc']);
    expect(commandWords('NODE_ENV=test CI=1 npx vitest run')).toEqual(['npx']);
    expect(commandWords('git status\ngit diff')).toEqual(['git', 'git']);
  });

  test('gives no name to a line that could run or write something else', () => {
    expect(commandWords('echo $(rm -rf x)')).toBeNull();
    expect(commandWords('echo `whoami`')).toBeNull();
    expect(commandWords('npm test > out.txt')).toBeNull();
    expect(commandWords('cat < /etc/passwd')).toBeNull();
    expect(commandWords('$CMD --flag')).toBeNull();
    expect(commandWords('echo ${HOME}')).toBeNull();
    expect(commandWords('FOO=bar')).toBeNull();
    expect(commandWords('')).toBeNull();
    expect(commandWords('  ;  ')).toBeNull();
  });
});

describe('Permissions', () => {
  test('reading and bookkeeping never need a yes', () => {
    for (const mode of ['ask', 'auto', 'plan'] as const) {
      const { p } = setup(mode);
      expect(p.check('read')).toBe('run');
      expect(p.check('meta')).toBe('run');
    }
  });

  test('ask mode asks for changes and commands; auto mode only for commands; plan mode runs neither', () => {
    expect(setup('ask').p.check('write')).toBe('ask');
    expect(setup('ask').p.check('exec', 'npm test')).toBe('ask');
    expect(setup('auto').p.check('write')).toBe('run');
    expect(setup('auto').p.check('exec', 'npm test')).toBe('ask');
    expect(setup('plan').p.check('write')).toBe('plan');
    expect(setup('plan').p.check('exec', 'npm test')).toBe('plan');
  });

  test('a question waits for its answer, and only one answer counts', async () => {
    const { p, emitted } = setup();
    const answer = p.ask(request('write'));
    expect(p.open?.id).toBe('p1');
    expect(emitted).toHaveLength(1);
    p.resolve('p9', 'allow');
    expect(p.open).not.toBeNull();
    p.resolve('p1', 'deny');
    p.resolve('p1', 'allow');
    expect(await answer).toBe('deny');
    expect(emitted.at(-1)).toBeNull();
    expect(p.open).toBeNull();
    expect(p.check('write')).toBe('ask');
  });

  test('"allow for this session" on a change covers every later change', async () => {
    const { p } = setup();
    const answer = p.ask(request('write'));
    p.resolve('p1', 'allow_session');
    expect(await answer).toBe('allow_session');
    expect(p.check('write')).toBe('run');
    expect(p.check('exec', 'npm test')).toBe('ask');
    expect(p.sessionScope('write')).toBe('all file changes');
  });

  test('"allow for this session" on a command covers that program only', async () => {
    const { p } = setup('auto');
    const answer = p.ask(request('exec', { command: 'npm test && node check.js' }));
    expect(p.sessionScope('exec', 'npm test && node check.js')).toBe('commands starting with npm, node');
    p.resolve('p1', 'allow_session');
    await answer;
    expect(p.check('exec', 'npm run build')).toBe('run');
    expect(p.check('exec', 'node other.js | npm exec x')).toBe('run');
    expect(p.check('exec', 'npm test && rm -rf .')).toBe('ask');
    expect(p.check('exec', 'npm test > log.txt')).toBe('ask');
    expect(p.check('exec', 'npx vitest')).toBe('ask');
    expect(p.check('exec', '')).toBe('ask');
  });

  test('a command that cannot be named is remembered word for word', async () => {
    const { p } = setup('auto');
    const command = 'echo $(date) > stamp.txt';
    expect(p.sessionScope('exec', command)).toBe('this exact command');
    const answer = p.ask(request('exec', { command }));
    p.resolve('p1', 'allow_session');
    await answer;
    expect(p.check('exec', command)).toBe('run');
    expect(p.check('exec', `  ${command}  `)).toBe('run');
    expect(p.check('exec', 'echo $(date) > other.txt')).toBe('ask');
    expect(p.check('exec', 'echo hi')).toBe('ask');
  });

  test('"allow" once is not remembered', async () => {
    const { p } = setup();
    const answer = p.ask(request('write'));
    p.resolve('p1', 'allow');
    await answer;
    expect(p.check('write')).toBe('ask');
  });

  test('cancel closes an open question as stopped', async () => {
    const { p, emitted } = setup();
    const answer = p.ask(request('write'));
    p.cancel();
    expect(await answer).toBe('stopped');
    expect(emitted.at(-1)).toBeNull();
    p.cancel();
    expect(emitted).toHaveLength(2);
  });

  test('a new question closes the one before it', async () => {
    const { p } = setup();
    const first = p.ask(request('write'));
    const second = p.ask(request('write'));
    expect(await first).toBe('stopped');
    expect(p.open?.id).toBe('p2');
    p.resolve('p2', 'allow');
    expect(await second).toBe('allow');
  });
});
