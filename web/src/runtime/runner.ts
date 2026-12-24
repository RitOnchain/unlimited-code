/**
 * Runs project code where nobody sees it: a script in a worker, or a whole page, each inside a hidden sandboxed
 * frame. The frame is set up by mountSandbox, so it has the sandbox attribute from contracts.ts (never
 * allow-same-origin) and an origin of its own. All that comes back is text, read by readFrameMessage.
 *
 * Every path out of these functions removes the frame and the listeners: done, timed out, stopped, or failed.
 */
import type { RunResult, RuntimeLog, Workspace, WsPath } from '../contracts';
import { extname, normalizePath } from '../engine';
import { mountSandbox } from '../sandbox-frame';
import { runnerDocument } from './bridgeScript';
import { newToken, readFrameMessage, type FrameMessage } from './messages';
import { isScriptPath, ModuleBundler, readDependencies } from './modules';
import { buildPreview } from './preview';

const DEFAULT_SCRIPT_TIMEOUT = 10_000;
const DEFAULT_SETTLE = 1500;
/** A page check never watches longer than this. */
const MAX_PAGE_CHECK = 8000;
/** How long the frame's own script may take to say it is there. After that the sandbox is taken to be broken. */
const START_TIMEOUT = 8000;
/** Enough output for any honest run; a script that prints for ever is cut off here. */
const MAX_LOGS = 2000;

export interface FrameSession {
  frame: HTMLIFrameElement;
  /** Removes the frame and stops listening. Safe to call more than once. */
  dispose(): void;
}

/**
 * Puts a hidden sandboxed frame on the page, shows `html` in it and passes on what it reports.
 * Only messages from that frame's own window that carry `token` are passed on.
 */
export function openHiddenFrame(html: string, token: string, onMessage: (message: FrameMessage) => void): FrameSession {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('tabindex', '-1');
  frame.setAttribute('title', 'Sandbox');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden';
  const listener = (event: MessageEvent): void => {
    if (event.source !== frame.contentWindow) return;
    const message = readFrameMessage(event.data, token);
    if (message !== null) onMessage(message);
  };
  addEventListener('message', listener);
  document.body.appendChild(frame);
  const cancel = mountSandbox(frame, html);
  let disposed = false;
  return {
    frame,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      cancel();
      removeEventListener('message', listener);
      frame.remove();
    },
  };
}

interface Watch {
  logs: RuntimeLog[];
  error: string | undefined;
  /** call when the run is over */
  finish(timedOut: boolean): void;
  result: Promise<RunResult>;
}

/** The bookkeeping both runners share: collected output, the first uncaught error, one result, cleaned up once. */
function watch(signal: AbortSignal | undefined, warnings: string[]): Watch & { timers: Set<ReturnType<typeof setTimeout>>; onEnd(fn: () => void): void } {
  const started = performance.now();
  const logs: RuntimeLog[] = warnings.map((text) => ({ level: 'warn', text, time: Date.now() }));
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const endings: (() => void)[] = [];
  let settle: (result: RunResult) => void = () => undefined;
  let over = false;
  const state = {
    logs,
    error: undefined as string | undefined,
    timers,
    onEnd(fn: () => void): void {
      endings.push(fn);
    },
    finish(timedOut: boolean): void {
      if (over) return;
      over = true;
      for (const timer of timers) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      for (const end of endings) end();
      const result: RunResult = { ok: state.error === undefined && !timedOut, logs, ms: Math.round(performance.now() - started) };
      if (state.error !== undefined) result.error = state.error;
      if (timedOut) result.timedOut = true;
      settle(result);
    },
    result: new Promise<RunResult>((resolve) => {
      settle = resolve;
    }),
  };
  const onAbort = (): void => {
    state.error ??= 'Stopped.';
    state.finish(true);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  return state;
}

/** Asked afresh each time: a signal can fire while a build is awaited. */
function isStopped(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function failed(text: string, started: number, logs: RuntimeLog[] = []): RunResult {
  return { ok: false, logs: [...logs, { level: 'error', text, time: Date.now() }], error: text, ms: Math.round(performance.now() - started) };
}

function record(state: Watch, message: FrameMessage): boolean {
  if (message.kind !== 'log') return false;
  if (state.logs.length < MAX_LOGS) state.logs.push(message.log);
  else if (state.logs.length === MAX_LOGS) state.logs.push({ level: 'warn', text: 'More output followed and was not kept.', time: Date.now() });
  if (message.uncaught && state.error === undefined) state.error = message.log.text;
  return true;
}

/**
 * Runs a JavaScript or TypeScript file as an ES module and returns what it printed.
 * The code runs in a Worker inside the sandboxed frame, so a loop that never ends cannot freeze the app:
 * when the time is up the frame is removed, and the worker dies with it.
 */
export async function runScript(ws: Workspace, path: WsPath, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
  const started = performance.now();
  const clean = normalizePath(path);
  if (!clean.ok || clean.path === '') return failed(`That file cannot be run: ${clean.ok ? 'no file was named' : clean.error}.`, started);
  if (!isScriptPath(clean.path)) return failed(`${clean.path} cannot be run here. The runner takes JavaScript and TypeScript files (${extname(clean.path) || 'no extension'} is neither).`, started);
  if (isStopped(opts.signal)) return { ...failed('Stopped.', started), timedOut: true };

  const warnings: string[] = [];
  let moduleUrl: string | null;
  try {
    if ((await ws.stat(clean.path))?.kind !== 'file') return failed(`${clean.path} was not found.`, started);
    const bundler = new ModuleBundler(ws, 'worker', await readDependencies(ws), (text) => warnings.push(text));
    moduleUrl = await bundler.load(clean.path);
  } catch (e) {
    return failed(`${clean.path} could not be prepared: ${e instanceof Error ? e.message : 'unknown error'}`, started);
  }
  if (moduleUrl === null) return failed(warnings.at(-1) ?? `${clean.path} could not be read.`, started);
  if (isStopped(opts.signal)) return { ...failed('Stopped.', started), timedOut: true };

  const timeoutMs = Math.max(100, opts.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT);
  const token = newToken();
  const state = watch(opts.signal, warnings);
  let alive = false;
  const session = openHiddenFrame(runnerDocument(token, moduleUrl, clean.path), token, (message) => {
    if (record(state, message)) return;
    if (message.kind !== 'event') return;
    if (message.event === 'start') alive = true;
    else if (message.event === 'done') state.finish(false);
  });
  state.onEnd(() => session.dispose());
  state.timers.add(
    setTimeout(() => {
      if (!alive) state.error ??= 'The sandbox did not start. Reload the page and try again.';
      else state.error ??= `The script was stopped after ${Math.round(timeoutMs / 100) / 10} seconds. It may be in a loop that never ends, or waiting for something.`;
      state.finish(true);
    }, timeoutMs),
  );
  return state.result;
}

/**
 * Loads a page of the project off screen, collects what it prints and any errors until it has been quiet for
 * `settleMs` (8 seconds at most), then removes it.
 */
export async function checkPage(ws: Workspace, entry: WsPath, opts: { settleMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
  const started = performance.now();
  if (isStopped(opts.signal)) return { ...failed('Stopped.', started), timedOut: true };
  let built: Awaited<ReturnType<typeof buildPreview>>;
  try {
    built = await buildPreview(ws, entry, { headless: true });
  } catch (e) {
    return failed(e instanceof Error ? e.message : 'The page could not be built.', started);
  }
  if (isStopped(opts.signal)) return { ...failed('Stopped.', started), timedOut: true };

  const settleMs = Math.min(Math.max(0, opts.settleMs ?? DEFAULT_SETTLE), MAX_PAGE_CHECK);
  const state = watch(opts.signal, built.warnings);
  let loaded = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const rest = (): void => {
    if (quiet !== undefined) {
      clearTimeout(quiet);
      state.timers.delete(quiet);
    }
    if (!loaded) return;
    quiet = setTimeout(() => state.finish(false), settleMs);
    state.timers.add(quiet);
  };
  let alive = false;
  const session = openHiddenFrame(built.html, built.token, (message) => {
    if (record(state, message)) {
      rest();
      return;
    }
    if (message.kind !== 'event') return;
    if (message.event === 'start') alive = true;
    else if (message.event === 'loaded') {
      loaded = true;
      rest();
    }
  });
  state.onEnd(() => session.dispose());
  state.timers.add(
    setTimeout(() => {
      // A page that keeps printing is not broken; the check just stops listening. One that never loaded is.
      if (!alive) state.error ??= 'The sandbox did not start. Reload the page and try again.';
      else if (!loaded) state.error ??= 'The page did not finish loading in 8 seconds.';
      state.finish(!loaded);
    }, MAX_PAGE_CHECK),
  );
  return state.result;
}
