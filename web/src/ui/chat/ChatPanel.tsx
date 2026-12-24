/** The agent panel: a header with the title and context meter, the conversation, the dock and the composer. */
import { useState } from 'preact/hooks';
import { actions, sessionId, sessions, ui } from '../../state/store';
import { Icon } from '../icons';
import { Menu } from '../kit';
import type { MenuItem } from '../kit';
import { Composer } from './Composer';
import { ContextMeter } from './ContextMeter';
import { ContextPanel } from './ContextPanel';
import { ConfirmDialog } from './controls';
import { Dock } from './Dock';
import { busy, contextOpen, hasItems, lastUserId } from './state';
import { Transcript } from './Transcript';
import './base.css';
import './chat.css';

export function ChatPanel() {
  const current = sessionId.value;
  const title = sessions.value.find((s) => s.id === current)?.title || 'New chat';
  const anything = hasItems.value;
  const working = busy.value;
  const undoId = lastUserId.value;
  const [asking, setAsking] = useState<null | 'clear' | 'undo'>(null);

  const items: MenuItem[] = [
    { id: 'new', label: 'New chat', icon: 'plus' },
    { id: 'history', label: 'Chat history', icon: 'history' },
    { id: 'compact', label: 'Compact conversation', icon: 'compress', disabled: !anything || working },
    { id: 'undo', label: 'Undo last turn', icon: 'undo', disabled: !undoId || working },
    { id: 'clear', label: 'Clear conversation', icon: 'trash', danger: true, disabled: !anything || working },
  ];

  const onSelect = (id: string): void => {
    if (id === 'new') void actions.newSession();
    else if (id === 'history') ui.dialog.value = 'sessions';
    else if (id === 'compact') void actions.compact();
    else if (id === 'undo' || id === 'clear') setAsking(id);
  };

  return (
    <section class="chat-panel" aria-label="Agent">
      <header class="chat-head">
        <h2 class="chat-title" title={title}>
          {title}
        </h2>
        <ContextMeter />
        <Menu label="Conversation menu" align="right" class="chat-menu" items={items} onSelect={onSelect}>
          <span class="icon-btn">
            <Icon name="more" />
          </span>
        </Menu>
      </header>

      <Transcript />
      <Dock />
      <Composer />

      {contextOpen.value ? <ContextPanel /> : null}
      {asking === 'clear' ? (
        <ConfirmDialog
          title="Clear this conversation?"
          confirmLabel="Clear"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            void actions.clearConversation();
          }}
        >
          <p>The agent forgets everything said here. This cannot be undone.</p>
          <p>Your files stay as they are.</p>
        </ConfirmDialog>
      ) : null}
      {asking === 'undo' ? (
        <ConfirmDialog
          title="Undo the last turn?"
          confirmLabel="Undo"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            if (undoId) void actions.rewind(undoId);
          }}
        >
          <p>This removes your last message and everything after it.</p>
          <p>Files the agent changed since then go back to how they were.</p>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
