/** The live preview and its console. The page runs in a sandboxed frame; this file only builds it and reads its messages. */
import type { RuntimeLog, WsPath } from '../contracts';
import { findPreviewEntry } from '../runtime';
import { app, attempt, toast } from './app';
import * as s from './store';

const MAX_LOGS = 500;
let building = 0;

export async function runPreview(entry?: WsPath): Promise<void> {
  const ws = app.ws;
  const runtime = app.runtime;
  if (!ws || !runtime) return;
  const mine = ++building;
  await attempt('The preview could not be built.', async () => {
    const page = entry ?? s.preview.value?.entry ?? (await findPreviewEntry(ws));
    if (!page) {
      toast('There is no HTML page to preview yet. Ask the agent to make one, or add an index.html.', 'info');
      return;
    }
    const built = await runtime.buildPreview(ws, page);
    // a newer build was asked for while this one ran, or the project was closed
    if (mine !== building || app.ws !== ws) return;
    s.consoleLogs.value = [];
    s.preview.value = { entry: page, html: built.html, warnings: built.warnings, version: (s.preview.value?.version ?? 0) + 1, token: built.token };
    s.ui.previewOpen.value = true;
  });
}

/** Rebuilds the page that is showing, quietly: used when files change. */
export async function refreshPreview(): Promise<void> {
  const ws = app.ws;
  const runtime = app.runtime;
  const shown = s.preview.value;
  if (!ws || !runtime || !shown) return;
  const mine = ++building;
  try {
    const built = await runtime.buildPreview(ws, shown.entry);
    if (mine !== building || app.ws !== ws || !s.preview.value) return;
    s.consoleLogs.value = [];
    s.preview.value = { entry: shown.entry, html: built.html, warnings: built.warnings, version: shown.version + 1, token: built.token };
  } catch {
    // the entry page may be half-written or gone for a moment; the next change builds again
  }
}

export function closePreview(): void {
  building++;
  s.preview.value = null;
  s.consoleLogs.value = [];
  s.ui.previewOpen.value = false;
  if (s.ui.pane.value === 'preview') s.ui.pane.value = 'chat';
}

/** A message from the preview frame. Anything without this build's token is dropped by the runtime. */
export function previewMessage(data: unknown): void {
  const shown = s.preview.value;
  const runtime = app.runtime;
  if (!shown || !runtime) return;
  const message = runtime.readMessage(data, shown.token);
  if (!message) return;
  if (message.kind === 'log') {
    appendLog(message.log);
  } else {
    // the page followed a link to another page of the project
    void runPreview(message.path);
  }
}

function appendLog(log: RuntimeLog): void {
  const logs = s.consoleLogs.value;
  s.consoleLogs.value = logs.length >= MAX_LOGS ? [...logs.slice(logs.length - MAX_LOGS + 1), log] : [...logs, log];
}

export function clearConsole(): void {
  s.consoleLogs.value = [];
}
