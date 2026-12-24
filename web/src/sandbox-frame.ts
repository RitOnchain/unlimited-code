/**
 * The one way project code gets onto the screen: a sandboxed frame.
 *
 * Used by the visible preview (ui/editor) and by the hidden runners (runtime/). The frame loads the static page
 * public/sandbox.html and is then sent the document to show. It never gets allow-same-origin, so whatever runs in it
 * has its own empty origin and cannot reach this site's storage, keys or files.
 *
 * Why not srcdoc: a srcdoc frame inherits the app's content security policy (script-src 'self'), which would block
 * every script of the project being previewed. A page of its own does not inherit it.
 */
import { SANDBOX } from './contracts';

/** true in the single-file build, which has no sandbox.html beside it and no page policy to escape */
const SINGLE_FILE = import.meta.env.MODE === 'single';

/**
 * Shows `html` in `frame`. Call again with new html to replace it. Returns a function that stops the hand-over
 * if it has not happened yet (call it when the frame is removed).
 */
export function mountSandbox(frame: HTMLIFrameElement, html: string): () => void {
  frame.setAttribute('sandbox', SANDBOX);
  frame.setAttribute('referrerpolicy', 'no-referrer');
  if (SINGLE_FILE) {
    frame.srcdoc = html;
    return () => {};
  }
  let done = false;
  const onMessage = (event: MessageEvent): void => {
    if (done || event.source !== frame.contentWindow) return;
    const d: unknown = event.data;
    if (typeof d !== 'object' || d === null || (d as { source?: unknown }).source !== 'uc-sandbox') return;
    done = true;
    removeEventListener('message', onMessage);
    // The frame's origin is opaque, so there is no origin to name. The message can only reach that one window.
    frame.contentWindow?.postMessage({ source: 'uc-host', html }, '*');
  };
  addEventListener('message', onMessage);
  // A fresh URL each time, so the frame really reloads and announces itself again.
  frame.src = `${import.meta.env.BASE_URL}sandbox.html?v=${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return () => {
    done = true;
    removeEventListener('message', onMessage);
  };
}
