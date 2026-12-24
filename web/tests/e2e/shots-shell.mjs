/**
 * Screenshots and checks of the app shell and the editor against the demo state.
 *
 *   npx vite --port 5181 --strictPort          (in another terminal, from web/)
 *   PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers node tests/e2e/shots-shell.mjs [filter ...]
 *
 * Every scene is drawn at the sizes below, in dark and in light, and saved to /tmp/uc-shots/shell/.
 * A filter keeps the shots whose name contains every word given, e.g. `welcome 390 dark`.
 * The run fails on any console error or page error, on sideways scrolling, and on touch targets under 44 px
 * on the phone sizes. Requests to anything but 127.0.0.1 are blocked.
 */
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const BASE = process.env.UC_BASE ?? 'http://127.0.0.1:5181/';
const OUT = process.env.UC_SHOTS ?? '/tmp/uc-shots/shell';
const filter = process.argv.slice(2);
mkdirSync(OUT, { recursive: true });

const SIZES = {
  390: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  320: { viewport: { width: 320, height: 568 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  768: { viewport: { width: 768, height: 1024 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  1280: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
  1440: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
};
const PHONES = ['390', '320', '768'];
const DESKTOPS = ['1280', '1440'];
const ALL = [...PHONES, ...DESKTOPS];

const tab = (page, name) => page.locator(`.shell-tabbar [role="tab"]:has-text("${name}")`).click();
const sideTab = (page, name) => page.locator(`.shell-side-tabs [role="tab"]:has-text("${name}")`).click();
const phone = (page) => page.viewportSize().width < 900;
const settle = (page, ms = 250) => page.waitForTimeout(ms);

/** name, demo mode, sizes, and what to do before the picture is taken */
const SCENES = [
  { name: 'welcome', demo: 'welcome', sizes: ALL },
  { name: 'welcome-new-project', demo: 'welcome', sizes: ['390', '320', '1440'], go: async (page) => page.locator('.shell-way:has-text("Start a new project")').click() },
  { name: 'welcome-github', demo: 'welcome', sizes: ['390', '320', '1440'], go: async (page) => page.locator('.shell-way:has-text("Import from GitHub")').click() },
  { name: 'home', demo: '', sizes: ALL },
  { name: 'empty-project', demo: 'empty', sizes: ['390', '1440'], go: async (page) => { if (phone(page)) await tab(page, 'Editor'); } },
  { name: 'files', demo: '', sizes: PHONES, go: async (page) => tab(page, 'Files') },
  { name: 'files-menu', demo: '', sizes: ['390', '320', '1440'], go: async (page) => {
      if (phone(page)) await tab(page, 'Files');
      const row = page.locator('.tree-row:has-text("view.js")');
      if (!phone(page)) await row.hover();
      await row.locator('.menu-trigger').click();
    } },
  { name: 'editor', demo: '', sizes: PHONES, go: async (page) => { await tab(page, 'Editor'); await page.waitForSelector('.cm-content'); } },
  { name: 'editor-typing', demo: '', sizes: ['390', '1440'], go: async (page) => {
      if (phone(page)) await tab(page, 'Editor');
      await page.waitForSelector('.cm-content');
      await page.locator('.cm-content').click();
      await page.keyboard.type('// edited\n');
    } },
  { name: 'search', demo: '', sizes: ['390', '320', '1440'], go: async (page) => {
      if (phone(page)) await tab(page, 'Files');
      await sideTab(page, 'Search');
      await page.locator('.shell-search-field input').fill('render');
      await page.waitForSelector('.shell-result-line');
    } },
  { name: 'changes', demo: '', sizes: ['390', '320'], go: async (page) => { await tab(page, 'Files'); await sideTab(page, 'Changes'); } },
  { name: 'diff', demo: '', sizes: ['390', '320', '768', '1440'], go: async (page) => {
      // the demo's changed file has the same text before and after, so make a real difference first
      if (phone(page)) await tab(page, 'Editor');
      await page.locator('.ed-tab:has-text("view.js")').click();
      await page.waitForSelector('.cm-content');
      await page.locator('.cm-line').nth(2).click();
      await page.keyboard.press('End');
      await page.keyboard.type('\nel.dataset.ready = "yes";');
      if (phone(page)) await tab(page, 'Files');
      await sideTab(page, 'Changes');
      await page.locator('.shell-change-open').first().click();
      await page.waitForSelector('.ed-diff .cm-changedLine');
    } },
  { name: 'preview', demo: '', sizes: ['390', '320', '1440'], go: async (page) => {
      if (phone(page)) await tab(page, 'Preview');
      else await page.locator('.shell-top [aria-label="Show the preview"]').click();
      const run = page.locator('.pv-stage button:has-text("Run preview")');
      if (await run.count()) await run.click();
      await page.waitForSelector('.pv-frame');
      await page.locator('.pv-console-toggle').click();
      await settle(page, 500);
    } },
  { name: 'preview-empty', demo: 'empty', sizes: ['390'], go: async (page) => tab(page, 'Preview') },
  { name: 'palette', demo: '', sizes: ['390', '1440'], go: async (page) => {
      await page.keyboard.press('Control+p');
      await page.waitForSelector('.shell-pal');
      await page.locator('.shell-pal input').fill('vi');
    } },
  { name: 'project-menu', demo: '', sizes: ['320', '1440'], go: async (page) => page.locator('.shell-project .menu-trigger').click() },
  { name: 'waiting', demo: 'wait', sizes: ['1440'] },
  { name: 'busy', demo: '', sizes: ['320', '1440'], go: async (page) => {
      // the dev server hands out the same store module the app uses, so a long job can be put on screen from here
      await page.evaluate(async () => {
        const store = await import('/src/state/store.ts');
        store.ui.busy.value = { text: 'Importing preactjs/preact from GitHub', done: 212, total: 640 };
      });
      await page.waitForSelector('.shell-busy');
      // the strip must let taps through to what is under it
      await page.locator('.shell-top [aria-label="Settings"]').click({ trial: true });
    } },
];

const checks = () => {
  const out = { overflow: document.documentElement.scrollWidth - window.innerWidth, small: [] };
  const seen = new Set();
  for (const el of document.querySelectorAll('button, a[href], input:not([type=hidden]):not([hidden]), summary, [role="tab"], [role="treeitem"], [role="option"], [role="menuitem"], .menu-trigger')) {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height || getComputedStyle(el).visibility === 'hidden') continue;
    if (el.closest('.chat-root, [class^="chat-"], [class^="set-"], .cm-editor, .dlg-head, .toasts')) continue; // not this script's parts, or kit's
    if (el.classList.contains('sr-only') || el.closest('.sr-only')) continue;
    if (rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) continue;
    // a tab's close button sits inside its 44 px tab; the pill of a small control may sit inside a taller button
    if (rect.height >= 43.5 && rect.width >= 43.5) continue;
    if (el.closest('[role="tab"]') && el.closest('[role="tab"]') !== el) continue;
    const key = `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} ${Math.round(rect.width)}x${Math.round(rect.height)} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 28)}"`;
    if (!seen.has(key)) { seen.add(key); out.small.push(key); }
  }
  return out;
};

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const problems = [];
let taken = 0;

for (const scene of SCENES) {
  for (const size of scene.sizes) {
    for (const theme of ['dark', 'light']) {
      const name = `${scene.name}-${size}-${theme}`;
      if (filter.length && !filter.every((word) => name.includes(word))) continue;
      const context = await browser.newContext({ ...SIZES[size], colorScheme: theme });
      await context.route('**/*', (route) => (new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()));
      const page = await context.newPage();
      const errors = [];
      page.on('console', (message) => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
      page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
      try {
        await page.goto(`${BASE}?demo${scene.demo ? `=${scene.demo}` : ''}&theme=${theme}`, { waitUntil: 'load' });
        await page.waitForSelector('.shell-app, .shell-welcome');
        if (scene.go) await scene.go(page);
        await settle(page);
        await page.screenshot({ path: `${OUT}/${name}.png` });
        taken++;
        const result = await page.evaluate(checks);
        if (result.overflow > 0) errors.push(`sideways scroll: ${result.overflow}px wider than the screen`);
        if (SIZES[size].hasTouch && result.small.length) errors.push(`touch targets under 44 px: ${result.small.join(' | ')}`);
      } catch (error) {
        errors.push(`script: ${String(error.message).split('\n')[0]}`);
        await page.screenshot({ path: `${OUT}/${name}-FAILED.png` }).catch(() => {});
      }
      if (errors.length) problems.push({ name, errors });
      await context.close();
    }
  }
}
await browser.close();

console.log(`${taken} screenshots in ${OUT}`);
for (const problem of problems) console.log(`\n✗ ${problem.name}\n  ${problem.errors.join('\n  ')}`);
if (problems.length) process.exit(1);
console.log('no console errors, no page errors, no sideways scroll, no small touch targets');
