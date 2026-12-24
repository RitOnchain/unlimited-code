/**
 * Development only: mounts the chat panel and the settings screens against the demo state, without the app shell.
 * Nothing imports this file and it is not part of the build.
 *
 *   /src/ui/chat/harness.html?box=phone|desktop &theme=light &demo=ask|wait|stream|empty
 *     &dialog=models|settings|sessions|help|context &section=models|context|agent|appearance|privacy|about
 *     &extra=1 (every kind of tool card and Markdown)  &noroutes=1  &full=85 (context fill, percent)  &bar=0 (hide the buttons)
 */
import { render } from 'preact';
import type { TranscriptItem } from '../../contracts';
import { startDemo } from '../../state/demo';
import * as s from '../../state/store';
import { Toasts } from '../kit';
import '../theme.css';
import { ChatPanel } from './ChatPanel';
import { loadLanguage } from './highlight';
import { Markdown } from './Markdown';
import { renderMarkdown, sanitizeHtml } from './markdown';
import { ATTACK_HOSTS, HTML_ATTACKS, MARKDOWN_ATTACKS } from './markdownAttacks';
import { ModelPicker } from './ModelPicker';
import { contextOpen, providerFilter, settingsSection } from './state';
import type { ProviderFilterId, SettingsSection } from './state';
import { HelpDialog } from '../settings/HelpDialog';
import { SessionsDialog } from '../settings/SessionsDialog';
import { SettingsDialog } from '../settings/SettingsDialog';

const params = new URLSearchParams(location.search);
const box = params.get('box') ?? (matchMedia('(max-width: 899px)').matches ? 'phone' : 'desktop');

const LONG_OLD = Array.from({ length: 48 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n';
const LONG_NEW = LONG_OLD.replace('const line9 = 9;', 'const line9 = 90; // a much longer line than the others, to show that the code scrolls sideways inside the block and nowhere else').replace('const line40 = 40;\n', 'const line40 = 40;\nconst added = true;\n');

const EXTRA: TranscriptItem[] = [
  { kind: 'summary', id: 'x-sum', text: 'The user wants a **7-day forecast** with cards.\n\n- `src/view.js` draws the cards\n- `src/api.js` fetches the data' },
  { kind: 'user', id: 'x-u', text: 'Show me every kind of step, and a reply with all the Markdown you know.', time: 0 },
  { kind: 'tool', id: 'x-files', call: { id: 'x1', name: 'list_files', args: {} }, toolKind: 'read', title: 'List files in src', status: 'done', ms: 4, result: { content: '', display: { kind: 'files', paths: ['src/api.js', 'src/main.js', 'src/util/format.js', 'src/view.js'], note: '4 files' } } },
  { kind: 'tool', id: 'x-out', call: { id: 'x2', name: 'run', args: {} }, toolKind: 'exec', title: 'Run npm test', status: 'done', ms: 2300, result: { content: '', display: { kind: 'output', command: 'npm test -- --run src/api.test.js', output: '> tide@0.1.0 test\n> node tests/api.test.js\n\nok 1 forecast is a function\n', exitCode: 0 } } },
  { kind: 'tool', id: 'x-out2', call: { id: 'x3', name: 'run', args: {} }, toolKind: 'exec', title: 'Run node src/main.js', status: 'error', ms: 410, result: { content: '', isError: true, display: { kind: 'output', command: 'node src/main.js', output: "file:///src/main.js:4\nconst city = new URLSearchParams(location.search).get('city') ?? 'Pune';\n                                 ^\nReferenceError: location is not defined\n", exitCode: 1 } } },
  { kind: 'tool', id: 'x-todo', call: { id: 'x4', name: 'todo_write', args: {} }, toolKind: 'meta', title: 'Update the to-do list', status: 'done', ms: 1, result: { content: '', display: { kind: 'todos', todos: [{ text: 'Read how the page is built', status: 'done' }, { text: 'Draw one card per day', status: 'in_progress' }, { text: 'Check the page in the preview', status: 'pending' }] } } },
  { kind: 'tool', id: 'x-diff', call: { id: 'x5', name: 'edit_file', args: {} }, toolKind: 'write', title: 'Edit src/util/a-rather-long-folder-name/numbers.js', status: 'done', ms: 9, result: { content: '', display: { kind: 'diff', path: 'src/util/a-rather-long-folder-name/numbers.js', before: LONG_OLD, after: LONG_NEW } } },
  { kind: 'tool', id: 'x-new', call: { id: 'x6', name: 'write_file', args: {} }, toolKind: 'write', title: 'Create src/util/dates.js', status: 'done', ms: 5, result: { content: '', display: { kind: 'diff', path: 'src/util/dates.js', before: '', after: "export const day = (iso) => new Date(iso).toLocaleDateString('en', { weekday: 'short' });\n", created: true } } },
  { kind: 'tool', id: 'x-denied', call: { id: 'x7', name: 'delete_file', args: { path: 'tests/old.test.js' } }, toolKind: 'write', title: 'Delete tests/old.test.js', status: 'denied' },
  { kind: 'tool', id: 'x-run', call: { id: 'x8', name: 'check_page', args: {} }, toolKind: 'read', title: 'Check index.html', status: 'running' },
  { kind: 'notice', id: 'x-warn', level: 'warn', text: 'Groq is close to its daily limit. 40 requests are left today.' },
  { kind: 'notice', id: 'x-err', level: 'error', text: 'OpenRouter refused the key. Check it in Settings.' },
  {
    kind: 'assistant', id: 'x-md', reasoning: '', streaming: false, time: 0, route: { provider: 'groq', model: 'openai/gpt-oss-120b' },
    text: [
      '# Heading one', '## Heading two', '### Heading three',
      'A paragraph with **bold**, *italic*, ~~struck~~, `inline code`, a [link](https://example.com/docs) and a file name: `src/view.js:5`.',
      '> A quote, for something the docs say.',
      '1. First step\n2. Second step\n   - a nested point\n   - another\n3. Third step',
      '- [x] Done item\n- [ ] Open item',
      '```ts\ninterface Day { date: string; max: number }\n\nexport function hottest(days: Day[]): Day | undefined {\n  // the warmest day of the week, or nothing for an empty list\n  return days.reduce<Day | undefined>((best, d) => (!best || d.max > best.max ? d : best), undefined);\n}\n```',
      '```bash\nnpm install && npm run dev -- --port 5173\n```',
      '```python\ndef celsius(n: float) -> str:\n    return f"{round(n)}°C"  # rounded\n```',
      '```\nplain block with no language and a long line that has to scroll sideways inside its own box instead of the page\n```',
      '| File | What changed | Lines |\n|:--|:--|--:|\n| `src/view.js` | draws one card per day | 11 |\n| `src/api.js` | throws a clear error when the request fails | 4 |',
      '![a chart of the week](https://example.com/chart.png)',
      'Raw HTML stays text: <b onclick="alert(1)">not bold</b> <img src=x onerror=alert(1)>',
      '---', 'The end.',
    ].join('\n\n'),
  },
];

function wireRest(): void {
  const patch = (id: string, change: Partial<s.ProviderView>): void => void (s.providers.value = s.providers.value.map((p) => (p.def.id === id ? { ...p, ...change } : p)));
  const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
  s.wireActions({
    newSession: async () => {
      const id = `s${Date.now()}`;
      s.sessions.value = [{ id, title: 'New chat', updated: Date.now() }, ...s.sessions.value];
      s.sessionId.value = id;
      s.transcript.value = [];
      s.context.value = null;
      s.todos.value = [];
    },
    openSession: async (id) => {
      await wait(200);
      s.sessionId.value = id;
    },
    deleteSession: async (id) => void (s.sessions.value = s.sessions.value.filter((x) => x.id !== id)),
    rewind: async (id) => {
      const at = s.transcript.value.findIndex((x) => x.id === id);
      if (at >= 0) s.transcript.value = s.transcript.value.slice(0, at);
    },
    compact: async () => {
      await wait(600);
      if (s.context.value) s.context.value = { ...s.context.value, messages: 900, toolResults: 400, used: 4600, compactions: s.context.value.compactions + 1 };
      s.transcript.value = [{ kind: 'summary', id: `sum${Date.now()}`, text: 'The user wants a 7-day forecast with cards and an error message.' }, ...s.transcript.value.slice(-2)];
    },
    clearConversation: async () => {
      s.transcript.value = [];
      s.context.value = null;
      s.todos.value = [];
    },
    unpinFile: (path) => {
      const c = s.context.value;
      if (c) s.context.value = { ...c, pinnedFiles: c.pinnedFiles.filter((f) => f.path !== path), pinned: 0, used: c.used - c.pinned };
    },
    setKey: async (id) => {
      await wait(300);
      patch(id, { hasKey: true, ready: true });
    },
    clearKey: async (id) => patch(id, { hasKey: false, ready: false }),
    testProvider: async (id) => {
      await wait(700);
      const view = s.providers.value.find((p) => p.def.id === id);
      patch(id, { test: view?.ready ? { ok: true, text: 'Works. Answered in 0.6 s.', time: Date.now() } : { ok: false, text: 'No answer. Add a key first, then test again.', time: Date.now() } });
    },
    refreshModels: async () => wait(500),
    addCustomProvider: async (def) => {
      await wait(300);
      const id = `custom-${def.name.toLowerCase().replace(/\W+/g, '-')}`;
      s.providers.value = [...s.providers.value, { def: { id, name: def.name, baseUrl: def.baseUrl, auth: def.key ? 'bearer' : 'none', tier: 'custom', signup: 'none', browser: 'yes', discover: 'openai', models: [{ id: def.model, name: def.model, context: 0, tools: 'unknown', rank: 50 }] }, hasKey: Boolean(def.key), enabled: true, ready: true }];
    },
    removeCustomProvider: (id) => void (s.providers.value = s.providers.value.filter((p) => p.def.id !== id)),
    eraseEverything: async () => {
      await wait(400);
      s.transcript.value = [];
      s.sessions.value = [];
      s.ui.dialog.value = null;
      s.actions.toast('Everything was erased.');
    },
  });
}

function setUp(): void {
  startDemo();
  wireRest();
  if (params.get('touch') === '1') s.support.value = { ...s.support.value, touch: true };
  if (params.has('extra')) {
    s.transcript.value = [...s.transcript.value, ...EXTRA];
    for (const lang of ['ts', 'js', 'bash', 'python']) void loadLanguage(lang);
  }
  if (params.has('long')) {
    s.transcript.value = Array.from({ length: 12 }, () => s.transcript.value).flat().map((item, i) => ({ ...item, id: `${item.id}-${i}` }));
  }
  if (params.has('noroutes')) s.routes.value = [];
  if (params.has('many')) {
    const base = s.providers.value;
    s.providers.value = [...base, ...Array.from({ length: 70 }, (_, i) => ({ ...base[2 + (i % 4)]!, def: { ...base[2 + (i % 4)]!.def, id: `more-${i}`, name: `${base[2 + (i % 4)]!.def.name} ${i + 2}` } }))];
  }
  const full = Number(params.get('full'));
  if (full && s.context.value) {
    const budget = s.context.value.budget;
    const messages = Math.round((budget * full) / 100) - (s.context.value.used - s.context.value.messages);
    s.context.value = { ...s.context.value, messages, used: s.context.value.used - s.context.value.messages + messages };
  }
  if (params.has('pinned')) s.settings.value = { ...s.settings.value, pinned: 'groq::openai/gpt-oss-120b' };
  if (params.has('draft')) s.draft.value = params.get('draft') ?? '';
  const section = params.get('section') as SettingsSection | null;
  if (section) settingsSection.value = section;
  const filter = params.get('filter') as ProviderFilterId | null;
  if (filter) providerFilter.value = filter;
  const dialog = params.get('dialog');
  if (dialog === 'context') contextOpen.value = true;
  else if (dialog === 'models' || dialog === 'settings' || dialog === 'sessions' || dialog === 'help') s.ui.dialog.value = dialog;
}

function Dialogs() {
  switch (s.ui.dialog.value) {
    case 'models':
      return <ModelPicker />;
    case 'settings':
      return <SettingsDialog />;
    case 'sessions':
      return <SessionsDialog />;
    case 'help':
      return <HelpDialog />;
    default:
      return null;
  }
}

function Harness() {
  const phone = box === 'phone';
  const frame = { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', background: 'var(--bg)' } as const;
  const stand = { flex: 'none', display: 'flex', alignItems: 'center', padding: '0 12px', gap: '8px', color: 'var(--text-3)', fontSize: '12px', background: 'var(--bg-1)' } as const;
  return (
    <div style={frame}>
      <div style={{ ...stand, height: 'var(--topbar-h)', borderBottom: '1px solid var(--line)' }}>
        <span style={{ flex: 1 }}>top bar (stand-in)</span>
        {params.get('bar') === '0' ? null : (
          <>
            {(['models', 'settings', 'sessions', 'help'] as const).map((d) => (
              <button key={d} class="btn" style={{ minHeight: '28px', padding: '0 8px' }} onClick={() => (s.ui.dialog.value = d)}>
                {d}
              </button>
            ))}
          </>
        )}
      </div>
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        {phone ? null : <div style={{ flex: 1, display: 'grid', placeItems: 'center', color: 'var(--text-3)' }}>editor (stand-in)</div>}
        <div style={phone ? { flex: 1, minWidth: 0 } : { flex: 'none', width: '420px', borderLeft: '1px solid var(--line)' }}>
          <ChatPanel />
        </div>
      </div>
      {phone ? <div style={{ ...stand, height: 'calc(var(--tabbar-h) + var(--safe-b))', borderTop: '1px solid var(--line)' }}>tab bar (stand-in)</div> : null}
      <Dialogs />
      <Toasts />
    </div>
  );
}

/** For the real-browser check of the sanitizer: draws every attack with the real view and reports what ended up in the page. */
function checkMarkdown(): { working: boolean; problems: string[]; drawn: number } {
  const problems: string[] = [];
  const allowed = new Set(['P', 'BR', 'STRONG', 'EM', 'DEL', 'CODE', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'A', 'SPAN']);
  const inspect = (name: string, html: string): void => {
    const host = document.createElement('div');
    host.innerHTML = html;
    for (const el of host.querySelectorAll('*')) {
      if (!allowed.has(el.tagName)) problems.push(`${name}: <${el.tagName.toLowerCase()}>`);
      for (const attr of el.getAttributeNames()) {
        const value = el.getAttribute(attr) ?? '';
        const ok = attr === 'class' || (attr === 'href' && /^(?:https?:|mailto:)/i.test(value)) || (attr === 'target' && value === '_blank') || (attr === 'rel' && value === 'noopener noreferrer nofollow') || (attr === 'start' && /^\d+$/.test(value));
        if (!ok) problems.push(`${name}: ${attr}="${value}" on <${el.tagName.toLowerCase()}>`);
      }
    }
  };
  for (const attack of MARKDOWN_ATTACKS) inspect(attack.name, renderMarkdown(attack.md));
  for (const attack of HTML_ATTACKS) {
    const clean = sanitizeHtml(attack.html);
    if (clean === null) problems.push(`${attack.name}: the sanitizer is not working`);
    else inspect(attack.name, clean);
  }
  const stage = document.createElement('div');
  stage.id = 'md-stage';
  document.body.appendChild(stage);
  render(
    <div>
      {MARKDOWN_ATTACKS.map((attack) => (
        <Markdown key={attack.name} text={attack.md} />
      ))}
    </div>,
    stage,
  );
  return { working: sanitizeHtml('<p>x</p>') === '<p>x</p>', problems, drawn: stage.querySelectorAll('.chat-md').length };
}

setUp();
Object.assign(window, { __checkMarkdown: checkMarkdown, __attackHosts: ATTACK_HOSTS, __store: s });
render(<Harness />, document.getElementById('app')!);
