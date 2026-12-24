/** The starter projects of "New project". Small, honest files that work as they are. */
import { APP_NAME, type WsPath } from '../contracts';
import { cleanName } from './common';

export type TemplateId = 'blank' | 'web' | 'node' | 'python';

export interface TemplateInfo {
  id: TemplateId;
  name: string;
  description: string;
}

export const TEMPLATES: readonly TemplateInfo[] = [
  { id: 'blank', name: 'Blank', description: 'An empty project with a README.' },
  { id: 'web', name: 'Web page', description: 'HTML, CSS and JavaScript. Shows in the preview.' },
  { id: 'node', name: 'JavaScript', description: 'A script with a package.json. Runs in the sandbox.' },
  { id: 'python', name: 'Python', description: 'A script to edit here and run on your computer.' },
];

/** Text that is safe between HTML tags and inside a double-quoted attribute. */
function html(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A package name npm accepts: lower case, digits and dashes. */
function packageName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'my-project' : slug.slice(0, 60);
}

function blank(title: string): Record<WsPath, string> {
  return {
    'README.md': `# ${title}

This project is empty. Ask the agent to build something, or add files yourself.
`,
  };
}

function web(title: string): Record<WsPath, string> {
  return {
    'index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${html(title)}</title>
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <main class="card">
      <h1>${html(title)}</h1>
      <p>This page is three files: <code>index.html</code>, <code>style.css</code> and <code>script.js</code>. Change them and the preview follows.</p>
      <div class="actions">
        <button id="count" type="button">Pressed 0 times</button>
      </div>
      <p class="hint" id="time"></p>
    </main>
    <script src="script.js"></script>
  </body>
</html>
`,
    'style.css': `:root {
  color-scheme: light dark;
  --page: #f6f1e9;
  --card: #fffdf9;
  --ink: #26221d;
  --soft: #6f675c;
  --accent: #b5542d;
}

@media (prefers-color-scheme: dark) {
  :root {
    --page: #1a1816;
    --card: #24211e;
    --ink: #f1e9dc;
    --soft: #a89f92;
    --accent: #e08a5f;
  }
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 1.5rem;
  background: var(--page);
  color: var(--ink);
  font: 1rem/1.6 system-ui, sans-serif;
}

.card {
  width: min(100%, 32rem);
  padding: 2rem;
  border-radius: 1rem;
  background: var(--card);
  box-shadow: 0 1px 2px rgb(0 0 0 / 8%), 0 12px 32px rgb(0 0 0 / 10%);
}

h1 {
  margin: 0 0 0.5rem;
  font-size: clamp(1.6rem, 6vw, 2.2rem);
  line-height: 1.2;
}

code {
  padding: 0.1em 0.35em;
  border-radius: 0.3em;
  background: rgb(127 127 127 / 16%);
  font-size: 0.9em;
}

/* Buttons sit in a row with even gaps, and wrap neatly on a narrow screen. */
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-top: 1.5rem;
}

button {
  min-height: 44px;
  padding: 0.6rem 1.25rem;
  border: 1px solid transparent;
  border-radius: 0.7rem;
  background: var(--accent);
  color: #fff;
  font: inherit;
  font-weight: 600;
  letter-spacing: 0.01em;
  cursor: pointer;
  box-shadow: 0 1px 2px rgb(0 0 0 / 18%);
  transition: filter 0.15s, transform 0.05s, box-shadow 0.15s;
}

button:hover {
  filter: brightness(1.08);
  box-shadow: 0 2px 8px rgb(0 0 0 / 22%);
}

button:focus-visible {
  outline: 2px solid var(--ink);
  outline-offset: 2px;
}

button:active {
  transform: translateY(1px);
}

/* The first button is the main one; any other is quieter. */
.actions button + button {
  background: transparent;
  border-color: color-mix(in srgb, var(--ink) 28%, transparent);
  color: var(--ink);
  box-shadow: none;
}

.hint {
  margin: 1rem 0 0;
  color: var(--soft);
  font-size: 0.9rem;
}
`,
    'script.js': `const button = document.getElementById('count');
const time = document.getElementById('time');
let presses = 0;

button.addEventListener('click', () => {
  presses += 1;
  button.textContent = presses === 1 ? 'Pressed 1 time' : 'Pressed ' + presses + ' times';
  console.log('The button was pressed. Total:', presses);
});

function showTime() {
  time.textContent = 'Loaded at ' + new Date().toLocaleTimeString() + '.';
}

showTime();
console.log('script.js is running.');
`,
  };
}

function node(title: string): Record<WsPath, string> {
  const pkg = {
    name: packageName(title),
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: { start: 'node src/index.js' },
  };
  return {
    'package.json': `${JSON.stringify(pkg, null, 2)}\n`,
    'src/index.js': `// Run this file from the agent, or with "npm start" on your computer.
import { describe } from './numbers.js';

const numbers = [3, 8, 15, 4, 23];

console.log('Numbers:', numbers.join(', '));
console.log(describe(numbers));
`,
    'src/numbers.js': `/** Says a few things about a list of numbers, in one sentence. */
export function describe(numbers) {
  if (numbers.length === 0) return 'The list is empty.';
  const total = numbers.reduce((sum, n) => sum + n, 0);
  const largest = Math.max(...numbers);
  const average = total / numbers.length;
  return 'Total ' + total + ', largest ' + largest + ', average ' + average.toFixed(1) + '.';
}
`,
    'README.md': `# ${title}

A small JavaScript project that uses ES modules.

- \`src/index.js\` is where it starts.
- \`src/numbers.js\` holds a function it imports.

${APP_NAME} can run \`src/index.js\` in its sandbox and show what it prints. The sandbox is a browser, so Node.js modules such as \`fs\` are not there. On your computer, run \`npm start\`.
`,
  };
}

function python(title: string): Record<WsPath, string> {
  return {
    'main.py': `"""A small script to start from."""


def describe(numbers: list[float]) -> str:
    """Says a few things about a list of numbers, in one sentence."""
    if not numbers:
        return "The list is empty."
    total = sum(numbers)
    return f"Total {total}, largest {max(numbers)}, average {total / len(numbers):.1f}."


def main() -> None:
    numbers = [3, 8, 15, 4, 23]
    print("Numbers:", ", ".join(str(n) for n in numbers))
    print(describe(numbers))


if __name__ == "__main__":
    main()
`,
    'README.md': `# ${title}

A small Python project.

${APP_NAME} can read and edit these files, but a browser cannot run Python. To run the script, use Python 3.9 or newer on your computer:

\`\`\`
python main.py
\`\`\`

If you start ${APP_NAME} with its self-host bridge, the agent can run that command for you.
`,
  };
}

/** The files of a starter project. An unknown id gives the blank one. */
export function templateFiles(id: string, projectName: string): Record<WsPath, string> {
  const title = cleanName(projectName, 'My project');
  switch (id) {
    case 'web':
      return web(title);
    case 'node':
      return node(title);
    case 'python':
      return python(title);
    default:
      return blank(title);
  }
}
