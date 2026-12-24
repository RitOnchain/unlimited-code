/**
 * The editor area: the row of tabs and, under it, the open file, the diff tab, or a hint when nothing is open.
 * CodeMirror itself is in CodeEditor.tsx and loads when the first file is shown, so the app starts small.
 */
import { useEffect, useRef } from 'preact/hooks';
import type { WsPath } from '../../contracts';
import { actions, activePath, support, ui, workspace } from '../../state/store';
import { Icon } from '../icons';
import { FileGlyph, Glyph } from '../shell/glyphs';
import { basename, dirname } from '../shell/paths';
import { shellDialog } from '../shell/state';
import { isPhone, shortcutLabel } from '../shell/viewport';
import { DiffTab } from './DiffTab';
import { activeNote, askAbout, closeDiff, diffChange, editorCommand, historyInfo, showDiff, showFile, showingDiff, tabHeads } from './tabs';
import type { TabHead } from './tabs';
import { useChunk } from './useChunk';
import type { Chunk } from './useChunk';
import './editor.css';

const loadCode = () => import('./CodeEditor');
type CodeChunk = Chunk<Awaited<ReturnType<typeof loadCode>>>;
const tabId = (path: WsPath): string => `ed-tab-${path.replace(/[^A-Za-z0-9_-]/g, '_')}`;

function closeTab(head: TabHead): void {
  if (head.dirty) shellDialog.value = { kind: 'close-tab', path: head.path };
  else actions.closeTab(head.path);
}

/** "api.js", or "api.js" with its folder beside it when another open tab has the same name. */
function tabLabel(path: WsPath, all: readonly TabHead[]): { name: string; from: string } {
  const name = basename(path);
  const twin = all.some((other) => other.path !== path && basename(other.path) === name);
  return { name, from: twin ? dirname(path) || 'top' : '' };
}

function TabRow() {
  const heads = tabHeads.value;
  const active = activePath.value;
  const diff = diffChange.value;
  const diffFront = showingDiff.value;
  const row = useRef<HTMLDivElement>(null);
  const selected = diffFront ? 'diff' : active;

  useEffect(() => {
    row.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected, heads.length]);

  const order: (WsPath | 'diff')[] = [...heads.map((head) => head.path), ...(diff ? (['diff'] as const) : [])];
  const go = (target: WsPath | 'diff'): void => {
    if (target === 'diff') showDiff();
    else void showFile(target);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const at = selected === null ? -1 : order.indexOf(selected);
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? order.length - 1 : step ? (at + step + order.length) % order.length : -1;
    if (next >= 0 && order[next] !== undefined) {
      event.preventDefault();
      go(order[next]!);
      requestAnimationFrame(() => row.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && at >= 0) {
      event.preventDefault();
      const target = order[at]!;
      if (target === 'diff') closeDiff();
      else closeTab(heads.find((head) => head.path === target)!);
    }
  };

  return (
    <div
      ref={row}
      class="ed-tabs"
      role="tablist"
      aria-label="Open files"
      onKeyDown={onKeyDown}
      onWheel={(event) => {
        // a mouse wheel moves the row sideways
        if (event.deltaY && !event.deltaX) (event.currentTarget as HTMLElement).scrollLeft += event.deltaY;
      }}
    >
      {heads.map((head) => {
        const on = !diffFront && head.path === active;
        const label = tabLabel(head.path, heads);
        return (
          <div
            key={head.path}
            id={tabId(head.path)}
            role="tab"
            class={`ed-tab${head.dirty ? ' is-dirty' : ''}`}
            aria-selected={on}
            aria-controls="ed-panel"
            aria-label={`${head.path}${head.dirty ? ', not saved' : ''}${head.readOnly ? ', read only' : ''}`}
            aria-keyshortcuts="Delete"
            tabIndex={on || (selected === null && head === heads[0]) ? 0 : -1}
            title={head.path}
            onClick={() => void showFile(head.path)}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                closeTab(head);
              }
            }}
            onMouseDown={(event) => {
              // a middle click would otherwise start the browser's scroll mode
              if (event.button === 1) event.preventDefault();
            }}
          >
            <FileGlyph path={head.path} />
            <span class="ed-tab-name">{label.name}</span>
            {label.from ? <span class="ed-tab-from">{label.from}</span> : null}
            {head.readOnly ? <Icon name="lock" size={12} class="ed-tab-lock" /> : null}
            {head.dirty ? <i class="ed-tab-dot" /> : null}
            <button
              class="ed-tab-x"
              tabIndex={-1}
              aria-label={`Close ${label.name}`}
              onClick={(event) => {
                event.stopPropagation();
                closeTab(head);
              }}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        );
      })}
      {diff ? (
        <div id="ed-tab-diff" role="tab" class="ed-tab is-diff" aria-selected={diffFront} aria-controls="ed-panel" aria-label={`Changes to ${diff.path}`} aria-keyshortcuts="Delete" tabIndex={diffFront ? 0 : -1} title={`Changes to ${diff.path}`} onClick={showDiff}>
          <Icon name="changes" size={15} class="ed-tab-diff-icon" />
          <span class="ed-tab-name">{basename(diff.path)}</span>
          <span class="ed-tab-from">changes</span>
          <button
            class="ed-tab-x"
            tabIndex={-1}
            aria-label="Close the changes"
            onClick={(event) => {
              event.stopPropagation();
              closeDiff();
            }}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      ) : null}
    </div>
  );
}

function NothingOpen() {
  const phone = isPhone.value;
  return (
    <div class="shell-empty ed-none">
      <Icon name="code" size={32} />
      <p>
        <strong>No file open</strong>
      </p>
      {phone ? (
        <>
          <p>Open one from Files, or ask the agent to write something.</p>
          <div class="ed-none-go">
            <button class="btn" onClick={() => (ui.pane.value = 'files')}>
              <Icon name="folder" size={16} />
              Browse files
            </button>
            <button class="btn" onClick={() => (ui.pane.value = 'chat')}>
              <Icon name="chat" size={16} />
              Ask the agent
            </button>
          </div>
        </>
      ) : (
        <>
          <p>Pick a file in the sidebar, or ask the agent to write something.</p>
          <p class="ed-none-keys">
            <kbd class="shell-kbd">{shortcutLabel('p')}</kbd> go to a file
            <kbd class="shell-kbd">{shortcutLabel('b')}</kbd> sidebar
            <kbd class="shell-kbd">{shortcutLabel('f', { shift: true })}</kbd> search
          </p>
        </>
      )}
    </div>
  );
}

/** Keys a phone keyboard does not have, and the way from a file to the chat. Tapping one keeps the keyboard up. */
function KeyBar({ path, dirty, readOnly }: { path: WsPath; dirty: boolean; readOnly: boolean }) {
  const can = historyInfo.value;
  const keep = (event: Event): void => event.preventDefault();
  const press = (name: 'save' | 'undo' | 'redo' | 'tab') => () => editorCommand.run?.(name);
  return (
    <div class="ed-keys" role="toolbar" aria-label="Editing keys">
      <button class="ed-key" disabled={readOnly || !dirty} onPointerDown={keep} onClick={press('save')}>
        Save
      </button>
      <button class="ed-key icon" aria-label="Undo" disabled={readOnly || !can.undo} onPointerDown={keep} onClick={press('undo')}>
        <Icon name="undo" size={18} />
      </button>
      <button class="ed-key icon" aria-label="Redo" disabled={readOnly || !can.redo} onPointerDown={keep} onClick={press('redo')}>
        <Glyph name="redo" size={18} />
      </button>
      <button class="ed-key" aria-label="Tab: indent" disabled={readOnly} onPointerDown={keep} onClick={press('tab')}>
        Tab
      </button>
      <span class="ed-keys-space" />
      <button class="ed-key ask" aria-label="Ask about this file" onClick={() => askAbout(path)}>
        <Icon name="at" size={16} />
        Ask
      </button>
    </div>
  );
}

export function EditorPane() {
  const heads = tabHeads.value;
  const diff = diffChange.value;
  const diffFront = showingDiff.value;
  const path = activePath.value;
  const head = heads.find((item) => item.path === path) ?? null;
  const phone = isPhone.value;
  const onScreen = !phone || ui.pane.value === 'editor';
  const touch = support.value.touch || phone;
  // the editor is fetched once a file is really looked at; on a phone that is when its pane is first shown
  const seen = useRef(false);
  if (onScreen && head) seen.current = true;
  const chunk = useChunk(loadCode, seen.current);
  const hasTabs = heads.length > 0 || diff !== null;

  return (
    <section class="ed-pane" aria-label="Editor">
      {hasTabs ? <TabRow /> : null}
      <div class="ed-body" id="ed-panel" role={hasTabs ? 'tabpanel' : undefined} aria-labelledby={hasTabs ? (diffFront ? 'ed-tab-diff' : path ? tabId(path) : undefined) : undefined}>
        {diffFront && diff ? <DiffTab change={diff} /> : null}
        {head ? <FileBody hidden={diffFront} chunk={chunk} /> : !diffFront ? <NothingOpen /> : null}
      </div>
      {touch && head && !diffFront ? <KeyBar path={head.path} dirty={head.dirty} readOnly={head.readOnly || workspace.value?.caps.write === false} /> : null}
    </section>
  );
}

/** The open file: the editor, or a note in its place for a file that cannot be edited as text. */
function FileBody({ hidden, chunk }: { hidden: boolean; chunk: CodeChunk }) {
  const note = activeNote.value;
  const path = activePath.value;
  return (
    <>
      {note !== undefined && !hidden ? (
        <div class="shell-empty">
          <Icon name="file" size={28} />
          <p>
            <strong>{path ? basename(path) : ''}</strong>
          </p>
          <p>{note}</p>
        </div>
      ) : null}
      {chunk.mod ? (
        <div class="ed-code-wrap" hidden={hidden || note !== undefined}>
          <chunk.mod.CodeEditor />
        </div>
      ) : note === undefined && !hidden ? (
        <div class="shell-empty">
          {chunk.failed ? (
            <>
              <p>The editor could not be loaded. Check your connection.</p>
              <button class="btn" onClick={chunk.retry}>
                Try again
              </button>
            </>
          ) : (
            <i class="shell-spin" />
          )}
        </div>
      ) : null}
    </>
  );
}
