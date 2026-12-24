// @vitest-environment happy-dom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX } from '../../contracts';
import { consoleLogs, draft, preview, ui, wireActions } from '../../state/store';
import { PreviewPane } from './PreviewPane';

const previewMessage = vi.fn();
const runPreview = vi.fn(async () => {});
let host: HTMLDivElement;

const show = (version: number, html = '<p>hello</p>'): void => {
  preview.value = { entry: 'index.html', html, warnings: [], version, token: 'secret' };
};
const frameOf = (): HTMLIFrameElement => host.querySelector('iframe')!;
/** Gives the frame a window of its own to compare against, as a real browser does. */
const giveWindow = (frame: HTMLIFrameElement): { postMessage: ReturnType<typeof vi.fn> } => {
  const own = { postMessage: vi.fn() };
  Object.defineProperty(frame, 'contentWindow', { value: own, configurable: true });
  return own;
};
const post = (data: unknown, source: unknown): void => {
  const event = new MessageEvent('message', { data });
  Object.defineProperty(event, 'source', { value: source });
  window.dispatchEvent(event);
};

const realError = console.error;

beforeEach(async () => {
  // the test has no server behind it: the frame's page is never fetched, and happy-dom says so on every frame
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    if (!String(args[0]).includes('Iframe page loading is disabled')) realError(...args);
  });
  const settings = (window as unknown as { happyDOM: { settings: { disableIframePageLoading: boolean; handleDisabledFileLoadingAsSuccess: boolean } } }).happyDOM.settings;
  settings.disableIframePageLoading = true;
  settings.handleDisabledFileLoadingAsSuccess = true;
  wireActions({ previewMessage, runPreview, closePreview: () => (preview.value = null), clearConsole: () => (consoleLogs.value = []) });
  previewMessage.mockClear();
  runPreview.mockClear();
  consoleLogs.value = [];
  draft.value = '';
  host = document.createElement('div');
  document.body.appendChild(host);
  show(1);
  await act(() => render(<PreviewPane />, host));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await act(() => render(null, host));
  host.remove();
  preview.value = null;
});

describe('the preview frame', () => {
  it('is sandboxed with exactly the SANDBOX attribute', () => {
    const frame = frameOf();
    expect(frame.getAttribute('sandbox')).toBe(SANDBOX);
    expect(frame.getAttribute('sandbox')!.split(/\s+/)).not.toContain('allow-same-origin');
    expect(SANDBOX).not.toMatch(/allow-same-origin/);
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it('is never given the document as srcdoc, only the static sandbox page', () => {
    const frame = frameOf();
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(frame.getAttribute('src')).toMatch(/sandbox\.html\?v=/);
    expect(host.innerHTML).not.toContain('hello');
  });

  it('gets a fresh, sandboxed frame for every new build', async () => {
    const first = frameOf();
    await act(() => show(2, '<p>second</p>'));
    const second = frameOf();
    expect(second).not.toBe(first);
    expect(first.isConnected).toBe(false);
    expect(second.getAttribute('sandbox')).toBe(SANDBOX);
    expect(second.hasAttribute('srcdoc')).toBe(false);
    expect(host.querySelectorAll('iframe')).toHaveLength(1);
  });
});

describe('messages', () => {
  it('forwards what its own frame posts', () => {
    const own = giveWindow(frameOf());
    post({ token: 'secret', kind: 'log', text: 'hi' }, own);
    expect(previewMessage).toHaveBeenCalledTimes(1);
    expect(previewMessage).toHaveBeenCalledWith({ token: 'secret', kind: 'log', text: 'hi' });
  });

  it('ignores every other window', () => {
    giveWindow(frameOf());
    post({ token: 'secret', kind: 'log', text: 'from the app itself' }, window);
    post({ token: 'secret', kind: 'log', text: 'from another frame' }, {});
    post({ token: 'secret', kind: 'log', text: 'from nowhere' }, null);
    expect(previewMessage).not.toHaveBeenCalled();
  });

  it('ignores a frame that has no window yet', () => {
    Object.defineProperty(frameOf(), 'contentWindow', { value: null, configurable: true });
    post({ kind: 'log' }, null);
    expect(previewMessage).not.toHaveBeenCalled();
  });

  it('does not pass on the hand-shake of the sandbox page, and answers it with the document', () => {
    const own = giveWindow(frameOf());
    post({ source: 'uc-sandbox', ready: true }, own);
    expect(previewMessage).not.toHaveBeenCalled();
    expect(own.postMessage).toHaveBeenCalledWith({ source: 'uc-host', html: '<p>hello</p>' }, '*');
  });

  it('listens to the new frame after a rebuild, and no longer to the old one', async () => {
    const oldWindow = giveWindow(frameOf());
    await act(() => show(2));
    const newWindow = giveWindow(frameOf());
    post({ n: 1 }, oldWindow);
    expect(previewMessage).not.toHaveBeenCalled();
    post({ n: 2 }, newWindow);
    expect(previewMessage).toHaveBeenCalledWith({ n: 2 });
  });

  it('stops listening when the preview is closed', async () => {
    const own = giveWindow(frameOf());
    await act(() => {
      preview.value = null;
    });
    expect(host.querySelector('iframe')).toBeNull();
    post({ n: 1 }, own);
    expect(previewMessage).not.toHaveBeenCalled();
  });
});

describe('the pane', () => {
  it('offers to run the preview when there is none', async () => {
    await act(() => {
      preview.value = null;
    });
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.includes('Run preview'))!;
    await act(() => button.click());
    expect(runPreview).toHaveBeenCalledTimes(1);
  });

  it('puts the console errors in the chat box', async () => {
    consoleLogs.value = [
      { level: 'log', text: 'all good here', time: 1 },
      { level: 'error', text: 'Uncaught TypeError: x is undefined', time: 2 },
    ];
    await act(() => host.querySelector<HTMLButtonElement>('.pv-console-toggle')!.click());
    const send = [...host.querySelectorAll('button')].find((item) => item.textContent?.includes('Send errors'))!;
    await act(() => send.click());
    expect(draft.value).toContain('Uncaught TypeError: x is undefined');
    expect(draft.value).not.toContain('all good here');
    expect(ui.pane.value).toBe('chat');
  });
});
