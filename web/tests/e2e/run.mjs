/**
 * Browser tests of the built site (web/dist), on a phone size, a small phone and a desktop size.
 *
 *   npm run build && npm run test:e2e            (from web/)
 *   node tests/e2e/run.mjs keyless               run only the tests whose name contains "keyless"
 *
 * The page is the real production build. Model traffic goes to tests/mock-llm.mjs, a scripted server that
 * speaks the same protocol as the free providers. The no-key route (the gateway the app uses before any key
 * is added) is pointed at it, so the first-run path is tested exactly as a new visitor meets it.
 * Nothing here needs the internet, and the run fails if the page tries to reach it.
 */
import { scrollsSideways, startAll } from './lib.mjs';

const KILO = 'https://ai-gateway.kilo.ai/**';
const model = (id, name) => ({
  id,
  name,
  isFree: true,
  context_length: 131072,
  supported_parameters: ['tools', 'max_tokens'],
  architecture: { input_modalities: ['text'], output_modalities: ['text'] },
  top_provider: { max_completion_tokens: 8192 },
  mayTrainOnYourPrompts: false,
});

/** Points the no-key gateway at the scripted server. Returns the list of chat requests the page made. */
async function gateway(context, mock, models = [model('mock/script', 'Mock Script')]) {
  const sent = [];
  await context.route(KILO, async (route) => {
    const request = route.request();
    const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'retry-after' };
    if (new URL(request.url()).pathname.endsWith('/models')) {
      return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ data: models }) });
    }
    sent.push({ headers: request.headers(), body: JSON.parse(request.postData() ?? '{}') });
    const reply = await fetch(`${mock.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: request.postData() });
    const headers = { ...cors, 'content-type': reply.headers.get('content-type') ?? 'text/event-stream' };
    const retry = reply.headers.get('retry-after');
    if (retry) headers['retry-after'] = retry;
    return route.fulfill({ status: reply.status, headers, body: await reply.text() });
  });
  return sent;
}

async function newProject(page, name = 'Demo shop') {
  await page.locator('text=Start a new project').first().click();
  await page.locator('[role="dialog"] input').first().fill(name);
  await page.locator('[role="dialog"] button[type="submit"]').click();
  await page.waitForSelector('.chat-composer-input');
  // the free model list arrives a moment after the page
  await page.waitForFunction(() => !/No model/i.test(document.querySelector('.chat-model')?.textContent ?? ''), null, { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(400);
}

async function say(page, text) {
  await page.locator('.chat-composer-input').fill(text);
  await page.locator('button[aria-label="Send"]').click();
}

const tab = (page, name) => page.locator(`.shell-tabbar-item:has-text("${name}")`).click();

function check(condition, message) {
  if (!condition) throw new Error(message);
}

/** Console errors that are expected: a refused connection is how a missing local model server looks. */
const realErrors = (errors) => errors.filter((e) => !/ERR_CONNECTION_REFUSED|ERR_FAILED|status of 4\d\d|status of 5\d\d/.test(e));

const TESTS = [
  {
    name: 'welcome screen fits every size and is quiet',
    sizes: ['phone', 'small', 'desktop'],
    async run({ page, errors, blocked }) {
      await page.waitForSelector('text=Start a new project');
      check(!(await scrollsSideways(page)), 'the welcome screen scrolls sideways');
      check((await page.title()).includes('Unlimited Code'), 'wrong page title');
      const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
      check(/script-src 'self'/.test(csp ?? '') && !/unsafe-inline|unsafe-eval/.test((csp ?? '').split('script-src')[1]?.split(';')[0] ?? ''), 'the page has no strict script policy');
      check(realErrors(errors).length === 0, `console errors: ${realErrors(errors).join(' | ')}`);
      check(blocked.every((url) => url.startsWith('https://ai-gateway.kilo.ai/')), `the page reached for: ${blocked.join(', ')}`);
    },
  },
  {
    name: 'the app refuses to run inside another page',
    sizes: ['desktop'],
    async run({ page, site }) {
      await page.setContent(`<iframe id="f" src="${site.url}" style="width:900px;height:600px"></iframe>`);
      const frame = page.frameLocator('#f');
      await frame.locator('text=does not run inside another page').waitFor({ timeout: 10000 });
      check((await frame.locator('text=Start a new project').count()) === 0, 'the app started inside a frame');
    },
  },
  {
    name: 'keyless first run: ask, see the diff, allow, the file is written',
    sizes: ['phone', 'desktop'],
    async run({ page, context, mock, errors }) {
      const sent = await gateway(context, mock);
      mock.script([
        { reasoning: 'The user wants an about page.', toolCalls: [{ name: 'write_file', arguments: { path: 'about.html', content: '<!doctype html>\n<title>About</title>\n<h1>About the shop</h1>\n' } }], usage: { input: 900, output: 60 } },
        { text: 'Done. I added **about.html** with a heading.', usage: { input: 1100, output: 20 } },
      ]);
      await page.reload();
      await newProject(page);
      await say(page, 'Add an about page');
      await page.waitForSelector('button:has-text("Allow")');
      check(await page.locator('text=about.html').first().isVisible(), 'the permission card does not name the file');
      check(!(await scrollsSideways(page)), 'the permission card makes the page scroll sideways');
      await page.locator('button:has-text("Allow")').first().click();
      await page.waitForSelector('text=Done. I added');
      check(sent.length === 2, `expected 2 model calls, saw ${sent.length}`);
      check(sent.every((r) => r.headers.authorization === undefined), 'a key header was sent on the no-key route');
      check(sent[0].body.model === 'mock/script' && Array.isArray(sent[0].body.tools) && sent[0].body.stream === true, 'the request is not a streamed tool request');
      if (page.viewportSize().width < 900) await tab(page, 'Files');
      await page.waitForSelector('.tree-row:has-text("about.html")');
      check(realErrors(errors).length === 0, `console errors: ${realErrors(errors).join(' | ')}`);
    },
  },
  {
    name: 'a rate limit with nothing to switch to: it waits and carries on by itself',
    sizes: ['phone'],
    async run({ page, context, mock }) {
      await gateway(context, mock);
      mock.script([
        { status: 429, headers: { 'retry-after': '3' }, body: { error: { message: 'Rate limit reached. Please try again in 3s.', code: 'rate_limit_exceeded' } } },
        { text: 'The page has a heading and a button.' },
      ]);
      await page.reload();
      await newProject(page);
      await say(page, 'What is on the page?');
      await page.waitForSelector('text=carries on by itself');
      check(await page.locator('text=/Back in \\d:\\d\\d/').first().isVisible(), 'no countdown is shown while waiting');
      await page.waitForSelector('text=The page has a heading and a button.', { timeout: 20000 });
    },
  },
  {
    name: 'a model that is gone: the next free model answers',
    sizes: ['phone'],
    async run({ page, context, mock }) {
      const sent = await gateway(context, mock, [model('mock/dead-end', 'Dead End'), model('mock/echo', 'Echo')]);
      // the first route the app tries answers 404, as a withdrawn free model does
      await context.route(KILO, async (route, request) => {
        if (request.method() === 'POST' && JSON.parse(request.postData() ?? '{}').model === sent.firstModel) {
          return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' }, body: '{"error":{"message":"No endpoints found for this model.","code":404}}' });
        }
        return route.fallback();
      });
      await context.route(KILO, async (route, request) => {
        if (request.method() === 'POST' && sent.firstModel === undefined) sent.firstModel = JSON.parse(request.postData() ?? '{}').model;
        return route.fallback();
      });
      await page.reload();
      await newProject(page);
      await say(page, 'hello there');
      // the echo model answers with the same words: once in the title, once in the user's bubble, once in the reply
      for (let i = 0; i < 80 && sent.length === 0; i++) await page.waitForTimeout(250);
      await page.waitForFunction(() => (document.body.innerText.match(/hello there/g) ?? []).length >= 3, null, { timeout: 20000 });
      const models = sent.map((r) => r.body.model);
      check(new Set(models).size === 1 && models[0] !== sent.firstModel, `the second model did not take over: tried ${sent.firstModel}, then ${models.join(', ')}`);
    },
  },
  {
    name: 'a hostile reply is shown as text and runs nothing',
    sizes: ['phone'],
    async run({ page, context, mock }) {
      await gateway(context, mock);
      mock.script([{ text: 'Here you go <img src=x onerror="window.__pwned=1"> <script>window.__pwned=2</script>\n\n[click me](javascript:window.__pwned=3)\n\n<a href="https://example.com" onclick="window.__pwned=4">link</a>' }]);
      await page.reload();
      await newProject(page);
      await say(page, 'say something');
      await page.waitForSelector('text=Here you go');
      await page.waitForTimeout(500);
      const found = await page.evaluate(() => ({
        pwned: window.__pwned,
        scripts: document.querySelectorAll('.chat-transcript script, .md script').length,
        handlers: [...document.querySelectorAll('.chat-panel *, .chat-transcript *')].filter((e) => [...e.attributes].some((a) => a.name.startsWith('on'))).length,
        jsLinks: [...document.querySelectorAll('a')].filter((a) => /^\s*javascript:/i.test(a.getAttribute('href') ?? '')).length,
        outLinks: [...document.querySelectorAll('a[href^="https://example.com"]')].map((a) => `${a.target}|${a.rel}`),
      }));
      check(found.pwned === undefined, `script from a model reply ran (${found.pwned})`);
      check(found.scripts === 0 && found.handlers === 0 && found.jsLinks === 0, `unsafe markup reached the page: ${JSON.stringify(found)}`);
      check(found.outLinks.every((l) => l.startsWith('_blank|') && l.includes('noopener')), `a link can reach back into the app: ${found.outLinks.join(', ')}`);
    },
  },
  {
    name: 'the live preview runs the page, locked out of the app',
    sizes: ['phone', 'desktop'],
    async run({ page }) {
      await page.evaluate(() => localStorage.setItem('uc.probe', 'secret'));
      await newProject(page);
      if (page.viewportSize().width < 900) await tab(page, 'Preview');
      else await page.locator('button[aria-label*="review" i]').first().click();
      const run = page.locator('button:has-text("Run preview")').first();
      if (await run.count()) await run.click();
      await page.waitForFunction(() => [...document.querySelectorAll('iframe')].some((f) => f.getAttribute('sandbox') !== null), null, { timeout: 10000 });
      const sandbox = await page.locator('iframe[sandbox]').first().getAttribute('sandbox');
      check(!/allow-same-origin/.test(sandbox ?? ''), 'the preview frame shares the app origin');
      let frame;
      for (let i = 0; i < 40 && !frame; i++) {
        frame = page.frames().find((f) => f.url().includes('sandbox.html'));
        if (!frame) await page.waitForTimeout(250);
      }
      check(frame, 'the preview frame never loaded');
      await frame.waitForSelector('h1');
      const inside = await frame.evaluate(() => {
        const tryIt = (fn) => {
          try {
            return String(fn());
          } catch (e) {
            return `blocked:${e.name}`;
          }
        };
        return { origin: self.origin, storage: tryIt(() => localStorage.getItem('uc.probe')), parent: tryIt(() => window.parent.document.title), db: tryIt(() => typeof indexedDB.open('x')), h1: document.querySelector('h1')?.textContent };
      });
      check(inside.origin === 'null', `the preview has the origin ${inside.origin}`);
      check(inside.storage.startsWith('blocked') && inside.parent.startsWith('blocked') && inside.db.startsWith('blocked'), `the preview can reach the app: ${JSON.stringify(inside)}`);
      check(inside.h1 === 'Demo shop', 'the preview does not show the project page');
      check(!(await scrollsSideways(page)), 'the preview makes the page scroll sideways');
    },
  },
  {
    name: 'your own endpoint: added in Settings, streams for real, and Stop ends a reply',
    sizes: ['phone', 'desktop'],
    async run({ page, mock }) {
      await page.locator('button[aria-label="Settings"]').first().click();
      const section = page.locator('[role="dialog"] button:has-text("Models and keys")');
      if (await section.count()) await section.first().click();
      const dialog = page.locator('[role="dialog"]');
      await dialog.locator('input[placeholder="My server"]').fill('Mock');
      await dialog.locator('input[type="url"]').fill(mock.url);
      await dialog.locator('input[placeholder="qwen3-coder"]').fill('mock/script');
      await dialog.locator('button:has-text("Add endpoint")').click();
      await page.waitForTimeout(600);
      check(!(await scrollsSideways(page)), 'Settings scrolls sideways');
      // close Settings (one press leaves the section on a phone, the next closes the sheet)
      for (let i = 0; i < 3 && (await page.locator('[role="dialog"]').count()); i++) await page.keyboard.press('Escape');
      await newProject(page);
      await page.locator('button.chat-model').click();
      await page.locator('[role="option"]:has-text("mock/script")').first().click();
      await page.waitForTimeout(300);

      mock.script([{ text: 'Streaming works, word by word.' }, { text: 'This reply would go on and on', hang: true }]);
      await say(page, 'first');
      await page.waitForSelector('text=Streaming works, word by word.');
      const first = mock.requests.filter((r) => r.path.endsWith('/chat/completions'));
      check(first.length === 1 && first[0].body.stream === true && first[0].headers.authorization === undefined, 'the request to the added endpoint is not a plain streamed one');

      // the second reply starts and then goes silent, as a stalled free model does
      await say(page, 'second');
      await page.waitForSelector('button[aria-label="Stop"]');
      for (let i = 0; i < 40 && mock.requests.filter((r) => r.path.endsWith('/chat/completions')).length < 2; i++) await page.waitForTimeout(250);
      await page.waitForTimeout(500);
      await page.locator('button[aria-label="Stop"]').click();
      await page.waitForSelector('button[aria-label="Send"]', { timeout: 10000 });
      check((await page.locator('button[aria-label="Stop"]').count()) === 0, 'the turn did not stop');
    },
  },
  {
    name: 'a reload brings back the project and the conversation',
    sizes: ['phone'],
    async run({ page, context, mock }) {
      await gateway(context, mock);
      mock.script([{ text: 'A reply worth remembering.' }]);
      await page.reload();
      await newProject(page, 'Keepsake');
      await say(page, 'remember me');
      await page.waitForSelector('text=A reply worth remembering.');
      await page.waitForTimeout(600);
      await page.reload();
      await page.waitForSelector('.chat-composer-input', { timeout: 15000 });
      await page.waitForSelector('text=A reply worth remembering.', { timeout: 10000 });
      check((await page.title()).startsWith('Keepsake'), 'the project did not reopen');
    },
  },
  {
    name: 'the smallest phone: chat, files, editor and preview all fit',
    sizes: ['small'],
    async run({ page }) {
      await newProject(page);
      for (const name of ['Files', 'Editor', 'Preview', 'Chat']) {
        await tab(page, name);
        await page.waitForTimeout(250);
        check(!(await scrollsSideways(page)), `the ${name} pane scrolls sideways at 320 px`);
      }
      await tab(page, 'Files');
      await page.locator('.tree-row:has-text("index.html")').click();
      await page.waitForSelector('.cm-content');
      check(!(await scrollsSideways(page)), 'the editor scrolls the page sideways at 320 px');
      const small = await page.evaluate(() =>
        [...document.querySelectorAll('button, [role="tab"], a[href]')]
          .filter((e) => e.offsetParent !== null)
          .map((e) => ({ r: e.getBoundingClientRect(), label: (e.getAttribute('aria-label') ?? e.textContent ?? '').trim().slice(0, 30) }))
          .filter((x) => x.r.width > 0 && (x.r.width < 40 || x.r.height < 40))
          .map((x) => `${x.label} ${Math.round(x.r.width)}x${Math.round(x.r.height)}`),
      );
      check(small.length === 0, `touch targets under 40 px: ${small.join(', ')}`);
    },
  },
];

const filter = process.argv.slice(2).map((w) => w.toLowerCase());
const all = await startAll();
let failed = 0;
let ran = 0;
try {
  for (const test of TESTS) {
    if (filter.length > 0 && !filter.every((w) => test.name.toLowerCase().includes(w))) continue;
    for (const size of test.sizes) {
      ran++;
      all.mock.reset();
      const visitor = await all.visitor(size);
      const started = Date.now();
      try {
        await visitor.page.goto(all.site.url);
        await test.run({ ...visitor, mock: all.mock, site: all.site });
        console.log(`  ok    ${test.name} [${size}] ${Date.now() - started} ms`);
      } catch (error) {
        failed++;
        console.log(`  FAIL  ${test.name} [${size}]\n        ${String(error.message ?? error).split('\n')[0]}`);
        await visitor.page.screenshot({ path: `/tmp/uc-e2e-fail-${ran}.png` }).catch(() => {});
      } finally {
        await visitor.context.close();
      }
    }
  }
} finally {
  await all.close();
}
console.log(`\n${ran - failed} of ${ran} browser checks passed.`);
process.exit(failed === 0 ? 0 : 1);
