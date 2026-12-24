/** What sits between the conversation and the composer: the waiting notice, a permission request, the to-do list, pinned files. */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { PermissionDecision } from '../../contracts';
import { actions, context, draft, permission, support, todos, waiting } from '../../state/store';
import { Icon } from '../icons';
import { baseName, formatCountdown, formatTokens } from './format';
import { useNow } from './hooks';
import { openSettings } from './state';
import { TodoRows, ToolDisplayView } from './ToolCard';
import './base.css';
import './dock.css';

const RESTING = 'Every free model is resting.';

export function WaitingBanner() {
  const wait = waiting.value;
  const now = useNow(wait !== null, 250);
  if (!wait) return null;
  const left = wait.untilMs - now;
  // the reason often opens with the same sentence as our headline; say it once
  const reason = wait.reason.startsWith(RESTING) ? wait.reason.slice(RESTING.length).trim() : wait.reason;
  return (
    <section class="chat-wait" role="status" aria-label="Waiting for a free model">
      <Icon name="clock" size={18} class="chat-wait-icon" />
      <div class="chat-wait-text">
        <div class="chat-wait-title">
          {RESTING} {left > 0 ? <>Back in <span class="chat-wait-time">{formatCountdown(left)}</span></> : 'Trying again now.'}
        </div>
        {reason ? <div class="chat-wait-reason">{reason}</div> : null}
        <div class="chat-wait-reason">The work carries on by itself. Nothing is lost.</div>
      </div>
      <button type="button" class="btn chat-wait-action" onClick={() => openSettings('models', 'needs-key')}>
        <Icon name="key" size={15} />
        Add a free key to keep going
      </button>
    </section>
  );
}

/** Keys only count a moment after the request appears, so a key already on its way down cannot answer it. */
const KEY_GRACE_MS = 400;

function mayAnswerByKey(event: KeyboardEvent): boolean {
  // (the composer stops the key from getting here when one of its own lists used it)
  if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  if (document.querySelector('.dlg-scrim, .chat-panel .menu-list')) return false;
  const at = document.activeElement as HTMLElement | null;
  if (!at || at === document.body) return true;
  if (!at.closest('.chat-panel')) return false;
  // Enter on a focused button presses that button; in the composer it must not answer while a draft is being written
  if (at.matches('.chat-composer-input')) return event.key === 'Escape' || draft.peek().trim() === '';
  return !at.matches('button, a, input, select, textarea, [role="option"], [role="link"], [contenteditable="true"]');
}

export function PermissionPrompt() {
  const request = permission.value;
  const touch = support.value.touch;
  const id = request?.id;

  useEffect(() => {
    if (!id || touch) return;
    const shown = Date.now();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      if (Date.now() - shown < KEY_GRACE_MS || !mayAnswerByKey(event)) return;
      event.preventDefault();
      actions.resolvePermission(id, event.key === 'Enter' ? 'allow' : 'deny');
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [id, touch]);

  // The smallest the card may get: its title, a 44 px strip of the preview and its buttons. Measured, because the
  // buttons wrap differently at every width, and set as a floor so they are never squeezed out of view.
  const card = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return;
    const head = el.querySelector<HTMLElement>('.chat-perm-head');
    const buttons = el.querySelector<HTMLElement>('.chat-perm-actions');
    if (!head || !buttons) return;
    const measure = (): void => {
      const style = getComputedStyle(el);
      const frame = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce((sum, key) => sum + Number.parseFloat(style[key as 'paddingTop']), 0);
      const gap = Number.parseFloat(style.rowGap) || 0;
      const strip = el.querySelector('.chat-perm-preview') ? 44 + 2 * gap : gap;
      el.style.minHeight = `${Math.ceil(head.offsetHeight + buttons.offsetHeight + frame + strip)}px`;
    };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(head);
    observer.observe(buttons);
    return () => observer.disconnect();
  }, [id]);

  if (!request) return null;
  const answer = (decision: PermissionDecision): void => actions.resolvePermission(request.id, decision);

  return (
    <section class="chat-perm" ref={card} aria-label="Permission request">
      <div class="chat-perm-head" role="alert">
        <span class="chat-perm-icon">
          <Icon name={request.kind === 'exec' ? 'terminal' : request.kind === 'write' ? 'pencil' : 'lock'} size={16} />
        </span>
        <div class="chat-perm-words">
          <div class="chat-perm-label">The agent asks to</div>
          <div class="chat-perm-title">{request.title}</div>
        </div>
      </div>
      {request.preview ? (
        <div class="chat-perm-preview scroll">
          <ToolDisplayView display={request.preview} diffLimit={400} />
        </div>
      ) : null}
      <div class="chat-perm-actions">
        <button type="button" class="btn primary chat-cta chat-perm-allow" onClick={() => answer('allow')}>
          Allow
          {touch ? null : <kbd>Enter</kbd>}
        </button>
        <button type="button" class="btn chat-perm-deny" onClick={() => answer('deny')}>
          Deny
          {touch ? null : <kbd>Esc</kbd>}
        </button>
        <button type="button" class="btn chat-perm-always" onClick={() => answer('allow_session')}>
          Always allow this session
        </button>
      </div>
    </section>
  );
}

export function TodoList() {
  const list = todos.value;
  const [open, setOpen] = useState(false);
  if (list.length === 0) return null;
  const done = list.filter((t) => t.status === 'done').length;
  const current = list.find((t) => t.status === 'in_progress') ?? list.find((t) => t.status === 'pending');
  return (
    <section class={`chat-plan${open ? ' open' : ''}`} aria-label="To-do list">
      <button type="button" class="chat-plan-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="chat-plan-count">
          {done} of {list.length} done
        </span>
        <span class="chat-plan-now">{current ? `· ${current.text}` : '· All done'}</span>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} class="chat-plan-chev" />
      </button>
      <div class="chat-plan-bar" role="progressbar" aria-label="Tasks done" aria-valuemin={0} aria-valuemax={list.length} aria-valuenow={done}>
        <i style={{ width: `${(done / list.length) * 100}%` }} />
      </div>
      {open ? (
        <div class="chat-plan-body">
          <TodoRows todos={list} />
        </div>
      ) : null}
    </section>
  );
}

export function PinnedChips() {
  const pinned = context.value?.pinnedFiles ?? [];
  if (pinned.length === 0) return null;
  return (
    <ul class="chat-pins" aria-label="Pinned files">
      {pinned.map((file) => (
        <li key={file.path} class="chat-pin">
          <button type="button" class="chat-pin-open" title={`${file.path} · ${formatTokens(file.tokens)} tokens, kept in context`} onClick={() => void actions.openFile(file.path)}>
            <Icon name="pin" size={13} />
            <span>{baseName(file.path)}</span>
          </button>
          <button type="button" class="chat-pin-remove" aria-label={`Unpin ${file.path}`} title="Unpin" onClick={() => actions.unpinFile(file.path)}>
            <Icon name="close" size={12} />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Everything above the composer. It may shrink and scroll, so the conversation always keeps some room. */
export function Dock() {
  const any = waiting.value !== null || permission.value !== null || todos.value.length > 0 || (context.value?.pinnedFiles.length ?? 0) > 0;
  if (!any) return null;
  return (
    <div class={`chat-dock${waiting.value !== null || permission.value !== null ? ' urgent' : ''}`}>
      <WaitingBanner />
      <PermissionPrompt />
      <TodoList />
      <PinnedChips />
    </div>
  );
}
