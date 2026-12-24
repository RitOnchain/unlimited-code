/** One step the agent took: a compact row that opens to show what the tool did. */
import { useState } from 'preact/hooks';
import type { Todo, ToolDisplay, TranscriptItem } from '../../contracts';
import { actions } from '../../state/store';
import { Icon } from '../icons';
import type { IconName } from '../icons';
import { DiffBlock } from './DiffBlock';
import { formatDuration, plural } from './format';
import { memo, useId } from './hooks';
import './base.css';
import './tool.css';

export type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;

/** Past this many characters a text result is cut for the page; the model still saw all of it. */
const MAX_TEXT = 120_000;

export function toolIcon(item: ToolItem): IconName {
  if (item.toolKind === 'write') return 'pencil';
  if (item.toolKind === 'exec') return 'terminal';
  if (item.toolKind === 'meta') return 'list';
  const name = item.call.name.toLowerCase();
  if (/grep|search|find/.test(name)) return 'search';
  if (/list|tree|glob|\bls\b/.test(name)) return 'folder';
  if (/check|preview|page|run/.test(name)) return 'eye';
  return 'file';
}

/** Changes and failures open by themselves; reading stays folded. */
export function startsOpen(item: ToolItem): boolean {
  if (item.status === 'error') return true;
  return item.toolKind === 'write' && item.status === 'done';
}

function clip(text: string): { text: string; cut: boolean } {
  return text.length > MAX_TEXT ? { text: text.slice(0, MAX_TEXT), cut: true } : { text, cut: false };
}

export function TodoRows(props: { todos: Todo[] }) {
  return (
    <ul class="chat-todos">
      {props.todos.map((todo, i) => (
        <li key={i} class={`chat-todo ${todo.status}`}>
          <span class="chat-todo-mark" aria-hidden="true">
            {todo.status === 'done' ? <Icon name="check" size={12} /> : null}
          </span>
          <span class="chat-todo-text">{todo.text}</span>
          <span class="chat-sr">{todo.status === 'done' ? '(done)' : todo.status === 'in_progress' ? '(in progress)' : '(to do)'}</span>
        </li>
      ))}
    </ul>
  );
}

/** What a tool produced, drawn by its kind. Also used for the preview in a permission request. */
export function ToolDisplayView(props: { display: ToolDisplay; failed?: boolean; diffLimit?: number }) {
  const d = props.display;
  switch (d.kind) {
    case 'diff':
      return <DiffBlock display={d} limit={props.diffLimit} />;
    case 'text': {
      const { text, cut } = clip(d.text);
      return (
        <>
          <pre class={`chat-tool-text${props.failed ? ' failed' : ''}`} tabIndex={0}>
            {text}
          </pre>
          {cut ? <p class="chat-tool-note">This is the first part. The rest is too long to show here.</p> : null}
        </>
      );
    }
    case 'matches':
      return (
        <>
          <ul class="chat-tool-list">
            {d.matches.map((m, i) => (
              <li key={i}>
                <button type="button" class="chat-tool-match" onClick={() => void actions.openFile(m.path, m.line)}>
                  <span class="chat-tool-where">
                    {m.path}:{m.line}
                  </span>
                  <span class="chat-tool-line">{m.text}</span>
                </button>
              </li>
            ))}
          </ul>
          {d.matches.length === 0 ? <p class="chat-tool-note">Nothing matched.</p> : null}
          {d.truncated ? <p class="chat-tool-note">There are more matches. A narrower search shows them all.</p> : null}
        </>
      );
    case 'files':
      return (
        <>
          <ul class="chat-tool-list">
            {d.paths.map((path) => (
              <li key={path}>
                <button type="button" class="chat-tool-match" onClick={() => void actions.openFile(path)}>
                  <span class="chat-tool-where">{path}</span>
                </button>
              </li>
            ))}
          </ul>
          {d.paths.length === 0 && !d.note ? <p class="chat-tool-note">No files.</p> : null}
          {d.note ? <p class="chat-tool-note">{d.note}</p> : null}
        </>
      );
    case 'output': {
      const { text, cut } = clip(d.output);
      const ok = d.exitCode === 0;
      return (
        <div class="chat-tool-run">
          <div class="chat-tool-cmd">
            <span aria-hidden="true">$</span>
            <code>{d.command}</code>
          </div>
          {text ? (
            <pre class="chat-tool-text" tabIndex={0}>
              {text}
            </pre>
          ) : null}
          {cut ? <p class="chat-tool-note">This is the first part. The rest is too long to show here.</p> : null}
          <div class={`chat-tool-exit ${ok ? 'ok' : 'bad'}`}>{d.exitCode === null ? 'Stopped before it finished' : `Exit code ${d.exitCode}`}</div>
        </div>
      );
    }
    case 'todos':
      return <TodoRows todos={d.todos} />;
  }
}

const STATUS_WORD = { running: 'Running', done: 'Done', error: 'Failed', denied: 'Denied' } as const;

function ToolCardInner({ item }: { item: ToolItem }) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const bodyId = useId('chat-tool');
  const display = item.result?.display;
  const fallback = !display && item.result?.content ? item.result.content : null;
  const canOpen = Boolean(display ?? fallback);
  const open = canOpen && (chosen ?? startsOpen(item));

  return (
    <div class={`chat-tool ${item.status}${open ? ' open' : ''}`}>
      <button type="button" class="chat-tool-head" aria-expanded={canOpen ? open : undefined} aria-controls={open ? bodyId : undefined} disabled={!canOpen} onClick={() => setChosen(!open)}>
        <Icon name={toolIcon(item)} size={15} class="chat-tool-icon" />
        <span class="chat-tool-title">{item.title}</span>
        {item.ms !== undefined && item.status !== 'running' ? <span class="chat-tool-time">{formatDuration(item.ms)}</span> : null}
        <span class={`chat-tool-status ${item.status}`}>
          {item.status === 'running' ? <span class="chat-spin" /> : item.status === 'done' ? <Icon name="check" size={15} /> : item.status === 'error' ? <Icon name="close" size={15} /> : <span class="chat-tool-denied">Denied</span>}
          {item.status === 'denied' ? null : <span class="chat-sr">{STATUS_WORD[item.status]}</span>}
        </span>
        {canOpen ? <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} class="chat-tool-chev" /> : null}
      </button>
      {open ? (
        <div class="chat-tool-body" id={bodyId}>
          {display ? <ToolDisplayView display={display} failed={item.status === 'error'} /> : <pre class={`chat-tool-text${item.status === 'error' ? ' failed' : ''}`}>{fallback}</pre>}
        </div>
      ) : null}
    </div>
  );
}

export const ToolCard = memo(ToolCardInner, (prev, next) => prev.item === next.item);

/** Words for a run of read steps: "Read 4 files", "Read 2 files, searched 1 time". */
export function groupTitle(items: readonly ToolItem[]): string {
  let reads = 0;
  let searches = 0;
  let lists = 0;
  let other = 0;
  for (const item of items) {
    const icon = toolIcon(item);
    if (icon === 'file') reads++;
    else if (icon === 'search') searches++;
    else if (icon === 'folder') lists++;
    else other++;
  }
  const parts: string[] = [];
  if (reads) parts.push(`read ${plural(reads, 'file')}`);
  if (searches) parts.push(`searched ${plural(searches, 'time')}`);
  if (lists) parts.push(`listed ${plural(lists, 'folder')}`);
  if (other) parts.push(`ran ${plural(other, 'check')}`);
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function ToolGroupInner({ items }: { items: ToolItem[] }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId('chat-group');
  const ms = items.reduce((sum, item) => sum + (item.ms ?? 0), 0);
  return (
    <div class={`chat-tool group${open ? ' open' : ''}`}>
      <button type="button" class="chat-tool-head" aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={() => setOpen(!open)}>
        <Icon name="layers" size={15} class="chat-tool-icon" />
        <span class="chat-tool-title">{groupTitle(items)}</span>
        {ms > 0 ? <span class="chat-tool-time">{formatDuration(ms)}</span> : null}
        <span class="chat-tool-status done">
          <Icon name="check" size={15} />
          <span class="chat-sr">Done</span>
        </span>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} class="chat-tool-chev" />
      </button>
      {open ? (
        <div class="chat-tool-group" id={bodyId}>
          {items.map((item) => (
            <ToolCard key={item.id} item={item} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export const ToolGroup = memo(ToolGroupInner, (prev, next) => prev.items.length === next.items.length && prev.items.every((item, i) => item === next.items[i]));
