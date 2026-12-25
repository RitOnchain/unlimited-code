/** Settings: models and keys, context, the agent, appearance, privacy and data, about. A list of sections on a phone, tabs on a wide screen. */
import { useMemo, useRef, useState } from 'preact/hooks';
import type { PermissionMode, Settings } from '../../contracts';
import { APP_NAME, APP_REPO, APP_TAGLINE, APP_VERSION } from '../../contracts';
import { actions, providers, settings, ui } from '../../state/store';
import type { ProviderView } from '../../state/store';
import { Icon } from '../icons';
import type { IconName } from '../icons';
import { Dialog } from '../kit';
import { MODE_HINTS } from '../chat/commands';
import { ContextControls } from '../chat/ContextControls';
import { STEPS_MAX, STEPS_MIN, clampSteps } from '../chat/contextMath';
import { ConfirmDialog, Segmented, Spinner, Switch } from '../chat/controls';
import { formatCountdown, plural } from '../chat/format';
import { memo, useId, useMedia, useNow, usePending } from '../chat/hooks';
import { providerFilter, settingsSection } from '../chat/state';
import type { SettingsSection } from '../chat/state';
import { Credit } from './Credit';
import { PROVIDER_FILTERS, checkedWords, cleanBaseUrl, endpointProblem, errorWords, matchesProvider, providerStatus, signupWords, sortProviders, tierWords, usageWords } from './providerStatus';
import '../chat/base.css';
import './settings.css';

const SECTIONS: { id: SettingsSection; label: string; icon: IconName; about: string }[] = [
  { id: 'models', label: 'Models and keys', icon: 'key', about: 'Free providers, your keys, your own endpoint' },
  { id: 'context', label: 'Context', icon: 'layers', about: 'How much the agent keeps in mind' },
  { id: 'agent', label: 'Agent', icon: 'bolt', about: 'Default mode and steps per turn' },
  { id: 'appearance', label: 'Appearance and editor', icon: 'sun', about: 'Theme, font size, word wrap' },
  { id: 'privacy', label: 'Privacy and data', icon: 'lock', about: 'What is kept here, and how to erase it' },
  { id: 'about', label: 'About', icon: 'info', about: 'Version, source and credits' },
];

const FREE_APIS_URL = 'https://github.com/RitOnchain/awesome-free-ai-apis';

/* ───────── models and keys ───────── */

/** Time left on a provider's rest, counted down here between updates from the store. */
function useRestLeft(view: ProviderView): number {
  const rest = view.usage?.cooldownMs ?? 0;
  const until = useMemo(() => (rest > 0 ? Date.now() + rest : 0), [view.usage]);
  const now = useNow(rest > 0);
  return Math.max(0, until - now);
}

function ProviderDetails({ view }: { view: ProviderView }) {
  const { def } = view;
  const status = providerStatus(view);
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [asking, setAsking] = useState<null | 'key' | 'endpoint'>(null);
  const [saving, trackSave] = usePending();
  const [testing, trackTest] = usePending();
  const [refreshing, trackRefresh] = usePending();
  const keyId = useId('set-key');
  const usesKey = def.auth !== 'none';
  const showField = usesKey && (!view.hasKey || replacing);

  const save = (): void => {
    const value = key.trim();
    if (!value) return;
    // the key leaves this component at once: it is never kept on screen or in state after it is saved
    setKey('');
    setReplacing(false);
    trackSave(actions.setKey(def.id, value));
  };

  return (
    <div class="set-prov-body">
      {status.detail ? <p>{status.detail}</p> : null}
      <ul class="set-facts" aria-label="About this provider">
        <li>{tierWords(def.tier)}</li>
        {usesKey ? <li>{signupWords(def.signup)}</li> : null}
        {def.models.length > 0 ? <li>{plural(def.models.length, 'model')}</li> : null}
        {def.trains ? <li class="warn">May train on prompts</li> : null}
        {checkedWords(def.verified) ? <li>{checkedWords(def.verified)}</li> : null}
      </ul>
      {def.notes ? <p class="set-note">{def.notes}</p> : null}

      {usesKey ? (
        <div class="set-key">
          {view.hasKey && !replacing ? (
            <div class="set-key-saved">
              <span class="set-key-ok">
                <Icon name="check" size={16} />
                Key saved
              </span>
              <button type="button" class="btn" onClick={() => setReplacing(true)}>
                Replace
              </button>
              <button type="button" class="btn danger" onClick={() => setAsking('key')}>
                Remove
              </button>
            </div>
          ) : null}
          {showField ? (
            <>
              <label class="set-label" for={keyId}>
                {view.hasKey ? 'New key' : def.auth === 'optional' ? 'Key (optional)' : 'Key'}
              </label>
              <div class="set-key-row">
                <input
                  id={keyId}
                  class="input"
                  type="password"
                  name={`uc-key-${def.id}`}
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck={false}
                  data-1p-ignore
                  data-lpignore="true"
                  data-form-type="other"
                  placeholder="Paste the key here"
                  value={key}
                  onInput={(e) => setKey(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') save();
                  }}
                />
                <button type="button" class="btn primary chat-cta" disabled={!key.trim() || saving} onClick={save}>
                  {saving ? <Spinner /> : null}
                  Save
                </button>
                {replacing ? (
                  <button
                    type="button"
                    class="btn"
                    onClick={() => {
                      setKey('');
                      setReplacing(false);
                    }}
                  >
                    Cancel
                  </button>
                ) : null}
              </div>
              {def.auth === 'optional' && !view.hasKey ? <p class="set-note">It works without a key. A key can raise the limits.</p> : null}
            </>
          ) : null}
          {def.keyUrl ? (
            <div class="set-key-get">
              <a class="chat-link" href={def.keyUrl} target="_blank" rel="noopener noreferrer">
                Get a free key
                <Icon name="external" size={14} />
              </a>
              <span>{signupWords(def.signup)}. Opens the provider's site.</span>
            </div>
          ) : null}
        </div>
      ) : null}

      <div class="set-actions">
        <button type="button" class="btn" disabled={testing} onClick={() => trackTest(actions.testProvider(def.id))}>
          {testing ? <Spinner /> : <Icon name="play" size={14} />}
          Test
        </button>
        <button type="button" class="btn" disabled={refreshing} onClick={() => trackRefresh(actions.refreshModels(def.id))}>
          {refreshing ? <Spinner /> : <Icon name="refresh" size={14} />}
          Refresh models
        </button>
        {def.tier === 'custom' ? (
          <button type="button" class="btn danger" onClick={() => setAsking('endpoint')}>
            <Icon name="trash" size={14} />
            Remove endpoint
          </button>
        ) : null}
      </div>
      {view.test && !testing ? (
        <div class={`set-test ${view.test.ok ? 'ok' : 'bad'}`} role="status">
          <Icon name={view.test.ok ? 'check' : 'close'} size={15} />
          <span>{view.test.text}</span>
        </div>
      ) : null}

      {asking === 'key' ? (
        <ConfirmDialog
          title={`Remove the ${def.name} key?`}
          confirmLabel="Remove key"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            void actions.clearKey(def.id);
          }}
        >
          <p>The key is deleted from this browser. {def.name} stops being used until you add a key again.</p>
          <p>The key itself still works at the provider. Delete it there too if you no longer want it.</p>
        </ConfirmDialog>
      ) : null}
      {asking === 'endpoint' ? (
        <ConfirmDialog
          title={`Remove ${def.name}?`}
          confirmLabel="Remove endpoint"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            actions.removeCustomProvider(def.id);
          }}
        >
          <p>This endpoint and its key are deleted from this browser.</p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

const ProviderCard = memo(
  function ProviderCard({ view, open, onToggle }: { view: ProviderView; open: boolean; onToggle: (id: string) => void }) {
    const { def } = view;
    const status = providerStatus(view);
    const left = useRestLeft(view);
    const use = usageWords(view.usage);
    const why = errorWords(view.usage?.lastError);
    const bodyId = useId('set-prov');
    return (
      <li class={`set-prov ${status.kind}${open ? ' open' : ''}`}>
        <div class="set-prov-head">
          <button type="button" class="set-prov-toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={() => onToggle(def.id)}>
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size={16} class="set-prov-chev" />
            <span class="set-prov-top">
              <span class="set-prov-name">{def.name}</span>
              <span class={`chip set-status ${status.kind}`}>{status.label}</span>
            </span>
            {def.limitsText ? <span class="set-prov-limits">{def.limitsText}</span> : null}
            {use || left > 0 ? (
              <span class="set-prov-use">
                {left > 0 ? (
                  <span class="set-prov-rest">
                    Resting for {formatCountdown(left)}
                    {why ? `. ${why}` : ''}
                  </span>
                ) : null}
                {left > 0 && use ? ' · ' : ''}
                {use}
              </span>
            ) : null}
          </button>
          <Switch label={`Use ${def.name}`} checked={view.enabled} onChange={(on) => actions.setProviderEnabled(def.id, on)} />
        </div>
        {open ? (
          <div id={bodyId}>
            <ProviderDetails view={view} />
          </div>
        ) : null}
      </li>
    );
  },
  (prev, next) => prev.view === next.view && prev.open === next.open,
);

function OwnEndpoint() {
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [adding, track] = usePending();

  const add = (): void => {
    const found = endpointProblem({ name, baseUrl, model });
    setProblem(found);
    if (found) return;
    const secret = key.trim();
    track(actions.addCustomProvider({ name: name.trim(), baseUrl: cleanBaseUrl(baseUrl), model: model.trim(), ...(secret ? { key: secret } : {}) }));
    setName('');
    setBaseUrl('');
    setModel('');
    setKey('');
  };

  return (
    <section class="set-own" aria-label="Add your own endpoint">
      <h4>Add your own endpoint</h4>
      <p class="set-note">Any server that speaks the OpenAI chat format works: a model on this computer, a server at home, or a provider that is not in the list.</p>
      <div class="set-own-grid">
        <label>
          <span>Name</span>
          <input class="input" type="text" autocomplete="off" placeholder="My server" value={name} onInput={(e) => setName(e.currentTarget.value)} />
        </label>
        <label>
          <span>Base URL</span>
          <input class="input" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck={false} placeholder="http://localhost:1234/v1" value={baseUrl} onInput={(e) => setBaseUrl(e.currentTarget.value)} />
        </label>
        <label>
          <span>Model id</span>
          <input class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck={false} placeholder="qwen3-coder" value={model} onInput={(e) => setModel(e.currentTarget.value)} />
        </label>
        <label>
          <span>
            Key <i>(optional)</i>
          </span>
          <input
            class="input"
            type="password"
            name="uc-own-key"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            data-1p-ignore
            data-lpignore="true"
            data-form-type="other"
            placeholder="Only if the server asks for one"
            value={key}
            onInput={(e) => setKey(e.currentTarget.value)}
          />
        </label>
      </div>
      {problem ? (
        <p class="set-error" role="alert">
          {problem}
        </p>
      ) : null}
      <div class="set-actions">
        <button type="button" class="btn primary chat-cta" disabled={adding} onClick={add}>
          {adding ? <Spinner /> : <Icon name="plus" size={15} />}
          Add endpoint
        </button>
      </div>
    </section>
  );
}

function ModelsSection() {
  const views = providers.value;
  const filter = providerFilter.value;
  const [query, setQuery] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);

  // The order is worked out once per set of providers, so a card does not jump away when its switch is flipped or its key is saved.
  const ids = views.map((v) => v.def.id).join('\n');
  const order = useMemo(() => new Map(sortProviders(views).map((v, i) => [v.def.id, i])), [ids]);
  const shown = useMemo(
    () => views.filter((v) => matchesProvider(v, filter, query)).sort((a, b) => (order.get(a.def.id) ?? 0) - (order.get(b.def.id) ?? 0)),
    [views, filter, query, order],
  );
  const toggle = useRef((id: string): void => setOpenId((at) => (at === id ? null : id))).current;

  return (
    <>
      <p class="set-secure">
        <Icon name="lock" size={15} />
        <span>Keys are saved in this browser only and sent only to their own provider.</span>
      </p>
      <div class="set-search">
        <Icon name="search" size={16} />
        <input class="input" type="search" placeholder="Find a provider or a model" aria-label="Find a provider or a model" autocomplete="off" spellcheck={false} value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
      </div>
      <div class="set-filters" role="radiogroup" aria-label="Show">
        {PROVIDER_FILTERS.map((f) => (
          <button type="button" key={f.id} class="set-filter" role="radio" aria-checked={filter === f.id} onClick={() => (providerFilter.value = f.id)}>
            {f.label}
          </button>
        ))}
      </div>
      <p class="set-count" role="status">
        {shown.length === views.length ? plural(views.length, 'provider') : `${shown.length} of ${plural(views.length, 'provider')}`}
      </p>
      {shown.length > 0 ? (
        <ul class="set-provs">
          {shown.map((view) => (
            <ProviderCard key={view.def.id} view={view} open={openId === view.def.id} onToggle={toggle} />
          ))}
        </ul>
      ) : (
        <p class="set-none">{views.length === 0 ? 'The provider list is still loading.' : 'No provider matches. Try another word, or show all.'}</p>
      )}
      <OwnEndpoint />
    </>
  );
}

/* ───────── the other sections ───────── */

const MODE_CHOICES = (['ask', 'auto', 'plan'] as const).map((value) => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1), hint: MODE_HINTS[value] }));
const THEME_CHOICES: { value: Settings['theme']; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
];

function AgentSection() {
  const s = settings.value;
  const stepsId = useId('set-steps');
  return (
    <div class="set-group">
      <div class="set-field">
        <div class="set-label">Default mode</div>
        <Segmented label="Default mode" wide value={s.mode} options={MODE_CHOICES} onChange={(mode: PermissionMode) => actions.setMode(mode)} />
        <p class="set-note">{MODE_HINTS[s.mode]}. You can switch at any time under the message box.</p>
      </div>
      <div class="set-field">
        <div class="set-range-head">
          <label class="set-label" for={stepsId}>
            Steps per turn
          </label>
          <output for={stepsId}>{s.maxSteps} steps</output>
        </div>
        <input
          id={stepsId}
          class="chat-range"
          type="range"
          min={STEPS_MIN}
          max={STEPS_MAX}
          step={5}
          value={s.maxSteps}
          aria-valuetext={`${s.maxSteps} steps`}
          onInput={(e) => actions.updateSettings({ maxSteps: clampSteps(Number(e.currentTarget.value)) })}
        />
        <p class="set-note">How many steps the agent may take for one message before it stops and asks whether to go on.</p>
      </div>
    </div>
  );
}

function AppearanceSection() {
  const s = settings.value;
  const fontId = useId('set-font');
  const wrapNote = useId('set-wrap');
  const thinkNote = useId('set-think');
  return (
    <div class="set-group">
      <div class="set-field">
        <div class="set-label">Theme</div>
        <Segmented label="Theme" wide value={s.theme} options={THEME_CHOICES} onChange={(theme) => actions.updateSettings({ theme })} />
        <p class="set-note">System follows the light or dark setting of this device.</p>
      </div>
      <div class="set-field">
        <div class="set-range-head">
          <label class="set-label" for={fontId}>
            Editor font size
          </label>
          <output for={fontId}>{s.editorFontSize} px</output>
        </div>
        <input
          id={fontId}
          class="chat-range"
          type="range"
          min={11}
          max={20}
          step={1}
          value={s.editorFontSize}
          aria-valuetext={`${s.editorFontSize} pixels`}
          onInput={(e) => actions.updateSettings({ editorFontSize: Math.min(20, Math.max(11, Math.round(Number(e.currentTarget.value)))) })}
        />
      </div>
      <div class="chat-row">
        <div class="chat-row-text">
          <div class="chat-row-title">Word wrap</div>
          <div class="chat-row-note" id={wrapNote}>
            Fold long lines in the editor instead of scrolling sideways.
          </div>
        </div>
        <Switch label="Word wrap" describedBy={wrapNote} checked={s.wordWrap} onChange={(wordWrap) => actions.updateSettings({ wordWrap })} />
      </div>
      <div class="chat-row">
        <div class="chat-row-text">
          <div class="chat-row-title">Show model thinking</div>
          <div class="chat-row-note" id={thinkNote}>
            Show the model's reasoning above its answer, folded, when the model shares it.
          </div>
        </div>
        <Switch label="Show model thinking" describedBy={thinkNote} checked={s.showReasoning} onChange={(showReasoning) => actions.updateSettings({ showReasoning })} />
      </div>
    </div>
  );
}

const FACTS = [
  'There is no account, no server of ours and no tracking.',
  'Your keys, your chats and the projects kept in the browser live in this browser only.',
  'Your code goes only to the model provider you choose.',
  'Free hosts may log prompts or use them for training. Do not put secrets in a project you open here.',
];

function PrivacySection() {
  const [asking, setAsking] = useState(false);
  const [erasing, track] = usePending();
  return (
    <>
      <div class="set-group">
        <ul class="set-plain">
          {FACTS.map((fact) => (
            <li key={fact}>
              <Icon name="check" size={15} />
              <span>{fact}</span>
            </li>
          ))}
        </ul>
      </div>
      <div class="set-group">
        <div class="set-danger">
          <h4>Erase everything</h4>
          <p>Deletes every saved key, every chat, your settings and every project kept in this browser. Folders on your computer are not touched.</p>
          <button type="button" class="btn danger" disabled={erasing} onClick={() => setAsking(true)}>
            {erasing ? <Spinner /> : <Icon name="trash" size={15} />}
            Erase everything
          </button>
        </div>
      </div>
      {asking ? (
        <ConfirmDialog
          title="Erase everything?"
          confirmLabel="Erase everything"
          danger
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            track(actions.eraseEverything());
          }}
        >
          <p>This deletes, from this browser:</p>
          <p>
            <strong>Every saved key.</strong> <strong>Every chat.</strong> <strong>Your settings.</strong> <strong>Every project kept in the browser.</strong>
          </p>
          <p>Folders on your computer and repositories on GitHub are not touched. This cannot be undone.</p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}

function AboutSection() {
  return (
    <div class="set-group">
      <div class="set-field">
        <p class="set-about-name">
          {APP_NAME}
          <small>Version {APP_VERSION}</small>
        </p>
        <p class="set-lead">{APP_TAGLINE}</p>
      </div>
      <div class="set-links">
        <a class="chat-link" href={APP_REPO} target="_blank" rel="noopener noreferrer">
          <Icon name="code" size={15} />
          Source code
          <Icon name="external" size={13} />
        </a>
        <a class="chat-link" href={FREE_APIS_URL} target="_blank" rel="noopener noreferrer">
          <Icon name="list" size={15} />
          The list of free AI APIs it draws on
          <Icon name="external" size={13} />
        </a>
      </div>
      <Credit />
      <p class="set-small">Not affiliated with Anthropic.</p>
    </div>
  );
}

function SectionBody({ id }: { id: SettingsSection }) {
  switch (id) {
    case 'models':
      return <ModelsSection />;
    case 'context':
      return (
        <div class="set-group">
          <ContextControls />
        </div>
      );
    case 'agent':
      return <AgentSection />;
    case 'appearance':
      return <AppearanceSection />;
    case 'privacy':
      return <PrivacySection />;
    case 'about':
      return <AboutSection />;
  }
}

export function SettingsDialog() {
  const narrow = useMedia('(max-width: 640px)');
  const chosen = settingsSection.value;
  // a phone starts on the list of sections; a wide screen starts on the first one
  const section = chosen ?? (narrow ? null : 'models');
  const tabs = useRef<HTMLDivElement>(null);

  const close = (): void => {
    ui.dialog.value = null;
    settingsSection.value = null;
    providerFilter.value = 'all';
  };
  const onTabKey = (e: KeyboardEvent, index: number): void => {
    const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? SECTIONS.length - 1 : step ? (index + step + SECTIONS.length) % SECTIONS.length : null;
    if (to === null) return;
    e.preventDefault();
    settingsSection.value = SECTIONS[to]!.id;
    queueMicrotask(() => tabs.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
  };
  const meta = SECTIONS.find((s) => s.id === section);

  return (
    <Dialog title="Settings" onClose={close} width={860} tall>
      {section === null || !meta ? (
        <nav class="set-menu" aria-label="Settings">
          {SECTIONS.map((s) => (
            <button type="button" key={s.id} class="set-menu-item" onClick={() => (settingsSection.value = s.id)}>
              <span class="set-menu-icon">
                <Icon name={s.icon} />
              </span>
              <span class="set-menu-text">
                <span class="set-menu-title">{s.label}</span>
                <br />
                <span class="set-menu-about">{s.about}</span>
              </span>
              <Icon name="chevron-right" size={16} />
            </button>
          ))}
        </nav>
      ) : (
        <div class="set-root">
          <div class="set-tabs" role="tablist" aria-label="Settings" aria-orientation="vertical" ref={tabs}>
            {SECTIONS.map((s, i) => (
              <button
                type="button"
                key={s.id}
                class="set-tab"
                role="tab"
                id={`set-tab-${s.id}`}
                aria-selected={s.id === section}
                aria-controls="set-panel"
                tabIndex={s.id === section ? 0 : -1}
                onClick={() => (settingsSection.value = s.id)}
                onKeyDown={(e) => onTabKey(e, i)}
              >
                <Icon name={s.icon} size={16} />
                {s.label}
              </button>
            ))}
          </div>
          <div class="set-panel" role="tabpanel" id="set-panel" aria-labelledby={narrow ? undefined : `set-tab-${section}`} aria-label={narrow ? meta.label : undefined}>
            <button type="button" class="set-back" onClick={() => (settingsSection.value = null)}>
              <Icon name="chevron-left" size={18} />
              Settings
            </button>
            <h3 class="set-h">{meta.label}</h3>
            <p class="set-lead">{meta.about}.</p>
            <SectionBody id={section} key={section} />
          </div>
        </div>
      )}
    </Dialog>
  );
}
