/**
 * Helpers for the frames that run project code. Every frame is set up by mountSandbox (sandbox-frame.ts), which
 * gives it the sandbox attribute from contracts.ts. That attribute never holds allow-same-origin, so the code in
 * the frame has an origin of its own and cannot read this site's storage, keys or files.
 */
import { SANDBOX, type RuntimeLog, type WsPath } from '../contracts';
import { mountSandbox } from '../sandbox-frame';
import { readMessage } from './messages';

/** The attributes of a preview frame, for showing or checking them. mountSandbox is what sets them. */
export const SANDBOX_ATTRS = { sandbox: SANDBOX, referrerpolicy: 'no-referrer' } as const;

/**
 * Passes on what one frame's document reports: console lines, and requests to open another page of the project.
 * A message counts only when it comes from that frame's own window and carries the document's token.
 * Returns a function that stops listening.
 */
export function listenToFrame(
  frame: HTMLIFrameElement,
  token: string,
  onLog: (log: RuntimeLog) => void,
  onOpen?: (path: WsPath) => void,
): () => void {
  const listener = (event: MessageEvent): void => {
    if (event.source !== frame.contentWindow) return;
    const message = readMessage(event.data, token);
    if (message === null) return;
    if (message.kind === 'log') onLog(message.log);
    else onOpen?.(message.path);
  };
  addEventListener('message', listener);
  return () => removeEventListener('message', listener);
}

/** Shows a built preview in a frame and listens to it. Returns a function that stops both. */
export function showPreview(
  frame: HTMLIFrameElement,
  preview: { html: string; token: string },
  onLog: (log: RuntimeLog) => void,
  onOpen?: (path: WsPath) => void,
): () => void {
  const stopListening = listenToFrame(frame, preview.token, onLog, onOpen);
  const cancel = mountSandbox(frame, preview.html);
  return () => {
    cancel();
    stopListening();
  };
}
