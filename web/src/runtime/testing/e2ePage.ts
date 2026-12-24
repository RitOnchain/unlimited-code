/**
 * The page side of runtime.e2e.mjs. It is loaded in a real browser (through the Vite dev server) and puts a few
 * helpers on window, so the test script can drive the runtime the way the app does. Not part of the app.
 */
import { SANDBOX, type RunResult, type RuntimeLog } from '../../contracts';
import { mountSandbox } from '../../sandbox-frame';
import { createBrowserWorkspace } from '../../workspace/browser';
import { createRuntime } from '../index';

const runtime = createRuntime();

type Files = Record<string, string>;

interface PreviewRun {
  /** what readMessage made of the frame's messages, with the right token */
  logs: RuntimeLog[];
  opened: string[];
  /** how many of the same messages readMessage accepted with a wrong token: must be 0 */
  acceptedWithWrongToken: number;
  /** messages that reached the page from the frame's window at all */
  received: number;
  warnings: string[];
  sandbox: string | null;
  src: string | null;
  hasSrcdoc: boolean;
}

/** Errors of this page itself. Errors inside a sandboxed frame never show up here: they come back as messages. */
const ownErrors: string[] = [];
addEventListener('error', (event) => ownErrors.push(String(event.message)));
addEventListener('unhandledrejection', (event) => ownErrors.push(String(event.reason)));

const harness = {
  sandboxAttribute: SANDBOX,
  ownErrors,

  async runScript(files: Files, path: string, timeoutMs?: number): Promise<RunResult & { ticks: number; framesLeft: number }> {
    const ws = await createBrowserWorkspace('e2e script', files);
    // The app must stay alive while the script runs: this timer would stop ticking if the page froze.
    let ticks = 0;
    const timer = setInterval(() => ticks++, 50);
    try {
      const result = await runtime.runScript(ws, path, timeoutMs === undefined ? {} : { timeoutMs });
      return { ...result, ticks, framesLeft: document.querySelectorAll('iframe').length };
    } finally {
      clearInterval(timer);
      await ws.close();
    }
  },

  async checkPage(files: Files, entry: string, settleMs?: number): Promise<RunResult & { framesLeft: number }> {
    const ws = await createBrowserWorkspace('e2e page', files);
    try {
      const result = await runtime.checkPage(ws, entry, settleMs === undefined ? {} : { settleMs });
      return { ...result, framesLeft: document.querySelectorAll('iframe').length };
    } finally {
      await ws.close();
    }
  },

  /** Shows a page the way the app's preview pane does, and keeps the frame on the page under the id "preview". */
  async showPreview(files: Files, entry: string, waitMs = 1200): Promise<PreviewRun> {
    document.getElementById('preview')?.remove();
    const ws = await createBrowserWorkspace('e2e preview', files);
    const built = await runtime.buildPreview(ws, entry);
    await ws.close();
    const frame = document.createElement('iframe');
    frame.id = 'preview';
    frame.style.cssText = 'width:600px;height:400px;border:0';
    const run: PreviewRun = { logs: [], opened: [], acceptedWithWrongToken: 0, received: 0, warnings: built.warnings, sandbox: null, src: null, hasSrcdoc: false };
    addEventListener('message', (event) => {
      if (event.source !== frame.contentWindow) return;
      run.received++;
      if (runtime.readMessage(event.data, 'f'.repeat(32)) !== null) run.acceptedWithWrongToken++;
      if (runtime.readMessage(event.data, `${built.token}0`) !== null) run.acceptedWithWrongToken++;
      const message = runtime.readMessage(event.data, built.token);
      if (message?.kind === 'log') run.logs.push(message.log);
      else if (message?.kind === 'open') run.opened.push(message.path);
    });
    document.body.appendChild(frame);
    mountSandbox(frame, built.html);
    (window as unknown as { __preview: PreviewRun }).__preview = run;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    run.sandbox = frame.getAttribute('sandbox');
    run.src = frame.getAttribute('src');
    run.hasSrcdoc = frame.hasAttribute('srcdoc');
    return run;
  },

  /** What the preview has reported so far, including after clicks made by the test. */
  preview(): PreviewRun {
    return (window as unknown as { __preview: PreviewRun }).__preview;
  },

  /** Something only this site may read. The sandbox must never see it. */
  async plantSecret(secret: string): Promise<void> {
    localStorage.setItem('uc-secret', secret);
    sessionStorage.setItem('uc-secret', secret);
    document.cookie = `uc-secret=${secret}; path=/`;
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('uc-secret-db', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('s');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction('s', 'readwrite');
        tx.objectStore('s').put(secret, 'k');
        tx.oncomplete = () => {
          open.result.close();
          resolve();
        };
      };
    });
  },
};

export type E2eHarness = typeof harness;
(window as unknown as { __uc: E2eHarness }).__uc = harness;
