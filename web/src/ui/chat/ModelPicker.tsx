/** Choose which model answers: Auto, or one ready route. Opened from the composer's model chip. */
import { useMemo, useRef, useState } from 'preact/hooks';
import type { RouteInfo } from '../../contracts';
import { actions, providers, routes, settings, support, ui } from '../../state/store';
import { Icon } from '../icons';
import { Dialog } from '../kit';
import { formatContextSize } from './format';
import { ACCESS_WORDS, groupRoutes } from './modelGroups';
import { openSettings } from './state';
import './base.css';
import './models.css';

function Row(props: { selected: boolean; focusFirst: boolean; onPick: () => void; name: string; detail?: string; size?: string; note?: string; label: string }) {
  return (
    <button type="button" class="chat-model-row" role="option" aria-selected={props.selected} aria-label={props.label} data-autofocus={props.focusFirst ? '' : undefined} onClick={props.onPick}>
      <span class="chat-model-check" aria-hidden="true">
        {props.selected ? <Icon name="check" size={16} /> : null}
      </span>
      <span class="chat-model-text">
        <span class="chat-model-name">{props.name}</span>
        {props.detail ? <span class="chat-model-detail">{props.detail}</span> : null}
        {props.note ? <span class="chat-model-note">{props.note}</span> : null}
      </span>
      {props.size ? <span class="chat-model-size">{props.size}</span> : null}
    </button>
  );
}

export function ModelPicker() {
  const all = routes.value;
  const views = providers.value;
  const pinned = settings.value.pinned;
  const touch = support.value.touch;
  const [query, setQuery] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => groupRoutes(all, views, query), [all, views, query]);
  const anyReady = all.some((r) => r.ready);
  const showAuto = 'auto recommended'.includes(query.trim().toLowerCase());

  const close = (): void => void (ui.dialog.value = null);
  const pick = (key: string | null): void => {
    actions.setModel(key);
    close();
  };
  const options = (): HTMLElement[] => [...(list.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
  const onListKey = (e: KeyboardEvent): void => {
    const all = options();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'ArrowDown' ? at + 1 : e.key === 'ArrowUp' ? at - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    all[Math.max(0, Math.min(all.length - 1, next))]?.focus();
  };
  const rowLabel = (r: RouteInfo, access: string | null): string =>
    [r.modelName, r.providerName, access, r.context ? `${formatContextSize(r.context)} context` : null, r.trains ? 'may train on prompts' : null].filter(Boolean).join(', ');

  return (
    <Dialog title="Choose a model" onClose={close} width={520} tall>
      <div class="chat-models">
        {anyReady ? (
          <>
            <div class="chat-models-filter">
              <Icon name="search" size={16} />
              <input
                class="input"
                type="search"
                placeholder="Filter models"
                aria-label="Filter models"
                autocomplete="off"
                spellcheck={false}
                data-autofocus={touch ? undefined : ''}
                value={query}
                onInput={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    options()[0]?.focus();
                  } else if (e.key === 'Enter') {
                    options()[0]?.click();
                  }
                }}
              />
            </div>
            <div class="chat-models-list" ref={list} role="listbox" aria-label="Models" onKeyDown={onListKey}>
              {showAuto ? (
                <Row
                  selected={pinned === null}
                  focusFirst={touch && pinned === null}
                  onPick={() => pick(null)}
                  name="Auto (recommended)"
                  detail="Uses the best free model that is available and switches by itself when one hits its limit."
                  label="Auto, recommended. Uses the best free model that is available and switches by itself when one hits its limit."
                />
              ) : null}
              {groups.map((group) => (
                <div class="chat-models-group" role="group" aria-label={group.name} key={group.provider}>
                  <div class="chat-models-provider">
                    <span>{group.name}</span>
                    {group.access ? <span class={`chip chat-access ${group.access}`}>{ACCESS_WORDS[group.access]}</span> : null}
                  </div>
                  {group.routes.map((r) => (
                    <Row
                      key={r.key}
                      selected={pinned === r.key}
                      focusFirst={touch && pinned === r.key}
                      onPick={() => pick(r.key)}
                      name={r.modelName}
                      size={formatContextSize(r.context)}
                      note={r.trains ? 'may train on prompts' : undefined}
                      label={rowLabel(r, group.access ? ACCESS_WORDS[group.access] : null)}
                    />
                  ))}
                </div>
              ))}
              {groups.length === 0 && !showAuto ? <p class="chat-models-none">No model matches “{query.trim()}”.</p> : null}
            </div>
            <div class="chat-models-foot">
              <p>Free hosts may log prompts or use them for training. Keep secrets out of a project you open here.</p>
              <button type="button" class="chat-link" onClick={() => openSettings('models')}>
                <Icon name="plus" size={15} />
                Add more free models
              </button>
            </div>
          </>
        ) : (
          <div class="chat-models-empty">
            <Icon name="chip" size={28} />
            <p class="chat-models-empty-title">No model is ready yet.</p>
            <p>Add a free key from a provider, or start a model on this computer, and it shows up here.</p>
            <div class="chat-models-empty-actions">
              <button type="button" class="btn primary chat-cta" data-autofocus onClick={() => openSettings('models', 'needs-key')}>
                <Icon name="key" size={15} />
                Add a free key
              </button>
              <button type="button" class="btn" onClick={() => openSettings('models', 'local')}>
                <Icon name="chip" size={15} />
                Use a model on this computer
              </button>
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}
