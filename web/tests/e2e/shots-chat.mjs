/**
 * Screenshots and checks for the chat panel and the settings screens, against the demo state.
 *
 *   cd web && npx vite --port 5182 --strictPort &        (the dev server; the harness page is development only)
 *   PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers node tests/e2e/shots-chat.mjs [group ...]
 *
 * Groups: chat, tools, pickers, dialogs, settings, light, md, behave. No group means all of them.
 * PNGs go to /tmp/uc-shots/chat/. The run fails (exit 1) on a console error, a page error, a page wider than
 * the screen on a phone, a request to any host but 127.0.0.1, or anything the sanitizer check finds.
 * Small touch targets and low contrast are listed as findings.
 */
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const BASE = process.env.UC_HARNESS ?? 'http://127.0.0.1:5182/src/ui/chat/harness.html';
const OUT = '/tmp/uc-shots/chat';
const SIZES = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  small: { viewport: { width: 320, height: 568 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
};

const openTools = async (page) => {
  for (const head of await page.$$('.chat-tool-head[aria-expanded="false"]')) await head.click();
  for (const head of await page.$$('.chat-tool-head[aria-expanded="false"]')) await head.click();
};
const type = (text) => async (page) => {
  await page.click('.chat-composer-input');
  await page.keyboard.type(text);
};

/** name, query, sizes, and an optional step to run before the picture */
const SHOTS = {
  chat: [
    ['conversation', '', ['phone', 'small', 'desktop']],
    ['stream', 'demo=stream', ['phone', 'desktop']],
    ['ask', 'demo=ask', ['phone', 'small', 'desktop']],
    ['wait', 'demo=wait', ['phone', 'small', 'desktop']],
    ['empty', 'demo=empty', ['phone', 'small', 'desktop']],
    ['meter-warn', 'full=85', ['phone']],
    ['meter-full', 'full=97&pinned=1', ['phone', 'desktop']],
    ['menu', '', ['phone', 'desktop'], (page) => page.click('.chat-menu .menu-trigger')],
    ['todo-open', '', ['phone'], (page) => page.click('.chat-plan-head')],
    ['scrolled-up', 'long=1', ['phone'], (page) => page.evaluate(() => { const el = document.querySelector('.chat-log'); el.scrollTop = el.scrollHeight - el.clientHeight - 600; el.dispatchEvent(new Event('scroll')); })],
  ],
  tools: [
    ['tools-a', 'extra=1', ['phone', 'desktop'], async (page) => { await openTools(page); await page.evaluate(() => document.querySelector('.chat-summary')?.scrollIntoView()); }],
    ['tools-b', 'extra=1', ['phone', 'desktop'], async (page) => { await openTools(page); await page.evaluate(() => document.querySelector('.chat-tool-run')?.scrollIntoView({ block: 'center' })); }],
    ['tools-c', 'extra=1', ['phone', 'small', 'desktop'], async (page) => { await openTools(page); await page.evaluate(() => [...document.querySelectorAll('.chat-diff')].at(-2)?.scrollIntoView({ block: 'start' })); }],
    ['tools-d', 'extra=1', ['phone', 'desktop'], async (page) => { await openTools(page); await page.evaluate(() => document.querySelector('.chat-notice.warn')?.scrollIntoView({ block: 'start' })); }],
    ['markdown-a', 'extra=1', ['phone', 'small', 'desktop'], (page) => page.evaluate(() => [...document.querySelectorAll('.chat-md h1')].at(-1)?.scrollIntoView({ block: 'start' }))],
    ['markdown-b', 'extra=1', ['phone', 'desktop'], (page) => page.evaluate(() => [...document.querySelectorAll('.chat-md pre')].at(-3)?.scrollIntoView({ block: 'start' }))],
    ['markdown-c', 'extra=1', ['phone', 'small'], (page) => page.evaluate(() => document.querySelector('.chat-log').scrollTo(0, 1e9))],
  ],
  pickers: [
    ['pick-file', '', ['phone', 'small', 'desktop'], type('look at @')],
    ['pick-file-typed', '', ['phone', 'desktop'], type('look at @vi')],
    ['pick-command', '', ['phone', 'small', 'desktop'], type('/')],
    ['pick-command-typed', '', ['phone'], type('/co')],
    ['mode-hint', '', ['phone', 'desktop'], (page) => page.click('.chat-mode [role="radio"]:nth-child(3)')],
    ['draft-long', 'draft=' + encodeURIComponent('Line one\nLine two\nLine three\nLine four\nLine five\nLine six\nLine seven\nLine eight\nLine nine\nLine ten'), ['phone', 'desktop']],
  ],
  dialogs: [
    ['context', 'dialog=context', ['phone', 'small', 'desktop']],
    ['context-full', 'dialog=context&full=110', ['phone']],
    ['context-empty', 'dialog=context&demo=empty', ['phone']],
    ['models', 'dialog=models', ['phone', 'small', 'desktop']],
    ['models-pinned', 'dialog=models&pinned=1', ['phone']],
    ['models-none', 'dialog=models&noroutes=1', ['phone', 'small', 'desktop']],
    ['sessions', 'dialog=sessions', ['phone', 'small', 'desktop']],
    ['help', 'dialog=help', ['phone', 'small', 'desktop']],
    ['help-end', 'dialog=help', ['phone', 'desktop'], (page) => page.evaluate(() => document.querySelector('.dlg-body').scrollTo(0, 1e9))],
    ['confirm-clear', '', ['phone', 'desktop'], async (page) => { await page.click('.chat-menu .menu-trigger'); await page.click('.menu-item.danger'); }],
  ],
  settings: [
    ['settings-list', 'dialog=settings', ['phone', 'small']],
    ['settings-models', 'dialog=settings&section=models', ['phone', 'small', 'desktop']],
    ['settings-models-open', 'dialog=settings&section=models', ['phone', 'desktop'], async (page) => { await page.click('.set-prov:nth-child(2) .set-prov-toggle'); }],
    ['settings-models-key', 'dialog=settings&section=models&filter=needs-key', ['phone', 'small', 'desktop'], async (page) => { await page.click('.set-prov:nth-child(1) .set-prov-toggle'); }],
    ['settings-models-selfhost', 'dialog=settings&section=models&filter=selfhost', ['phone'], async (page) => { await page.click('.set-prov:nth-child(1) .set-prov-toggle'); }],
    ['settings-own', 'dialog=settings&section=models', ['phone', 'desktop'], async (page) => { await page.evaluate(() => document.querySelector('.dlg-body').scrollTo(0, 1e9)); await page.click('.set-own .btn.primary'); }],
    ['settings-many', 'dialog=settings&section=models&many=1', ['phone']],
    ['settings-context', 'dialog=settings&section=context', ['phone', 'small', 'desktop']],
    ['settings-agent', 'dialog=settings&section=agent', ['phone', 'desktop']],
    ['settings-appearance', 'dialog=settings&section=appearance', ['phone', 'small', 'desktop']],
    ['settings-privacy', 'dialog=settings&section=privacy', ['phone', 'desktop']],
    ['settings-erase', 'dialog=settings&section=privacy', ['phone', 'desktop'], (page) => page.click('.set-danger .btn')],
    ['settings-about', 'dialog=settings&section=about', ['phone', 'small', 'desktop']],
  ],
  light: [
    ['light-conversation', 'theme=light', ['phone', 'desktop']],
    ['light-ask', 'theme=light&demo=ask', ['phone']],
    ['light-wait', 'theme=light&demo=wait', ['phone']],
    ['light-empty', 'theme=light&demo=empty', ['phone']],
    ['light-tools', 'theme=light&extra=1', ['phone', 'desktop'], async (page) => { await openTools(page); await page.evaluate(() => [...document.querySelectorAll('.chat-diff')].at(-2)?.scrollIntoView({ block: 'start' })); }],
    ['light-markdown', 'theme=light&extra=1', ['phone', 'desktop'], (page) => page.evaluate(() => [...document.querySelectorAll('.chat-md pre')].at(-4)?.scrollIntoView({ block: 'start' }))],
    ['light-context', 'theme=light&dialog=context', ['phone', 'desktop']],
    ['light-models', 'theme=light&dialog=models', ['phone']],
    ['light-settings-models', 'theme=light&dialog=settings&section=models', ['phone', 'desktop'], async (page) => { await page.click('.set-prov:nth-child(2) .set-prov-toggle'); }],
    ['light-settings-appearance', 'theme=light&dialog=settings&section=appearance', ['phone']],
    ['light-help', 'theme=light&dialog=help', ['phone']],
    ['light-sessions', 'theme=light&dialog=sessions', ['phone']],
    ['light-pick-command', 'theme=light', ['phone'], type('/')],
  ],
};

/** Runs in the page: things too small to tap, and text that is hard to read. */
function audit(touch) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > innerHeight) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  };
  const name = (el) => `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`;
  const scope = (el) => el.closest('.chat-panel, .dlg');
  const out = { small: [], contrast: [], cut: [] };

  // a dialog or panel that hangs off the screen is clipped, not scrollable, so the page width alone does not show it
  const inScroller = (el) => {
    for (let at = el.parentElement; at; at = at.parentElement) {
      const s = getComputedStyle(at);
      if (/(auto|scroll|hidden)/.test(s.overflowX) && at.scrollWidth > at.clientWidth + 1) return true;
    }
    return false;
  };
  // the panel itself must never scroll: only the conversation inside it does
  const panel = document.querySelector('.chat-panel');
  if (panel && (panel.scrollTop !== 0 || panel.scrollHeight > panel.clientHeight + 1)) out.cut.push(`the chat panel can scroll (${panel.scrollHeight} px of content in ${panel.clientHeight} px, scrolled ${panel.scrollTop})`);
  for (const el of document.querySelectorAll('.dlg, .dlg *, .chat-panel, .chat-panel *')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if ((r.right > innerWidth + 1 || r.left < -1) && !inScroller(el)) {
      out.cut.push(`${name(el)} reaches ${Math.round(r.right)} px on a ${innerWidth} px screen`);
      break;
    }
  }

  if (touch) {
    for (const el of document.querySelectorAll('button, a[href], input, textarea, select, [role="option"], [role="link"]')) {
      if (!scope(el) || !visible(el) || el.disabled) continue;
      // a link or file name inside running text is exempt, like any inline link
      if ((el.tagName === 'A' || el.getAttribute('role') === 'link') && el.closest('.chat-md, p')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 43.5 || r.height < 43.5) out.small.push(`${name(el)} ${Math.round(r.width)}x${Math.round(r.height)} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30)}"`);
    }
  }

  const parse = (c) => {
    const m = c.match(/^rgba?\(([^)]+)\)/);
    if (m) {
      const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
      return [p[0], p[1], p[2], p[3] ?? 1];
    }
    const k = c.match(/^color\(srgb ([^)]+)\)/);
    if (k) {
      const p = k[1].split(/[\s/]+/).filter(Boolean).map(Number);
      return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] ?? 1];
    }
    return null;
  };
  const over = (top, under) => {
    const a = top[3];
    return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1];
  };
  const lum = (c) => {
    const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const background = (el) => {
    const layers = [];
    for (let at = el; at; at = at.parentElement) {
      const s = getComputedStyle(at);
      if (s.backgroundImage !== 'none') return null;
      const c = parse(s.backgroundColor);
      if (c && c[3] > 0) layers.push(c);
      if (c && c[3] === 1) break;
    }
    let bg = [255, 255, 255, 1];
    for (const c of layers.reverse()) bg = over(c, bg);
    return bg;
  };
  const seen = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || !node.textContent.trim() || !scope(el) || !visible(el) || el.closest(':disabled, .chat-sr, .sr-only, .off')) continue;
    const s = getComputedStyle(el);
    const fg = parse(s.color);
    const bg = background(el);
    if (!fg || !bg) continue;
    const text = over(fg, bg);
    const [hi, lo] = [lum(text), lum(bg)].sort((a, b) => b - a);
    const ratio = (hi + 0.05) / (lo + 0.05);
    const size = Number.parseFloat(s.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5)) {
      const key = `${name(el)} ${ratio.toFixed(2)}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.contrast.push(`${key} "${node.textContent.trim().slice(0, 28)}"`);
      }
    }
  }
  return out;
}

const groups = process.argv.slice(2).length ? process.argv.slice(2) : [...Object.keys(SHOTS), 'md', 'behave'];
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const failures = [];
const findings = [];
let count = 0;

async function open(sizeName, query) {
  const size = SIZES[sizeName];
  const context = await browser.newContext(size);
  const errors = [];
  const outside = [];
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1') return route.continue();
    outside.push(url.href);
    return route.abort();
  });
  const page = await context.newPage();
  page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('dialog', (dialog) => {
    errors.push(`a page dialog opened: ${dialog.message()}`);
    void dialog.dismiss();
  });
  const touch = Boolean(size.hasTouch);
  await page.goto(`${BASE}?bar=0&box=${touch ? 'phone' : 'desktop'}${query ? `&${query}` : ''}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.chat-panel');
  return { context, page, errors, outside, touch };
}

for (const group of groups) {
  for (const [name, query, sizes, step] of SHOTS[group] ?? []) {
    for (const sizeName of sizes) {
      const label = `${name}.${sizeName}`;
      const { context, page, errors, outside, touch } = await open(sizeName, query);
      try {
        if (step) await step(page);
        await page.waitForTimeout(350);
        await page.screenshot({ path: `${OUT}/${label}.png` });
        count++;
        const wide = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
        if (touch && wide[0] !== wide[1]) failures.push(`${label}: the page is ${wide[0]} px wide on a ${wide[1]} px screen`);
        const report = await page.evaluate(audit, touch);
        for (const item of report.cut) failures.push(`${label}: cut off: ${item}`);
        for (const item of report.small) findings.push(`${label}: small target ${item}`);
        for (const item of report.contrast) findings.push(`${label}: low contrast ${item}`);
      } catch (err) {
        failures.push(`${label}: ${String(err).split('\n')[0]}`);
      }
      for (const text of errors) failures.push(`${label}: ${text}`);
      for (const url of outside) failures.push(`${label}: asked for ${url}`);
      await context.close();
    }
  }
}

if (groups.includes('md')) {
  // every attack, drawn by the real view in a real browser: nothing may run, load or leave the fixed list of tags
  const { context, page, errors, outside } = await open('desktop', '');
  const result = await page.evaluate(() => window.__checkMarkdown());
  await page.waitForTimeout(800);
  const left = await page.evaluate(() => ({
    bad: [...document.querySelectorAll('#md-stage *')].filter((el) => /^(IMG|SCRIPT|IFRAME|SVG|MATH|FORM|INPUT|STYLE|LINK|META|BASE|OBJECT|EMBED|VIDEO|AUDIO|TEMPLATE)$/i.test(el.tagName)).map((el) => el.tagName),
    handlers: [...document.querySelectorAll('#md-stage *')].flatMap((el) => el.getAttributeNames().filter((n) => n.startsWith('on') || n === 'style' || n === 'id' || n === 'name' || n === 'src' || n === 'srcset')),
    links: [...document.querySelectorAll('#md-stage a[href]')].filter((a) => !/^(https?:|mailto:)/i.test(a.getAttribute('href')) || a.target !== '_blank' || a.rel !== 'noopener noreferrer nofollow').map((a) => a.outerHTML.slice(0, 80)),
  }));
  console.log(`sanitizer in Chromium: working=${result.working}, attacks drawn=${result.drawn}, problems=${result.problems.length}, bad elements=${left.bad.length}, bad attributes=${left.handlers.length}, bad links=${left.links.length}, outside requests=${outside.length}`);
  if (!result.working) failures.push('md: the sanitizer self-test failed in Chromium');
  for (const p of result.problems) failures.push(`md: ${p}`);
  for (const p of [...left.bad, ...left.handlers, ...left.links]) failures.push(`md: left in the page: ${p}`);
  for (const text of errors) failures.push(`md: ${text}`);
  for (const url of outside) failures.push(`md: asked for ${url}`);
  await context.close();
}

if (groups.includes('behave')) {
  // the things a screenshot cannot show: scrolling while a reply streams, the keyboard, and what gets redrawn
  const check = (label, ok, detail = '') => {
    if (!ok) failures.push(`behave: ${label}${detail ? ` (${detail})` : ''}`);
  };
  {
    const { context, page, errors } = await open('desktop', 'long=1&demo=stream');
    const gap = () => page.evaluate(() => { const el = document.querySelector('.chat-log'); return Math.round(el.scrollHeight - el.scrollTop - el.clientHeight); });
    const grow = (words) => page.evaluate((text) => {
      const s = window.__store;
      const items = s.transcript.value.slice();
      const last = items[items.length - 1];
      items[items.length - 1] = { ...last, text: `${last.text} ${text}` };
      s.transcript.value = items;
    }, words);
    check('starts at the newest line', (await gap()) <= 2, `gap ${await gap()}`);

    // only the row that changed is redrawn
    await page.evaluate(() => {
      window.__touched = new Set();
      new MutationObserver((list) => { for (const m of list) window.__touched.add(m.target.nodeType === 1 ? m.target.closest('.chat-log-inner > *') : m.target.parentElement?.closest('.chat-log-inner > *')); }).observe(document.querySelector('.chat-log-inner'), { subtree: true, childList: true, characterData: true, attributes: true });
    });
    for (let i = 0; i < 12; i++) await grow('more words arrive here.\n\nAnd a new paragraph.');
    await page.waitForTimeout(300);
    const touched = await page.evaluate(() => { const rows = [...document.querySelectorAll('.chat-log-inner > *')]; return [...window.__touched].filter(Boolean).map((el) => rows.indexOf(el) - rows.length); });
    check('a streamed chunk redraws only the last row', touched.length === 1 && touched[0] === -1, `rows touched: ${touched.join(',')}`);
    check('stays at the newest line while text streams in', (await gap()) <= 2, `gap ${await gap()}`);

    // the reader scrolls up: the place is kept and the pill shows
    await page.hover('.chat-log');
    await page.mouse.wheel(0, -900);
    await page.waitForTimeout(150);
    const before = await page.evaluate(() => document.querySelector('.chat-log').scrollTop);
    for (let i = 0; i < 8; i++) await grow('still more text while the reader is up here.\n\nNext.');
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => document.querySelector('.chat-log').scrollTop);
    check('does not move the reader who scrolled up', Math.abs(after - before) <= 1, `${before} -> ${after}`);
    check('shows "Jump to latest"', await page.isVisible('.chat-jump'));
    await page.screenshot({ path: `${OUT}/behave-scrolled-up.desktop.png` });
    await page.click('.chat-jump');
    await page.waitForTimeout(100);
    check('"Jump to latest" goes to the end and hides', (await gap()) <= 2 && !(await page.isVisible('.chat-jump')));
    await grow('and it follows again.\n\nYes.');
    await page.waitForTimeout(200);
    check('follows again after the jump', (await gap()) <= 2);
    for (const text of errors) failures.push(`behave: ${text}`);
    await context.close();
  }
  {
    const { context, page, errors } = await open('desktop', '');
    const sent = () => page.evaluate(() => window.__store.transcript.value.filter((i) => i.kind === 'user').map((i) => i.text));
    const draft = () => page.evaluate(() => window.__store.draft.value);
    await page.click('.chat-composer-input');
    await page.keyboard.type('first line');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('second line');
    check('Shift+Enter starts a new line', (await draft()) === 'first line\nsecond line', JSON.stringify(await draft()));
    await page.keyboard.press('Enter');
    check('Enter sends on a desktop', (await sent()).at(-1) === 'first line\nsecond line' && (await draft()) === '');
    await page.keyboard.type('look at @vi');
    await page.keyboard.press('Enter');
    check('Enter picks the file under "@"', (await draft()) === 'look at @src/view.js ', JSON.stringify(await draft()));
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await page.keyboard.type('/pl');
    await page.keyboard.press('Enter');
    check('"/plan" switches the mode', (await page.evaluate(() => window.__store.settings.value.mode)) === 'plan' && (await draft()) === '');
    await page.keyboard.type('/context');
    await page.keyboard.press('Enter');
    check('"/context" opens the context panel', await page.isVisible('.chat-ctx'));
    await page.keyboard.press('Escape');
    check('Escape closes the context panel', !(await page.isVisible('.chat-ctx')));
    await page.click('.chat-meter');
    check('the meter opens the context panel', await page.isVisible('.chat-ctx'));
    await page.click('.chat-ctx-sizes [role="radio"]:nth-child(4)');
    check('a context size is saved', (await page.evaluate(() => window.__store.settings.value.context.cap)) === 32000);
    await page.keyboard.press('Escape');
    await page.click('.chat-model');
    check('the model chip opens the picker', await page.isVisible('.chat-models'));
    await page.click('.chat-models-group .chat-model-row');
    check('choosing a model pins it and closes', (await page.evaluate(() => window.__store.settings.value.pinned)) === 'kilo-ai-gateway::kilo-auto/free' && !(await page.isVisible('.chat-models')));
    // while the agent works: Stop shows, and Enter does not send
    await page.evaluate(() => (window.__store.agentStatus.value = 'tool'));
    await page.click('.chat-composer-input');
    await page.keyboard.type('not yet');
    const count = (await sent()).length;
    await page.keyboard.press('Enter');
    check('nothing is sent while the agent works', (await sent()).length === count && (await draft()) === 'not yet');
    check('says quietly why', await page.isVisible('.chat-hint'));
    await page.click('.chat-send.stop');
    check('Stop stops', (await page.evaluate(() => window.__store.agentStatus.value)) === 'idle');
    for (const text of errors) failures.push(`behave: ${text}`);
    await context.close();
  }
  {
    // a permission request: Enter allows and Esc denies, but not while a draft is being typed
    const { context, page, errors } = await open('desktop', 'demo=ask');
    const pending = () => page.evaluate(() => window.__store.permission.value !== null);
    await page.waitForTimeout(500);
    await page.click('.chat-composer-input');
    await page.keyboard.type('half a thought');
    await page.keyboard.press('Enter');
    check('Enter in a draft does not answer a permission request', await pending());
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await page.keyboard.press('Enter');
    check('Enter allows', !(await pending()));
    for (const text of errors) failures.push(`behave: ${text}`);
    await context.close();
  }
  {
    const { context, page, errors } = await open('desktop', 'demo=ask');
    await page.waitForTimeout(500);
    const decision = page.evaluate(() => new Promise((done) => { const s = window.__store; s.wireActions({ resolvePermission: (id, d) => { s.permission.value = null; done(d); } }); }));
    await page.keyboard.press('Escape');
    check('Esc denies', (await decision) === 'deny');
    for (const text of errors) failures.push(`behave: ${text}`);
    await context.close();
  }
  {
    // a phone: Enter is a new line, only the button sends
    const { context, page, errors } = await open('phone', 'touch=1');
    await page.tap('.chat-composer-input');
    await page.keyboard.type('one');
    await page.keyboard.press('Enter');
    await page.keyboard.type('two');
    check('on a touch screen Enter starts a new line', (await page.evaluate(() => window.__store.draft.value)) === 'one\ntwo');
    await page.tap('.chat-send');
    check('on a touch screen the button sends', (await page.evaluate(() => window.__store.transcript.value.at(-1).text)) === 'one\ntwo');
    for (const text of errors) failures.push(`behave: ${text}`);
    await context.close();
  }
  console.log('behaviour checks done');
}

await browser.close();
const unique = [...new Set(findings.map((f) => f.replace(/^[^:]+: /, '')))];
console.log(`${count} screenshots in ${OUT}`);
if (unique.length) console.log(`findings (${unique.length}):\n  ${unique.join('\n  ')}`);
if (failures.length) {
  console.log(`FAILED (${failures.length}):\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('no console errors, no page errors, no sideways scrolling, no outside requests');
