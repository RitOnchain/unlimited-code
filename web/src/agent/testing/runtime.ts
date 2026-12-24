/** A stand-in for the sandboxed runtime: it returns the results a test gives it and records what was asked. */
import type { RunResult, Runtime, RuntimeLog, Workspace, WsPath } from '../../contracts';

type Answer = RunResult | ((ws: Workspace) => RunResult | Promise<RunResult>);

export const ran = (logs: [RuntimeLog['level'], string][] = [], extra: Partial<RunResult> = {}): RunResult => ({
  ok: true,
  logs: logs.map(([level, text]) => ({ level, text, time: 0 })),
  ms: 5,
  ...extra,
});

export class FakeRuntime implements Runtime {
  readonly checked: WsPath[] = [];
  readonly scripts: WsPath[] = [];
  /** what each page or script answers; anything else loads cleanly and prints nothing */
  readonly answers = new Map<WsPath, Answer>();
  /** when true a run never finishes by itself: it ends only when it is stopped */
  hang = false;

  private async answer(ws: Workspace, path: WsPath, signal?: AbortSignal): Promise<RunResult> {
    if (this.hang) {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new Error('stopped');
    }
    const a = this.answers.get(path);
    if (a === undefined) return ran();
    return typeof a === 'function' ? a(ws) : a;
  }

  async buildPreview(): Promise<{ html: string; warnings: string[]; token: string }> {
    return { html: '', warnings: [], token: 'test' };
  }

  readMessage(): null {
    return null;
  }

  async runScript(ws: Workspace, path: WsPath, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RunResult> {
    this.scripts.push(path);
    return this.answer(ws, path, opts?.signal);
  }

  async checkPage(ws: Workspace, entry: WsPath, opts?: { settleMs?: number; signal?: AbortSignal }): Promise<RunResult> {
    this.checked.push(entry);
    return this.answer(ws, entry, opts?.signal);
  }
}
