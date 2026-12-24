/**
 * Demo state for building and looking at the UI without the real modules.
 * Development only: main.tsx loads it when the address has ?demo, and only in a dev build.
 * Nothing here ships in the product, and nothing here is shown to a real visitor.
 *
 *   ?demo            a project is open, a conversation is under way
 *   ?demo=welcome    the first screen, nothing open
 *   ?demo=ask        the agent is asking for permission
 *   ?demo=wait       every route is resting, a countdown is shown
 *   ?demo=empty      a project is open, no conversation yet
 */
import type { ContextReport, FileEntry, ProviderDef, RouteInfo, TranscriptItem } from '../contracts';
import * as s from './store';

const FILES: Record<string, string> = {
  'README.md': '# Tide\n\nA tiny weather page.\n\n## Run\n\nOpen `index.html`.\n',
  'index.html':
    '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <title>Tide</title>\n    <link rel="stylesheet" href="styles/main.css" />\n  </head>\n  <body>\n    <main id="app"></main>\n    <script type="module" src="src/main.js"></script>\n  </body>\n</html>\n',
  'styles/main.css': ':root {\n  --ink: #1f1e1d;\n}\nbody {\n  margin: 0;\n  font-family: system-ui;\n  color: var(--ink);\n}\n',
  'src/main.js': "import { forecast } from './api.js';\nimport { render } from './view.js';\n\nconst city = new URLSearchParams(location.search).get('city') ?? 'Pune';\nrender(await forecast(city));\n",
  'src/api.js':
    "const BASE = 'https://api.open-meteo.com/v1/forecast';\n\nexport async function forecast(city) {\n  const place = await locate(city);\n  const res = await fetch(`${BASE}?latitude=${place.lat}&longitude=${place.lon}&daily=temperature_2m_max`);\n  if (!res.ok) throw new Error('forecast failed');\n  return res.json();\n}\n\nasync function locate(city) {\n  return { lat: 18.52, lon: 73.86, city };\n}\n",
  'src/view.js': "export function render(data) {\n  const el = document.getElementById('app');\n  el.textContent = JSON.stringify(data.daily, null, 2);\n}\n",
  'src/util/format.js': 'export const celsius = (n) => `${Math.round(n)}°C`;\n',
  'tests/api.test.js': "import { forecast } from '../src/api.js';\n\nconsole.assert(typeof forecast === 'function');\n",
  'package.json': '{\n  "name": "tide",\n  "version": "0.1.0",\n  "type": "module"\n}\n',
  '.gitignore': 'node_modules/\ndist/\n',
};

const entries = (): FileEntry[] =>
  Object.keys(FILES)
    .sort()
    .map((path) => ({ path, kind: 'file' as const, size: FILES[path]!.length, mtime: 1798092033000 }));

const provider = (p: Partial<ProviderDef> & { id: string; name: string }): ProviderDef => ({
  baseUrl: `https://${p.id}.example/v1`,
  auth: 'bearer',
  tier: 'permanent',
  signup: 'email',
  browser: 'yes',
  discover: 'openai',
  models: [],
  ...p,
});

const ROUTES: RouteInfo[] = [
  { key: 'kilo-ai-gateway::kilo-auto/free', provider: 'kilo-ai-gateway', model: 'kilo-auto/free', providerName: 'Kilo AI Gateway', modelName: 'Auto Free', rank: 78, context: 256000, maxOutput: 32768, tools: 'native', limits: { rph: 200 }, ready: true, trains: true },
  { key: 'kilo-ai-gateway::recursive/flint-v1.1:free', provider: 'kilo-ai-gateway', model: 'recursive/flint-v1.1:free', providerName: 'Kilo AI Gateway', modelName: 'Recursive: Flint 1.1 (free)', rank: 76, context: 262144, maxOutput: 235929, tools: 'native', limits: { rph: 200 }, ready: true, trains: true },
  { key: 'kilo-ai-gateway::nvidia/nemotron-3-ultra-550b-a55b:free', provider: 'kilo-ai-gateway', model: 'nvidia/nemotron-3-ultra-550b-a55b:free', providerName: 'Kilo AI Gateway', modelName: 'NVIDIA: Nemotron 3 Ultra (free)', rank: 72, context: 1000000, maxOutput: 65536, tools: 'native', limits: { rph: 200 }, ready: true, trains: true },
  { key: 'groq::openai/gpt-oss-120b', provider: 'groq', model: 'openai/gpt-oss-120b', providerName: 'Groq', modelName: 'GPT-OSS 120B', rank: 68, context: 131072, maxOutput: 32768, tools: 'native', limits: { rpm: 30, rpd: 1000, tpm: 8000 }, ready: true, trains: false },
];

const TRANSCRIPT: TranscriptItem[] = [
  { kind: 'user', id: 'u1', text: 'The page shows raw JSON. Make it a proper 7-day forecast with cards, and handle a failed request.', time: 1798092000000 },
  { kind: 'assistant', id: 'a1', text: "I'll look at how the page is put together first.", reasoning: 'The user wants cards and error handling. Read main.js, api.js and view.js before changing anything.', route: ROUTES[0], streaming: false, time: 1798092001000 },
  { kind: 'tool', id: 't1', call: { id: 'c1', name: 'read_file', args: { path: 'src/view.js' } }, toolKind: 'read', title: 'Read src/view.js', status: 'done', ms: 12, result: { content: '…', display: { kind: 'text', text: FILES['src/view.js']! } } },
  { kind: 'tool', id: 't2', call: { id: 'c2', name: 'grep', args: { query: 'render(' } }, toolKind: 'read', title: 'Search for "render("', status: 'done', ms: 30, result: { content: '…', display: { kind: 'matches', matches: [{ path: 'src/main.js', line: 5, text: 'render(await forecast(city));' }, { path: 'src/view.js', line: 1, text: 'export function render(data) {' }] } } },
  { kind: 'notice', id: 'n1', level: 'info', text: 'Kilo AI Gateway is rate-limited for 40 s. Switched to Groq: GPT-OSS 120B.' },
  {
    kind: 'tool', id: 't3', call: { id: 'c3', name: 'edit_file', args: { path: 'src/view.js' } }, toolKind: 'write', title: 'Edit src/view.js', status: 'done', ms: 8,
    result: {
      content: '…',
      display: {
        kind: 'diff', path: 'src/view.js', before: FILES['src/view.js']!,
        after: "import { celsius } from './util/format.js';\n\nexport function render(data) {\n  const el = document.getElementById('app');\n  el.replaceChildren(...data.daily.time.map((day, i) => card(day, data.daily.temperature_2m_max[i])));\n}\n\nfunction card(day, max) {\n  const node = document.createElement('article');\n  node.className = 'card';\n  node.textContent = `${day}: ${celsius(max)}`;\n  return node;\n}\n",
      },
    },
  },
  { kind: 'tool', id: 't4', call: { id: 'c4', name: 'check_page', args: { path: 'index.html' } }, toolKind: 'read', title: 'Check index.html', status: 'error', ms: 1600, result: { content: '…', isError: true, display: { kind: 'text', text: 'error  Uncaught TypeError: Cannot read properties of undefined (reading \'time\')\n       at render (src/view.js:5)' } } },
  {
    kind: 'assistant', id: 'a2', route: ROUTES[3], streaming: false, time: 1798092060000, reasoning: '',
    text: "The page now draws one card per day. Two things changed:\n\n1. `src/view.js` builds a card for each day instead of printing JSON.\n2. `src/api.js` now throws a clear error when the request fails, and `main.js` shows it on the page.\n\n```js\ntry {\n  render(await forecast(city));\n} catch (err) {\n  showError(err.message);\n}\n```\n\n| File | Change |\n|---|---|\n| `src/view.js` | cards |\n| `src/main.js` | error message |\n\nOpen the preview to see it.",
  },
];

const CONTEXT: ContextReport = {
  budget: 60000, window: 256000, system: 620, tools: 1480, notes: 310, pinned: 890, messages: 5240, toolResults: 12800, used: 21340, compactions: 1,
  pinnedFiles: [{ path: 'src/api.js', tokens: 890 }],
};

export function startDemo(): void {
  const mode = new URLSearchParams(location.search).get('demo') ?? '';
  document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') ?? 'dark';
  s.support.value = { localFolders: 'showDirectoryPicker' in window, touch: matchMedia('(pointer: coarse)').matches };
  s.recents.value = [
    { id: 'r1', name: 'tide', kind: 'browser', opened: 1798090000000 },
    { id: 'r2', name: 'RitOnchain/awesome-free-ai-apis', kind: 'github', opened: 1798000000000, detail: 'main' },
    { id: 'r3', name: 'quants.md', kind: 'local', opened: 1797900000000 },
  ];
  s.providers.value = [
    { def: provider({ id: 'kilo-ai-gateway', name: 'Kilo AI Gateway', tier: 'keyless', auth: 'optional', signup: 'none', limitsText: '200 requests an hour per IP on free models, no account needed', trains: true, keyUrl: 'https://kilo.ai/gateway' }), hasKey: false, enabled: true, ready: true, usage: { provider: 'kilo-ai-gateway', minute: 2, hour: 37, day: 112, tokensDay: 412000, cooldownMs: 0 } },
    { def: provider({ id: 'groq', name: 'Groq', limitsText: '30 RPM; 8K TPM on most chat models · 1,000 requests/day', limits: { rpm: 30, rpd: 1000, tpm: 8000 }, keyUrl: 'https://console.groq.com/keys' }), hasKey: true, enabled: true, ready: true, usage: { provider: 'groq', minute: 30, hour: 64, day: 220, tokensDay: 98000, cooldownMs: 38000, lastError: 'rate_short' }, test: { ok: true, text: 'Works. Answered in 0.6 s with openai/gpt-oss-120b.', time: 1798092000000 } },
    { def: provider({ id: 'google-ai-studio', name: 'Google AI Studio', limitsText: 'Varies by model', keyUrl: 'https://aistudio.google.com/apikey' }), hasKey: false, enabled: true, ready: false },
    { def: provider({ id: 'openrouter', name: 'OpenRouter', tier: 'renewable', limitsText: '20 requests/minute · 50 requests/day', keyUrl: 'https://openrouter.ai/keys' }), hasKey: false, enabled: true, ready: false },
    { def: provider({ id: 'nvidia-nim', name: 'NVIDIA NIM', signup: 'phone', browser: 'no', limitsText: '~40 RPM' }), hasKey: false, enabled: true, ready: false },
    { def: provider({ id: 'ollama', name: 'Ollama (on this computer)', tier: 'local', auth: 'none', signup: 'none', baseUrl: 'http://localhost:11434/v1', discover: 'ollama' }), hasKey: false, enabled: true, ready: false },
  ];
  s.routes.value = ROUTES;
  s.sessions.value = [
    { id: 's1', title: 'Make the forecast page', updated: 1798092060000 },
    { id: 's2', title: 'Why is the build slow?', updated: 1798000000000 },
  ];

  s.wireActions({
    toast: (text, level = 'info') => {
      const id = Math.random().toString(36).slice(2);
      s.ui.toasts.value = [...s.ui.toasts.value, { id, level, text }];
      setTimeout(() => (s.ui.toasts.value = s.ui.toasts.value.filter((t) => t.id !== id)), 4000);
    },
    dismissToast: (id) => (s.ui.toasts.value = s.ui.toasts.value.filter((t) => t.id !== id)),
    updateSettings: (patch) => {
      s.settings.value = { ...s.settings.value, ...patch };
      if (patch.theme) document.documentElement.dataset.theme = patch.theme === 'system' ? 'dark' : patch.theme;
    },
    openFile: async (path, line) => {
      if (!s.tabs.value.some((t) => t.path === path)) {
        const text = FILES[path] ?? '';
        s.tabs.value = [...s.tabs.value, { path, content: text, saved: text, readOnly: false, revision: 0 }];
      }
      s.activePath.value = path;
      s.ui.pane.value = 'editor';
      if (line) s.reveal.value = { path, line };
    },
    closeTab: (path) => {
      s.tabs.value = s.tabs.value.filter((t) => t.path !== path);
      if (s.activePath.value === path) s.activePath.value = s.tabs.value.at(-1)?.path ?? null;
    },
    editTab: (path, content) => (s.tabs.value = s.tabs.value.map((t) => (t.path === path ? { ...t, content } : t))),
    saveTab: async (path) => {
      s.tabs.value = s.tabs.value.map((t) => (t.path === path ? { ...t, saved: t.content } : t));
    },
    setMode: (mode) => (s.settings.value = { ...s.settings.value, mode }),
    setModel: (key) => (s.settings.value = { ...s.settings.value, pinned: key }),
    stop: () => (s.agentStatus.value = 'idle'),
    resolvePermission: () => {
      s.permission.value = null;
      s.agentStatus.value = 'idle';
    },
    send: async (text) => {
      s.transcript.value = [...s.transcript.value, { kind: 'user', id: `u${Date.now()}`, text, time: Date.now() }];
      s.actions.toast('This is the UI demo. The real agent is not connected here.');
    },
    search: async (query) => {
      const matches = Object.entries(FILES).flatMap(([path, text]) =>
        text.split('\n').flatMap((line, i) => (query && line.toLowerCase().includes(query.toLowerCase()) ? [{ path, line: i + 1, text: line.trim() }] : [])),
      );
      s.searchResults.value = { query, matches, truncated: false, busy: false };
    },
    runPreview: async (entry = 'index.html') => {
      s.preview.value = { entry, version: (s.preview.value?.version ?? 0) + 1, warnings: [], token: 'demo', html: '<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;padding:24px;background:#fff;color:#1f1e1d"><h1>Tide</h1><p>Preview of the demo project.</p></body>' };
      s.ui.previewOpen.value = true;
      s.ui.pane.value = 'preview';
    },
    closePreview: () => {
      s.preview.value = null;
      s.ui.previewOpen.value = false;
    },
    clearConsole: () => (s.consoleLogs.value = []),
    previewMessage: () => {},
    closeWorkspace: async () => {
      s.workspace.value = null;
    },
    pinFile: async () => {},
    unpinFile: () => {},
    refreshFiles: async () => {},
    setProviderEnabled: (id, on) => (s.providers.value = s.providers.value.map((p) => (p.def.id === id ? { ...p, enabled: on } : p))),
  });

  if (mode === 'welcome') return;

  s.workspace.value = { id: 'demo', name: 'tide', kind: 'browser', caps: { write: true, shell: false, watch: false } };
  s.files.value = entries();
  s.sessionId.value = 's1';
  if (mode === 'empty') return;

  s.transcript.value = TRANSCRIPT;
  s.route.value = ROUTES[3]!;
  s.context.value = CONTEXT;
  s.todos.value = [
    { text: 'Read how the page is built', status: 'done' },
    { text: 'Draw one card per day', status: 'done' },
    { text: 'Show a message when the request fails', status: 'in_progress' },
    { text: 'Check the page in the preview', status: 'pending' },
  ];
  s.changes.value = [
    { path: 'src/view.js', status: 'modified', added: 11, removed: 2, before: FILES['src/view.js']! },
    { path: 'src/util/dates.js', status: 'added', added: 6, removed: 0, before: null },
    { path: 'tests/old.test.js', status: 'deleted', added: 0, removed: 14, before: 'old' },
  ];
  s.consoleLogs.value = [
    { level: 'log', text: 'forecast for Pune', time: 1798092050000 },
    { level: 'error', text: "Uncaught TypeError: Cannot read properties of undefined (reading 'time')", time: 1798092051000 },
  ];
  void s.actions.openFile('src/view.js');
  void s.actions.openFile('src/api.js');
  s.ui.pane.value = 'chat';

  if (mode === 'ask') {
    s.agentStatus.value = 'asking';
    s.permission.value = {
      id: 'p1', kind: 'write', title: 'Edit src/api.js', call: { id: 'c9', name: 'edit_file', args: { path: 'src/api.js' } },
      preview: { kind: 'diff', path: 'src/api.js', before: FILES['src/api.js']!, after: FILES['src/api.js']!.replace("throw new Error('forecast failed')", "throw new Error(`The forecast service answered ${res.status}. Try again in a minute.`)") },
    };
  }
  if (mode === 'wait') {
    s.agentStatus.value = 'waiting';
    s.waiting.value = { untilMs: Date.now() + 42000, reason: 'Every free model is resting. Kilo AI Gateway is back first.' };
  }
  if (mode === 'stream') {
    s.agentStatus.value = 'streaming';
    s.transcript.value = [...TRANSCRIPT, { kind: 'assistant', id: 'a3', text: 'Adding the error message now', reasoning: 'Next: wrap the call in try/catch.', route: ROUTES[0], streaming: true, time: Date.now() }];
  }
}
