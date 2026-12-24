/**
 * Takes the two screens of the README picture: a laptop view after a finished turn, and a phone view at the
 * moment the agent asks before it writes. Run from web/ after `npm run build`:
 *
 *   node tests/e2e/readme-picture.mjs && python3 ../tools/readme-picture.py
 *
 * The app is the real build. The project is a small task board written for this picture, and the model replies
 * are scripted (tests/mock-llm.mjs, added in Settings as "Test server"), so the picture can be re-taken any time
 * and every label on it is true.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { SIZES, startAll } from './lib.mjs';

const OUT = fileURLToPath(new URL('./out/', import.meta.url));
mkdirSync(OUT, { recursive: true });

const FILES = {
  'index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Taskflow</title>
    <link rel="stylesheet" href="src/styles.css" />
  </head>
  <body>
    <header class="top">
      <div class="brand"><span class="mark"></span><h1>Taskflow</h1></div>
      <div class="toolbar">
        <button id="add" class="btn primary" type="button">New task</button>
      </div>
    </header>
    <main id="board" class="board"></main>
    <script type="module" src="src/main.ts"></script>
  </body>
</html>
`,
  'src/main.ts': `import { renderBoard } from './board';
import { addTask, getTasks, subscribe } from './store';

const board = document.querySelector<HTMLElement>('#board')!;
const add = document.querySelector<HTMLButtonElement>('#add')!;

subscribe(() => renderBoard(board, getTasks()));
add.addEventListener('click', () => addTask('Untitled task'));
renderBoard(board, getTasks());
`,
  'src/board.ts': `import type { Status, Task } from './store';

const COLUMNS: { status: Status; title: string }[] = [
  { status: 'todo', title: 'To do' },
  { status: 'doing', title: 'In progress' },
  { status: 'done', title: 'Done' },
];

export function renderBoard(root: HTMLElement, tasks: Task[]): void {
  root.replaceChildren(
    ...COLUMNS.map(({ status, title }) => {
      const items = tasks.filter((task) => task.status === status);
      const column = document.createElement('section');
      column.className = 'column';
      const head = document.createElement('h2');
      head.textContent = title;
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = String(items.length);
      head.append(count);
      column.append(head, ...items.map(card));
      return column;
    }),
  );
}

function card(task: Task): HTMLElement {
  const el = document.createElement('article');
  el.className = 'card';
  const title = document.createElement('p');
  title.textContent = task.title;
  const tag = document.createElement('span');
  tag.className = 'tag';
  tag.textContent = task.tag;
  el.append(title, tag);
  return el;
}
`,
  'src/store.ts': `export type Status = 'todo' | 'doing' | 'done';

export interface Task {
  id: number;
  title: string;
  status: Status;
  tag: string;
}

let tasks: Task[] = [
  { id: 1, title: 'Design the onboarding flow', status: 'todo', tag: 'Design' },
  { id: 2, title: 'Add rate limiting to the API', status: 'todo', tag: 'Backend' },
  { id: 3, title: 'Move billing to webhooks', status: 'doing', tag: 'Backend' },
  { id: 4, title: 'Ship the v2 dashboard', status: 'done', tag: 'Frontend' },
];

const listeners = new Set<() => void>();

export const getTasks = (): Task[] => tasks;

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function addTask(title: string): void {
  tasks = [...tasks, { id: tasks.length + 1, title, status: 'todo', tag: 'New' }];
  listeners.forEach((listener) => listener());
}
`,
  'src/styles.css': `:root {
  --page: #f4f1ea;
  --panel: #ffffff;
  --line: #e2dccf;
  --ink: #221f1b;
  --soft: #6b6459;
  --accent: #b5542d;
  font: 15px/1.5 system-ui, sans-serif;
}

:root[data-theme='dark'] {
  --page: #171513;
  --panel: #221f1c;
  --line: #37322c;
  --ink: #f1e9dc;
  --soft: #a59c8f;
  --accent: #e08a5f;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  background: var(--page);
  color: var(--ink);
}

.top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}

.mark {
  width: 22px;
  height: 22px;
  border-radius: 7px;
  background: var(--accent);
}

h1 {
  margin: 0;
  font-size: 18px;
  letter-spacing: -0.01em;
}

.toolbar {
  display: flex;
  gap: 8px;
}

.btn {
  height: 36px;
  padding: 0 14px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: transparent;
  color: var(--ink);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}

.btn.primary {
  border-color: transparent;
  background: var(--accent);
  color: #fff;
}

.board {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 16px;
  padding: 20px;
}

.column {
  display: grid;
  gap: 10px;
  align-content: start;
}

h2 {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 2px;
  color: var(--soft);
  font-size: 12px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.count {
  padding: 0 7px;
  border-radius: 999px;
  background: var(--line);
  color: var(--ink);
  font-size: 11px;
}

.card {
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel);
}

.card p {
  margin: 0 0 8px;
  font-weight: 600;
}

.tag {
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--accent);
  font-size: 12px;
  font-weight: 600;
}
`,
  'tests/store.test.ts': `import { expect, test } from 'vitest';
import { addTask, getTasks } from '../src/store';

test('a new task lands in "To do"', () => {
  const before = getTasks().length;
  addTask('Write the release notes');
  expect(getTasks()).toHaveLength(before + 1);
  expect(getTasks().at(-1)?.status).toBe('todo');
});
`,
  'package.json': `{
  "name": "taskflow",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "tsc --noEmit && vite build",
    "test": "vitest run"
  },
  "devDependencies": {
    "typescript": "^5.6.0",
    "vite": "^6.0.0",
    "vitest": "^2.1.0"
  }
}
`,
  'tsconfig.json': `{
  "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "bundler", "strict": true, "noEmit": true },
  "include": ["src", "tests"]
}
`,
  'README.md': `# Taskflow

A small task board: three columns, plain TypeScript, no framework.

    npm install
    npm run dev
`,
};

const THEME_TS = `type Theme = 'light' | 'dark';

const KEY = 'taskflow.theme';

function saved(): Theme | null {
  try {
    const value = localStorage.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null; // storage can be blocked; the toggle still works
  }
}

function apply(theme: Theme, button: HTMLButtonElement): void {
  document.documentElement.dataset.theme = theme;
  button.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
  button.setAttribute('aria-pressed', String(theme === 'dark'));
}

export function initTheme(button: HTMLButtonElement): void {
  let theme: Theme = saved() ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  apply(theme, button);
  button.addEventListener('click', () => {
    theme = theme === 'dark' ? 'light' : 'dark';
    apply(theme, button);
    try {
      localStorage.setItem(KEY, theme);
    } catch {
      // not saved this time
    }
  });
}
`;

const ASK = 'Add a dark mode toggle to the header and remember the choice';
const REPLIES = [
  { reasoning: 'Look at the page and its entry file first.', toolCalls: [{ name: 'read_file', arguments: { path: 'index.html' } }], usage: { input: 1900, output: 30 } },
  { toolCalls: [{ name: 'read_file', arguments: { path: 'src/main.ts' } }], usage: { input: 2300, output: 20 } },
  {
    reasoning: 'The styles already define a dark theme. The header needs the button.',
    toolCalls: [{ name: 'edit_file', arguments: { path: 'index.html', old_string: '<button id="add" class="btn primary" type="button">New task</button>', new_string: '<button id="add" class="btn primary" type="button">New task</button>\n        <button id="theme" class="btn" type="button" aria-pressed="false">Dark mode</button>' } }],
    usage: { input: 2600, output: 90 },
  },
  { toolCalls: [{ name: 'write_file', arguments: { path: 'src/theme.ts', content: THEME_TS } }], usage: { input: 2800, output: 260 } },
  { toolCalls: [{ name: 'edit_file', arguments: { path: 'src/main.ts', old_string: "import { addTask, getTasks, subscribe } from './store';", new_string: "import { addTask, getTasks, subscribe } from './store';\nimport { initTheme } from './theme';" } }], usage: { input: 3200, output: 60 } },
  { toolCalls: [{ name: 'edit_file', arguments: { path: 'src/main.ts', old_string: "add.addEventListener('click', () => addTask('Untitled task'));", new_string: "add.addEventListener('click', () => addTask('Untitled task'));\ninitTheme(document.querySelector<HTMLButtonElement>('#theme')!);" } }], usage: { input: 3400, output: 70 } },
  { toolCalls: [{ name: 'check_page', arguments: { path: 'index.html' } }], usage: { input: 3600, output: 20 } },
  {
    text: 'Done. The header has a **Dark mode** button now, and the choice is remembered.\n\n- `src/theme.ts` (new): applies the theme, follows the system setting on a first visit, saves the choice\n- `index.html`: the button, next to **New task**\n- `src/main.ts`: starts the toggle\n\nI loaded the page to check it: no errors.',
    usage: { input: 3800, output: 90 },
  },
];

const zipPath = `${OUT}Taskflow.zip`;
writeFileSync(zipPath, zipSync(Object.fromEntries(Object.entries(FILES).map(([path, text]) => [path, strToU8(text)]))));

const all = await startAll();

async function ownEndpoint(page) {
  await page.locator('button[aria-label="Settings"]').first().click();
  const section = page.locator('[role="dialog"] button:has-text("Models and keys")');
  if (await section.count()) await section.first().click();
  const dialog = page.locator('[role="dialog"]');
  await dialog.locator('input[placeholder="My server"]').fill('Test server');
  await dialog.locator('input[type="url"]').fill(all.mock.url);
  await dialog.locator('input[placeholder="qwen3-coder"]').fill('mock/script');
  await dialog.locator('button:has-text("Add endpoint")').click();
  await page.waitForTimeout(500);
  for (let i = 0; i < 3 && (await page.locator('[role="dialog"]').count()); i++) await page.keyboard.press('Escape');
}

async function openProject(page) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('button:has-text("Choose .zip")').click()]);
  await chooser.setFiles(zipPath);
  await page.waitForSelector('.chat-composer-input');
  await page.waitForTimeout(600);
  await page.locator('button.chat-model').click();
  await page.locator('[role="option"]:has-text("mock/script")').first().click();
  await page.waitForTimeout(300);
}

try {
  {
    all.mock.script(REPLIES);
    const visitor = await all.visitor('desktop', { viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2 });
    const page = visitor.page;
    await page.goto(all.site.url);
    await ownEndpoint(page);
    await openProject(page);
    await page.locator('.chat-seg-item:has-text("Auto")').click();
    await page.locator('.chat-composer-input').fill(ASK);
    await page.locator('button[aria-label="Send"]').click();
    await page.waitForSelector('text=no errors', { timeout: 30000 });
    await page.keyboard.press('Control+p');
    await page.keyboard.type('theme.ts');
    await page.waitForTimeout(400);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.cm-content');
    await page.locator('button[aria-label*="review" i]').first().click();
    const run = page.locator('button:has-text("Run preview")').first();
    if (await run.count()) await run.click();
    await page.waitForTimeout(5000);
    await page.screenshot({ path: `${OUT}desktop.png` });
    await visitor.context.close();
  }
  {
    all.mock.reset();
    all.mock.script(REPLIES);
    const visitor = await all.visitor('phone', { deviceScaleFactor: 3 });
    const page = visitor.page;
    await page.goto(all.site.url);
    await ownEndpoint(page);
    await openProject(page);
    await page.locator('.chat-composer-input').fill(ASK);
    await page.locator('button[aria-label="Send"]').click();
    await page.waitForSelector('button:has-text("Allow")', { timeout: 30000 });
    await page.waitForTimeout(4500);
    await page.screenshot({ path: `${OUT}phone.png` });
    await visitor.context.close();
  }
  console.log(`Saved ${OUT}desktop.png and ${OUT}phone.png`);
} finally {
  await all.close();
}
