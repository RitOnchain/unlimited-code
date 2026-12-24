/** What fills the context, and the choices that shape it. Opened from the meter in the chat header. */
import { useState } from 'preact/hooks';
import { actions, context } from '../../state/store';
import { Dialog } from '../kit';
import { Icon } from '../icons';
import { ContextControls } from './ContextControls';
import { contextBar, meterLevel } from './contextMath';
import { ConfirmDialog, Portal, Spinner } from './controls';
import { formatContextSize, formatTokens, plural } from './format';
import { usePending } from './hooks';
import { busy, contextOpen, hasItems } from './state';
import './base.css';
import './context.css';

export function ContextPanel() {
  const report = context.value;
  const bar = contextBar(report);
  const level = meterLevel(bar.used, bar.budget);
  const [asking, setAsking] = useState(false);
  const [compacting, track] = usePending();
  const working = busy.value;
  const anything = hasItems.value;
  const close = (): void => void (contextOpen.value = false);
  const used = bar.parts.filter((p) => p.id !== 'free');
  const summary = bar.parts.map((p) => `${p.label} ${formatTokens(p.tokens)} tokens, ${p.percent}%`).join('. ');

  return (
    <Portal>
      <Dialog title="Context" onClose={close} width={560}>
        <div class="chat-ctx">
          <section class="chat-ctx-usage" aria-label="What fills the context">
            <div class="chat-ctx-total">
              <span class={`chat-ctx-big ${level}`}>{formatTokens(bar.used)}</span>
              <span class="chat-ctx-of">{bar.budget > 0 ? `of ${formatTokens(bar.budget)} tokens in use` : 'tokens in use'}</span>
              {bar.over > 0 ? <span class="chat-ctx-over">{formatTokens(bar.over)} over</span> : null}
            </div>
            {report ? (
              <>
                <div class="chat-ctx-bar" role="img" aria-label={summary}>
                  {bar.parts.map((part) =>
                    part.tokens > 0 ? <i key={part.id} class={`chat-ctx-seg ${part.id}`} style={{ flexGrow: part.tokens }} title={`${part.label}: ${formatTokens(part.tokens)} tokens, ${part.percent}%`} /> : null,
                  )}
                </div>
                <ul class="chat-ctx-legend">
                  {bar.parts.map((part) => (
                    <li key={part.id}>
                      <i class={`chat-ctx-dot ${part.id}`} aria-hidden="true" />
                      <span class="chat-ctx-name">{part.label}</span>
                      <span class="chat-ctx-num">{formatTokens(part.tokens)}</span>
                      <span class="chat-ctx-pct">{part.percent}%</span>
                    </li>
                  ))}
                </ul>
                <p class="chat-ctx-foot">
                  {report.window > 0 ? `The model's own window is ${formatContextSize(report.window)}. ` : ''}
                  {report.compactions > 0 ? `Compacted ${plural(report.compactions, 'time')}.` : ''}
                </p>
              </>
            ) : (
              <p class="chat-row-note">Nothing is in the conversation yet. The parts show up here after the first message.</p>
            )}
          </section>

          <section aria-label="Pinned files">
            <h3 class="chat-ctx-h">Pinned files</h3>
            {report && report.pinnedFiles.length > 0 ? (
              <ul class="chat-ctx-pins">
                {report.pinnedFiles.map((file) => (
                  <li key={file.path}>
                    <Icon name="pin" size={14} />
                    <span class="chat-ctx-pin-path">{file.path}</span>
                    <span class="chat-ctx-num">{formatTokens(file.tokens)}</span>
                    <button type="button" class="icon-btn" aria-label={`Unpin ${file.path}`} title="Unpin" onClick={() => actions.unpinFile(file.path)}>
                      <Icon name="close" size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p class="chat-row-note">No file is pinned. A pinned file is sent with every request, so the agent always has it in view.</p>
            )}
          </section>

          <section aria-label="Context settings">
            <h3 class="chat-ctx-h">Settings</h3>
            <ContextControls />
          </section>

          <section class="chat-ctx-actions">
            <button type="button" class="btn" disabled={!anything || working || compacting} onClick={() => track(actions.compact())}>
              {compacting ? <Spinner /> : <Icon name="compress" size={15} />}
              Compact now
            </button>
            <button type="button" class="btn danger" disabled={!anything || working} onClick={() => setAsking(true)}>
              <Icon name="trash" size={15} />
              Clear conversation
            </button>
            {working ? <p class="chat-row-note">Stop the agent to compact or clear.</p> : null}
          </section>
        </div>
      </Dialog>
      {asking ? (
        <ConfirmDialog
          title="Clear this conversation?"
          confirmLabel="Clear"
          danger
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            close();
            void actions.clearConversation();
          }}
        >
          <p>The agent forgets everything said here. This cannot be undone.</p>
          <p>Your files stay as they are.</p>
        </ConfirmDialog>
      ) : null}
    </Portal>
  );
}
