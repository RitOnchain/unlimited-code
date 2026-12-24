/** The conversation: messages, the agent's steps, notices. Stays at the newest line unless the reader scrolled up. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TranscriptItem } from '../../contracts';
import { actions, agentStatus, draft, files, sessionId, settings, transcript } from '../../state/store';
import { Icon } from '../icons';
import { Logo } from '../Logo';
import { ConfirmDialog } from './controls';
import { copyText, memo } from './hooks';
import { Markdown } from './Markdown';
import { busy, composerFocus, routeNames } from './state';
import { ToolCard, ToolGroup } from './ToolCard';
import { groupRows, spokenText } from './transcriptRows';
import './base.css';
import './transcript.css';

type UserItem = Extract<TranscriptItem, { kind: 'user' }>;
type AssistantItem = Extract<TranscriptItem, { kind: 'assistant' }>;
type NoticeItem = Extract<TranscriptItem, { kind: 'notice' }>;
type SummaryItem = Extract<TranscriptItem, { kind: 'summary' }>;

const UserRow = memo(
  function UserRow({ item, canUndo }: { item: UserItem; canUndo: boolean }) {
    const [asking, setAsking] = useState(false);
    return (
      <div class="chat-user" aria-live="off">
        <button type="button" class="icon-btn chat-user-undo" title="Undo from here" aria-label="Undo from here" disabled={!canUndo} onClick={() => setAsking(true)}>
          <Icon name="undo" size={15} />
        </button>
        <div class="chat-bubble">{item.text}</div>
        {asking ? (
          <ConfirmDialog
            title="Undo from here?"
            confirmLabel="Undo"
            danger
            onCancel={() => setAsking(false)}
            onConfirm={() => {
              setAsking(false);
              void actions.rewind(item.id);
            }}
          >
            <p>This removes this message and everything after it.</p>
            <p>Files the agent changed since then go back to how they were.</p>
          </ConfirmDialog>
        ) : null}
      </div>
    );
  },
  (prev, next) => prev.item === next.item && prev.canUndo === next.canUndo,
);

function Thinking({ item }: { item: AssistantItem }) {
  // open while it is all there is to see; folded as soon as the answer starts
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? (item.streaming && item.text === '');
  return (
    <div class={`chat-think${open ? ' open' : ''}`}>
      <button type="button" class="chat-think-head" aria-expanded={open} onClick={() => setChosen(!open)}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
        <span>{item.streaming && item.text === '' ? 'Thinking' : 'Thought'}</span>
        {item.streaming && item.text === '' ? <span class="chat-dots" aria-hidden="true" /> : null}
      </button>
      {open ? <div class="chat-think-body">{item.reasoning}</div> : null}
    </div>
  );
}

const AssistantRow = memo(
  function AssistantRow({ item, showReasoning }: { item: AssistantItem; showReasoning: boolean }) {
    const [copied, setCopied] = useState(false);
    const names = routeNames(item.route);
    const idle = item.streaming && item.text === '' && !(showReasoning && item.reasoning);
    return (
      <div class="chat-assistant" aria-live="off" aria-busy={item.streaming}>
        {showReasoning && item.reasoning ? <Thinking item={item} /> : null}
        {item.text ? <Markdown text={item.text} streaming={item.streaming} /> : null}
        {idle ? <span class="chat-caret" role="status" aria-label="Writing" /> : null}
        {!item.streaming && (names || item.text) ? (
          <div class="chat-meta">
            {names ? (
              <span class="chat-meta-route" title="The provider and model that wrote this">
                {names.provider} · {names.model}
              </span>
            ) : null}
            {item.text ? (
              <button
                type="button"
                class="chat-meta-copy"
                aria-label="Copy reply"
                title="Copy reply"
                onClick={() =>
                  void copyText(item.text).then((ok) => {
                    setCopied(ok);
                    setTimeout(() => setCopied(false), 1600);
                  })
                }
              >
                <Icon name={copied ? 'check' : 'copy'} size={14} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  },
  (prev, next) => prev.item === next.item && prev.showReasoning === next.showReasoning,
);

const NoticeRow = memo(
  function NoticeRow({ item }: { item: NoticeItem }) {
    return (
      <div class={`chat-notice ${item.level}`}>
        <Icon name={item.level === 'info' ? 'info' : 'warn'} size={14} />
        <span>{item.text}</span>
      </div>
    );
  },
  (prev, next) => prev.item === next.item,
);

const SummaryRow = memo(
  function SummaryRow({ item }: { item: SummaryItem }) {
    const [open, setOpen] = useState(false);
    return (
      <div class="chat-summary" aria-live="off">
        <div class="chat-summary-rule">
          <button type="button" class="chat-summary-head" aria-expanded={open} onClick={() => setOpen(!open)}>
            <Icon name="compress" size={13} />
            <span>Earlier conversation was summarized</span>
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
          </button>
        </div>
        {open ? <Markdown text={item.text} class="chat-summary-body" /> : null}
      </div>
    );
  },
  (prev, next) => prev.item === next.item,
);

const WITH_FILES = [
  { label: 'Explain this project', prompt: 'Explain this project. What does it do, how is it organised, and where should I start reading?' },
  { label: 'Find and fix a bug', prompt: 'Look for a bug in this project. Show me what is wrong, then fix it.' },
  { label: 'Add a feature', prompt: 'Add a feature: ' },
  { label: 'Write tests', prompt: 'Write tests for the most important parts of this project.' },
];
const NO_FILES = [
  { label: 'Build a landing page', prompt: 'Build a landing page for a small coffee shop, with a hero, a menu and a contact section.' },
  { label: 'Make a to-do app', prompt: 'Make a to-do app in plain HTML, CSS and JavaScript. It should save the list in this browser.' },
  { label: 'Create a snake game', prompt: 'Create a snake game that runs in the browser. Arrow keys and swipes should both work.' },
  { label: 'Start a Python script', prompt: 'Start a Python script that ' },
];

function EmptyState() {
  const hasFiles = files.value.length > 0;
  return (
    <div class="chat-empty scroll">
      <div class="chat-empty-box">
        <Logo size={40} />
        <h3>{hasFiles ? 'What should we work on?' : 'What should we build?'}</h3>
        <p>{hasFiles ? 'Ask a question about this project, or describe a change. The agent reads the files, edits them and checks its work.' : 'Describe what you want. The agent writes the files and you can watch the page take shape.'}</p>
        <div class="chat-empty-chips">
          {(hasFiles ? WITH_FILES : NO_FILES).map((s) => (
            <button
              type="button"
              key={s.label}
              class="chat-suggest"
              onClick={() => {
                draft.value = s.prompt;
                composerFocus.value += 1;
              }}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** How close to the end still counts as "at the end". */
const NEAR = 40;

export function Transcript() {
  const items = transcript.value;
  const showReasoning = settings.value.showReasoning;
  const canUndo = !busy.value;
  const status = agentStatus.value;
  const session = sessionId.value;
  const rows = useMemo(() => groupRows(items), [items]);

  const scroller = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  /** a pointer or finger is down in the log: the reader is selecting or dragging, so leave the position alone */
  const held = useRef(false);
  /** until this time, growth comes from something the reader just opened, not from new content */
  const quietUntil = useRef(0);
  const lastTop = useRef(0);
  const [away, setAway] = useState(false);
  const [said, setSaid] = useState('');
  const empty = items.length === 0;

  const setPinned = (value: boolean): void => {
    pinned.current = value;
    setAway(!value);
  };
  const stick = (): void => {
    const el = scroller.current;
    if (el && pinned.current && !held.current) el.scrollTop = el.scrollHeight;
  };

  // a new conversation, or a message the reader just sent: go to the end
  const lastUser = useRef<string | null>(null);
  const lastSession = useRef(session);
  const newestUser = items.length && items[items.length - 1]!.kind === 'user' ? items[items.length - 1]!.id : lastUser.current;
  if (newestUser !== lastUser.current || session !== lastSession.current) {
    lastUser.current = newestUser;
    lastSession.current = session;
    pinned.current = true;
  }

  useLayoutEffect(() => {
    stick();
    if (pinned.current && away) setAway(false);
  });

  useEffect(() => {
    const el = scroller.current;
    const content = inner.current;
    if (!el || !content || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(() => {
      if (Date.now() < quietUntil.current) {
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (gap > NEAR && pinned.current) setPinned(false);
        return;
      }
      stick();
    });
    observer.observe(content);
    observer.observe(el);
    const release = (): void => {
      if (!held.current) return;
      held.current = false;
      stick();
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    window.addEventListener('touchend', release);
    window.addEventListener('touchcancel', release);
    return () => {
      observer.disconnect();
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      window.removeEventListener('touchend', release);
      window.removeEventListener('touchcancel', release);
    };
  }, [empty]);

  // say a finished reply once, for screen readers; never the history that was already there
  const spoken = useRef<{ session: string | null; id: string | null } | null>(null);
  useEffect(() => {
    let last: AssistantItem | null = null;
    for (let i = items.length - 1; i >= 0 && !last; i--) {
      const item = items[i]!;
      if (item.kind === 'assistant') last = item;
    }
    if (!spoken.current || spoken.current.session !== session) {
      spoken.current = { session, id: last && !last.streaming ? last.id : null };
      return;
    }
    if (last && !last.streaming && last.id !== spoken.current.id) {
      spoken.current.id = last.id;
      setSaid(spokenText(last.text));
    }
  }, [items, session]);

  if (empty) return <EmptyState />;

  const onScroll = (): void => {
    const el = scroller.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    // moving up means the reader wants to read; a tiny move at the very end is only the page settling
    if (el.scrollTop < lastTop.current - 1 && gap > 2) {
      if (pinned.current) setPinned(false);
    } else if (gap <= NEAR && !pinned.current) {
      setPinned(true);
    }
    lastTop.current = el.scrollTop;
  };
  const touched = (): void => {
    quietUntil.current = Date.now() + 500;
  };

  return (
    <div class="chat-log-wrap">
      <div
        class="chat-log scroll"
        ref={scroller}
        role="log"
        aria-label="Conversation"
        aria-relevant="additions"
        tabIndex={0}
        onScroll={onScroll}
        onPointerDown={() => (held.current = true)}
        onTouchStart={() => (held.current = true)}
        onWheel={(e) => {
          if (e.deltaY < 0 && pinned.current) setPinned(false);
        }}
        onClick={touched}
        onKeyDown={touched}
      >
        <div class="chat-log-inner" ref={inner}>
          {rows.map((row) => {
            if (row.kind === 'group') return <ToolGroup key={row.key} items={row.items} />;
            const item = row.item;
            switch (item.kind) {
              case 'user':
                return <UserRow key={row.key} item={item} canUndo={canUndo} />;
              case 'assistant':
                return <AssistantRow key={row.key} item={item} showReasoning={showReasoning} />;
              case 'tool':
                return <ToolCard key={row.key} item={item} />;
              case 'notice':
                return <NoticeRow key={row.key} item={item} />;
              case 'summary':
                return <SummaryRow key={row.key} item={item} />;
            }
          })}
          {status === 'thinking' ? (
            <div class="chat-working" role="status">
              <span class="chat-dots" aria-hidden="true" />
              <span>Working</span>
            </div>
          ) : null}
        </div>
      </div>
      {away ? (
        <button
          type="button"
          class="chat-jump"
          onClick={() => {
            setPinned(true);
            const el = scroller.current;
            if (el) el.scrollTop = el.scrollHeight;
          }}
        >
          <Icon name="chevron-down" size={14} />
          Jump to latest
        </button>
      ) : null}
      <div class="chat-sr" aria-live="polite" aria-atomic="true">
        {said}
      </div>
    </div>
  );
}
