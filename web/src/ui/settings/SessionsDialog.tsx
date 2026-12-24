/** The conversations of this project, newest first: open one, delete one, or start a new chat. */
import { useState } from 'preact/hooks';
import type { SessionMeta } from '../../contracts';
import { actions, sessionId, sessions, ui } from '../../state/store';
import { Icon } from '../icons';
import { Dialog } from '../kit';
import { ConfirmDialog, Spinner } from '../chat/controls';
import { relativeTime } from '../chat/format';
import { useNow, usePending } from '../chat/hooks';
import '../chat/base.css';
import './settings.css';

export function SessionsDialog() {
  const current = sessionId.value;
  const list = [...sessions.value].sort((a, b) => b.updated - a.updated);
  const now = useNow(true, 30_000);
  const [doomed, setDoomed] = useState<SessionMeta | null>(null);
  const [opening, track] = usePending();
  const close = (): void => void (ui.dialog.value = null);

  // the dialog closes once the action has settled, so a slow load does not leave a half-open chat behind it
  const open = (id: string): void => {
    if (id === current) {
      close();
      return;
    }
    track(actions.openSession(id).then(close));
  };
  const startNew = (): void => track(actions.newSession().then(close));

  return (
    <Dialog
      title="Chat history"
      onClose={close}
      width={520}
      footer={
        <button type="button" class="btn primary chat-cta" disabled={opening} onClick={startNew}>
          {opening ? <Spinner /> : <Icon name="plus" size={16} />}
          New chat
        </button>
      }
    >
      {list.length === 0 ? (
        <div class="set-empty">
          <Icon name="chat" size={28} />
          <p>No chats in this project yet.</p>
          <p>Each conversation is kept here, in this browser, so you can come back to it.</p>
        </div>
      ) : (
        <ul class="set-sessions" aria-label="Chats, newest first">
          {list.map((session) => (
            <li key={session.id} class={`set-session${session.id === current ? ' current' : ''}`}>
              <button type="button" class="set-session-open" aria-current={session.id === current ? 'true' : undefined} data-autofocus={session.id === current ? '' : undefined} disabled={opening} onClick={() => open(session.id)}>
                <Icon name="chat" size={16} />
                <span class="set-session-text">
                  <span class="set-session-title">{session.title || 'New chat'}</span>
                  <span class="set-session-time">{relativeTime(session.updated, now)}</span>
                </span>
                {session.id === current ? <span class="set-session-now">Open now</span> : null}
              </button>
              <button type="button" class="icon-btn" aria-label={`Delete “${session.title || 'New chat'}”`} title="Delete" disabled={opening} onClick={() => setDoomed(session)}>
                <Icon name="trash" size={16} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {doomed ? (
        <ConfirmDialog
          title="Delete this chat?"
          confirmLabel="Delete"
          danger
          onCancel={() => setDoomed(null)}
          onConfirm={() => {
            const id = doomed.id;
            setDoomed(null);
            void actions.deleteSession(id);
          }}
        >
          <p>
            <strong>{doomed.title || 'New chat'}</strong> is deleted from this browser. This cannot be undone.
          </p>
          <p>Your files stay as they are.</p>
        </ConfirmDialog>
      ) : null}
    </Dialog>
  );
}
