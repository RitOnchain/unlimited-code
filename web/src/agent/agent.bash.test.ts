import { afterEach, describe, expect, test } from 'vitest';
import type { ExecChunk } from '../contracts';
import { tracking } from './testing/harness';

const { make, problems } = tracking();
afterEach(() => expect(problems()).toEqual([]));

describe('bash through the agent', () => {
  test('is offered when the project has a shell, and its output streams into the tool row', async () => {
    const r = make({
      shell: async function* (): AsyncGenerator<ExecChunk> {
        yield { kind: 'out', data: 'collecting tests\n' };
        await new Promise((resolve) => setTimeout(resolve, 80));
        yield { kind: 'out', data: '3 passed\n' };
        yield { kind: 'exit', code: 0 };
      },
      steps: [{ calls: [{ name: 'bash', args: { command: 'npm test' } }] }, { text: 'The tests pass.' }],
    });
    r.answer('allow');
    const partial: string[] = [];
    r.agent.on((e) => {
      if (e.type !== 'transcript') return;
      const row = e.items.find((t) => t.kind === 'tool');
      if (row && row.kind === 'tool' && row.status === 'running' && row.result?.display?.kind === 'output') partial.push(row.result.display.output);
    });
    await r.agent.send('run the tests');

    expect(r.hub.requests[0]!.tools.map((t) => t.name)).toContain('bash');
    expect(r.hub.requests[0]!.messages[0]!.content).toContain('A shell is available through the bash tool.');
    expect(partial).toContain('collecting tests\n');
    const row = r.tool('bash')[0]!;
    expect(row).toMatchObject({ status: 'done', title: 'Run npm test', toolKind: 'exec' });
    expect(row.result?.display).toEqual({ kind: 'output', command: 'npm test', output: 'collecting tests\n3 passed\n', exitCode: 0 });
    expect(r.results()[0]!.content).toBe('collecting tests\n3 passed\n[exit code 0]');
  });

  test('stop ends a command that is still running', async () => {
    let killed = false;
    const r = make({
      mode: 'auto',
      shell: async function* (_command, opts): AsyncGenerator<ExecChunk> {
        yield { kind: 'out', data: 'server listening\n' };
        await new Promise<void>((resolve) => opts.signal?.addEventListener('abort', () => resolve(), { once: true }));
        killed = true;
      },
      steps: [{ calls: [{ name: 'bash', args: { command: 'npm start' } }] }],
    });
    r.answer('allow');
    const running = r.until((e) => e.type === 'transcript' && e.items.some((t) => t.kind === 'tool' && t.status === 'running' && t.result?.display?.kind === 'output'));
    const done = r.agent.send('start it');
    await running;
    r.agent.stop();
    await done;
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(killed).toBe(true);
    expect(r.tool('bash')[0]!.status).toBe('denied');
    expect(r.results()[0]!.content).toBe('Stopped by the user.');
    expect(r.of('turn_end')[0]!.reason).toBe('stopped');
  });

  test('a failing command is an error row, and the model reads its output', async () => {
    const r = make({
      shell: () => [{ kind: 'err', data: 'FAIL a.test.js\n  expected 1 to be 2\n' }, { kind: 'exit', code: 1 }],
      steps: [{ calls: [{ name: 'run_terminal_cmd', args: { cmd: 'npm test' } }] }, { text: 'One test fails.' }],
    });
    r.answer('allow');
    await r.agent.send('run the tests');
    expect(r.tool('bash')[0]!.status).toBe('error');
    expect(r.results()[0]).toMatchObject({ name: 'bash', isError: true, content: 'FAIL a.test.js\n  expected 1 to be 2\n[exit code 1]' });
  });
});
