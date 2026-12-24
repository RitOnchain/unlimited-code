/** Live preview and the script runner. Project code runs only inside a sandboxed frame with an origin of its own. */
import type { Runtime } from '../contracts';
import { readMessage } from './messages';
import { buildPreview } from './preview';
import { checkPage, runScript } from './runner';

export function createRuntime(): Runtime {
  return {
    buildPreview: (ws, entry) => buildPreview(ws, entry),
    readMessage,
    runScript,
    checkPage,
  };
}

export { readMessage } from './messages';
export { buildPreview, findPreviewEntry, type PreviewOptions, type PreviewResult } from './preview';
export { checkPage, runScript } from './runner';
export { listenToFrame, SANDBOX_ATTRS, showPreview } from './sandbox';
