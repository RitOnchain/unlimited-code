/**
 * The live preview: the project's page in a sandboxed frame, with its console underneath.
 *
 * The frame is never given a document or an address here. mountSandbox (sandbox-frame.ts) sets the sandbox
 * attribute, loads the static sandbox page and hands it the document, so project code always runs with an
 * origin of its own and cannot reach this app's storage, keys or files.
 */
import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { mountSandbox } from '../../sandbox-frame';
import { actions, consoleLogs, draft, files, preview, ui } from '../../state/store';
import type { PreviewState } from '../../state/store';
import { Icon } from '../icons';
import { Menu } from '../kit';
import { menuKeys } from '../shell/menuKeys';
import { Splitter } from '../shell/Splitter';
import { focusChat } from './tabs';
import './preview.css';

/** kept outside the component so the console stays open across pane switches */
const consoleOpen = signal(false);

/** The message the sandbox page sends to say it is ready for its document. It is not from the project. */
function isHandshake(data: unknown): boolean {
  return typeof data === 'object' && data !== null && (data as { source?: unknown }).source === 'uc-sandbox';
}

function PreviewFrame({ state }: { state: PreviewState }) {
  const frame = useRef<HTMLIFrameElement>(null);

  useLayoutEffect(() => {
    const el = frame.current;
    if (!el) return;
    return mountSandbox(el, state.html);
  }, [state.version]);

  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const el = frame.current;
      // only what this frame itself posted; any other window is ignored
      if (!el || !el.contentWindow || event.source !== el.contentWindow) return;
      if (isHandshake(event.data)) return;
      actions.previewMessage(event.data);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  return <iframe key={state.version} ref={frame} class="pv-frame" title={`Preview of ${state.entry}`} />;
}

function sendErrors(entry: string): void {
  const errors = consoleLogs.peek().filter((log) => log.level === 'error');
  if (!errors.length) return;
  const lines = errors.slice(-20).map((log) => `- ${log.text.length > 400 ? `${log.text.slice(0, 400)}…` : log.text}`);
  const typed = draft.peek().replace(/\s+$/, '');
  draft.value = `${typed ? `${typed}\n\n` : ''}The preview of ${entry} shows ${errors.length === 1 ? 'this error' : 'these errors'}. Please fix ${errors.length === 1 ? 'it' : 'them'}:\n${lines.join('\n')}\n`;
  ui.pane.value = 'chat';
  focusChat();
}

function Console({ entry }: { entry: string }) {
  const logs = consoleLogs.value;
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const errors = logs.reduce((count, log) => count + (log.level === 'error' ? 1 : 0), 0);

  // new lines keep the newest in view, unless the reader has scrolled up to look at older ones
  useLayoutEffect(() => {
    const el = list.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [logs]);

  return (
    <div class="pv-console">
      <Splitter part="console" edge="top" label="Resize the console" measure={() => ({ total: list.current?.closest('.pv-pane')?.clientHeight ?? 1, other: 0 })} />
      <div class="pv-console-bar">
        <span class="pv-console-title">Console</span>
        <span class="pv-console-space" />
        <button class="btn ghost pv-small" disabled={!errors} onClick={() => sendErrors(entry)}>
          <Icon name="chat" size={15} />
          <span>Send errors to the agent</span>
        </button>
        <button class="icon-btn" aria-label="Clear the console" title="Clear" disabled={!logs.length} onClick={() => actions.clearConsole()}>
          <Icon name="trash" size={16} />
        </button>
        <button class="icon-btn" aria-label="Hide the console" title="Hide" onClick={() => (consoleOpen.value = false)}>
          <Icon name="chevron-down" size={16} />
        </button>
      </div>
      <div
        ref={list}
        class="pv-logs scroll"
        role="log"
        aria-label="Console output"
        tabIndex={0}
        onScroll={(event) => {
          const el = event.currentTarget as HTMLElement;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {logs.length ? (
          logs.map((log, index) => (
            <div key={`${log.time}:${index}`} class={`pv-log ${log.level}`}>
              <span class="pv-log-level">{log.level}</span>
              <span class="pv-log-text">{log.text}</span>
            </div>
          ))
        ) : (
          <p class="pv-logs-none">Nothing logged yet. What the page prints with console.log shows up here.</p>
        )}
      </div>
    </div>
  );
}

export function PreviewPane() {
  const state = preview.value;
  const logs = consoleLogs.value;
  const showConsole = consoleOpen.value;
  const [running, setRunning] = useState(false);
  const [hiddenFor, setHiddenFor] = useState(-1);
  const errors = logs.reduce((count, log) => count + (log.level === 'error' ? 1 : 0), 0);
  const all = files.value;
  const pages = useMemo(() => all.filter((file) => /\.html?$/i.test(file.path)).map((file) => file.path), [all]);
  const entry = state?.entry ?? '';

  const run = async (page?: string): Promise<void> => {
    if (running) return;
    setRunning(true);
    await actions.runPreview(page);
    setRunning(false);
  };

  return (
    <section class="pv-pane" aria-label="Preview">
      <header class="pv-bar">
        {state && pages.length > 1 ? (
          <span class="pv-entry" onKeyDown={menuKeys}>
            <Menu label={`Page shown: ${entry}. Choose another page`} items={pages.slice(0, 40).map((page) => ({ id: page, label: page, checked: page === entry }))} onSelect={(page) => void run(page)}>
              <Icon name="globe" size={15} />
              <span class="pv-entry-name">{entry}</span>
              <Icon name="chevron-down" size={14} />
            </Menu>
          </span>
        ) : (
          <span class="pv-entry plain">
            <Icon name="globe" size={15} />
            <span class="pv-entry-name">{state ? entry : 'Preview'}</span>
          </span>
        )}
        <span class="pv-bar-space" />
        {state ? (
          <button class="icon-btn" aria-label="Reload the preview" title="Reload" disabled={running} onClick={() => void run(entry)}>
            {running ? <i class="shell-spin" /> : <Icon name="refresh" size={17} />}
          </button>
        ) : null}
        <button class={`icon-btn pv-console-toggle${showConsole ? ' on' : ''}`} aria-label={`${showConsole ? 'Hide' : 'Show'} the console${errors ? `, ${errors} ${errors === 1 ? 'error' : 'errors'}` : ''}`} aria-pressed={showConsole} title="Console" onClick={() => (consoleOpen.value = !showConsole)}>
          <Icon name="terminal" size={17} />
          {errors ? <span class="pv-errors">{errors > 99 ? '99+' : errors}</span> : null}
        </button>
        <button class="icon-btn" aria-label="Close the preview" title="Close" onClick={() => actions.closePreview()}>
          <Icon name="close" size={17} />
        </button>
      </header>

      {state && state.warnings.length && hiddenFor !== state.version ? (
        <div class="pv-warnings" role="status">
          <Icon name="warn" size={16} />
          <ul>
            {state.warnings.slice(0, 5).map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
            {state.warnings.length > 5 ? <li>And {state.warnings.length - 5} more.</li> : null}
          </ul>
          <button class="icon-btn" aria-label="Hide these notes" onClick={() => setHiddenFor(state.version)}>
            <Icon name="close" size={15} />
          </button>
        </div>
      ) : null}

      <div class="pv-stage">
        {state ? (
          <PreviewFrame state={state} />
        ) : (
          <div class="shell-empty">
            <Icon name="eye" size={32} />
            <p>
              <strong>See your page run</strong>
            </p>
            <p>The preview builds your web page and shows it here, in a sandbox that cannot reach your keys or files.</p>
            <button class="btn primary" disabled={running} onClick={() => void run()}>
              {running ? <i class="shell-spin" /> : <Icon name="play" size={16} />}
              Run preview
            </button>
          </div>
        )}
      </div>

      {showConsole ? <Console entry={entry || 'the page'} /> : null}
    </section>
  );
}
