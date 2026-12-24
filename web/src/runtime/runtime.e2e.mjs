// End-to-end check of the sandboxed runtime in a real Chromium.
//
//   cd web && node src/runtime/runtime.e2e.mjs
//
// It starts a Vite dev server on a free port of 127.0.0.1 (so the TypeScript modules load as they are, and
// public/sandbox.html is served from the same origin), opens a small page that carries the same content security
// policy as web/index.html, and drives runScript, checkPage and a mountSandbox preview through that page.
// Exit code 0 means every check passed.
import { readFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

process.env.PLAYWRIGHT_BROWSERS_PATH ??= '/opt/pw-browsers';

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SECRET = 'TOP-SECRET-7f3a91';
const verbose = process.argv.includes('--verbose');

function freePort() {
  return new Promise((done, fail) => {
    const probe = createNetServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : `\n      ${detail}`}`);
}
const texts = (logs) => logs.map((l) => `${l.level}: ${l.text}`);
const show = (value) => JSON.stringify(value, null, 1).slice(0, 1500);

/** The policy of the real app page, so the test page is as strict as the app is. */
function appPolicy() {
  const html = readFileSync(resolve(webDir, 'index.html'), 'utf8');
  const match = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html);
  if (!match) throw new Error('web/index.html has no Content-Security-Policy meta tag any more. Update this test.');
  return match[1];
}

const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const server = await createServer({
  root: webDir,
  configFile: resolve(webDir, 'vite.config.ts'),
  logLevel: 'error',
  clearScreen: false,
  // A cache of its own, so it never fights with a dev server someone else has running.
  cacheDir: resolve(webDir, 'node_modules/.vite-runtime-e2e'),
  optimizeDeps: { include: ['sucrase', 'fflate'] },
  server: { host: '127.0.0.1', port, strictPort: true, hmr: false, watch: null },
});
await server.listen();

const browser = await chromium.launch({ args: ['--no-sandbox'] });
let failed = true;
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (m) => {
    if (verbose) console.log(`   [browser ${m.type()}] ${m.text().slice(0, 300)}`);
  });

  const policy = appPolicy();
  await page.route(`${origin}/__uc_e2e__.html`, (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><title>runtime e2e</title></head><body><script type="module" src="/src/runtime/testing/e2ePage.ts"></script></body></html>`,
    }),
  );
  await page.goto(`${origin}/__uc_e2e__.html`);
  await page.waitForFunction(() => typeof window.__uc === 'object', null, { timeout: 60_000 });
  await page.evaluate((secret) => window.__uc.plantSecret(secret), SECRET);

  check('the test page has the strict policy of web/index.html', policy.includes("script-src 'self'") && policy.includes("frame-src 'self'"), policy);
  const inlineBlocked = await page.evaluate(() => {
    const s = document.createElement('script');
    s.textContent = 'window.__inlineRan = true';
    document.head.appendChild(s);
    return window.__inlineRan !== true;
  });
  check('that policy really blocks inline scripts in the app page itself', inlineBlocked);

  /* ───────── runScript ───────── */

  const logging = await page.evaluate(() =>
    window.__uc.runScript(
      {
        'src/main.ts': `import { double } from './math';\nimport { label } from './util/label.js';\nconst n: number = double(21);\nconsole.log(label('answer'), n);\nconsole.info({ list: [1, 2, 3], nested: { ok: true } });\nconsole.warn('careful');\nconsole.error('reported, not thrown');\nsetTimeout(() => console.log('after a timer'), 150);\nconst data = await Promise.resolve('awaited at the top level');\nconsole.log(data);`,
        'src/math.ts': `export function double(n: number): number {\n  return n * 2;\n}`,
        'src/util/label.ts': `import { double } from '../math';\nexport const label = (s: string): string => s.toUpperCase() + ':' + double(1);`,
      },
      'src/main.ts',
    ),
  );
  check(
    'runScript returns what a TypeScript module with nested imports printed',
    logging.ok === true &&
      logging.error === undefined &&
      !logging.timedOut &&
      show(texts(logging.logs)) ===
        show(['log: ANSWER:2 42', 'info: {list: [1, 2, 3], nested: {ok: true}}', 'warn: careful', 'error: reported, not thrown', 'log: awaited at the top level', 'log: after a timer']),
    show(logging),
  );
  check('runScript removes its frame', logging.framesLeft === 0, `frames left: ${logging.framesLeft}`);

  const throwing = await page.evaluate(() =>
    window.__uc.runScript(
      { 'run.js': `console.log('before');\nfunction explode() {\n  throw new TypeError('this went wrong');\n}\nexplode();\nconsole.log('never printed');` },
      'run.js',
    ),
  );
  check(
    'runScript reports an uncaught error with its message, and stops there',
    throwing.ok === false &&
      typeof throwing.error === 'string' &&
      throwing.error.startsWith('Uncaught TypeError: this went wrong') &&
      !throwing.timedOut &&
      texts(throwing.logs)[0] === 'log: before' &&
      !texts(throwing.logs).some((t) => t.includes('never printed')),
    show(throwing),
  );
  check('the error names the file and line of the project, not a data: address', /run\.js:3(:\d+)?/.test(throwing.error ?? '') && !(throwing.error ?? '').includes('base64'), throwing.error);

  const rejecting = await page.evaluate(() => window.__uc.runScript({ 'r.js': `Promise.reject(new Error('nobody caught this'));` }, 'r.js'));
  check('runScript reports a rejected promise nobody handled', rejecting.ok === false && /in promise\) Error: nobody caught this/.test(rejecting.error ?? ''), show(rejecting));

  const syntax = await page.evaluate(() => window.__uc.runScript({ 's.js': `const = 5;` }, 's.js'));
  check('runScript reports a syntax error', syntax.ok === false && /SyntaxError/.test(syntax.error ?? ''), show(syntax));

  const looping = await page.evaluate(() => window.__uc.runScript({ 'loop.js': `console.log('starting');\nwhile (true) {}` }, 'loop.js', 1500));
  check(
    'an endless loop times out, keeps what it printed and removes its frame',
    looping.timedOut === true && looping.ok === false && /stopped after 1\.5 seconds/.test(looping.error ?? '') && texts(looping.logs)[0] === 'log: starting' && looping.framesLeft === 0,
    show(looping),
  );
  check('the app page kept running while the script looped', looping.ticks >= 15 && looping.ms < 4000, `timer ticks: ${looping.ticks} (30 expected), ms: ${looping.ms}`);

  const flood = await page.evaluate(() => window.__uc.runScript({ 'flood.js': `for (let i = 0; i < 100000; i++) console.log('line ' + i);` }, 'flood.js'));
  check(
    'a script that prints 100,000 lines cannot drown the app: at most 200 lines a second get out, and it says so',
    flood.logs.length <= 2001 && flood.logs.length <= 250 * Math.ceil(flood.ms / 1000 + 1) && texts(flood.logs).some((t) => /more messages were not shown/.test(t)) && flood.ticks >= (flood.ms / 50) * 0.5,
    `lines kept: ${flood.logs.length} in ${flood.ms} ms, timer ticks: ${flood.ticks}`,
  );

  const sealedWorker = await page.evaluate(() =>
    window.__uc.runScript(
      {
        'probe.js': `console.log('origin=' + self.origin);\nconsole.log('localStorage=' + typeof self.localStorage);\ntry { const r = indexedDB.open('uc-secret-db'); r.onsuccess = () => console.log('idb=opened'); r.onerror = () => console.log('idb=refused ' + r.error.name); } catch (e) { console.log('idb=refused ' + e.name); }\ntry { const r = await fetch('${'${location.origin}'}/'); console.log('fetch=' + r.status); } catch (e) { console.log('fetch failed'); }\nawait new Promise((r) => setTimeout(r, 300));`,
      },
      'probe.js',
    ),
  );
  const workerLines = texts(sealedWorker.logs);
  check(
    'code run by runScript has an opaque origin and no way to this site\'s storage',
    workerLines.includes('log: origin=null') && workerLines.includes('log: localStorage=undefined') && workerLines.some((t) => t.startsWith('log: idb=refused')) && !show(sealedWorker).includes(SECRET),
    show(workerLines),
  );

  const notScript = await page.evaluate(() => window.__uc.runScript({ 'main.py': 'print(1)' }, 'main.py'));
  const missing = await page.evaluate(() => window.__uc.runScript({ 'a.js': '1' }, 'b.js'));
  const escaping = await page.evaluate(() => window.__uc.runScript({ 'a.js': '1' }, '../a.js'));
  check('runScript refuses what it cannot run, in plain words', notScript.ok === false && missing.ok === false && escaping.ok === false && /cannot be run here/.test(notScript.error) && /b\.js was not found/.test(missing.error), show([notScript.error, missing.error, escaping.error]));

  /* ───────── checkPage ───────── */

  const healthy = await page.evaluate(() =>
    window.__uc.checkPage(
      {
        'index.html': `<!DOCTYPE html>\n<html>\n<head>\n<link rel="stylesheet" href="style.css">\n<script src="lib.js" defer></script>\n</head>\n<body>\n<h1 id="title">Hello</h1>\n<script>\n  console.log('inline script ran');\n</script>\n<script type="module" src="./main.js"></script>\n</body>\n</html>`,
        'style.css': `h1 { color: rgb(1, 2, 3); }`,
        'lib.js': `console.log('deferred script sees the title: ' + (document.getElementById('title') !== null));`,
        'main.js': `import { greet } from './greet.js';\nconsole.log(greet(getComputedStyle(document.getElementById('title')).color));`,
        'greet.js': `export const greet = (c) => 'module ran, title colour is ' + c;`,
      },
      'index.html',
      400,
    ),
  );
  check(
    'checkPage loads a page with a stylesheet, a deferred script, an inline script and a module',
    healthy.ok === true &&
      show(texts(healthy.logs)) === show(['log: inline script ran', 'log: deferred script sees the title: true', 'log: module ran, title colour is rgb(1, 2, 3)']),
    show(healthy),
  );
  check('with the app\'s strict policy in place, an inline script of a previewed page still runs', texts(healthy.logs).includes('log: inline script ran'));
  check('checkPage removes its frame', healthy.framesLeft === 0, `frames left: ${healthy.framesLeft}`);

  const broken = await page.evaluate(() =>
    window.__uc.checkPage(
      {
        'index.html': `<!DOCTYPE html>\n<html>\n<head><title>Broken</title></head>\n<body>\n<p>text</p>\n<script>\n  console.error('logged by the page');\n  const button = document.getElementById('missing');\n  button.addEventListener('click', () => {});\n</script>\n<script src="app.js"></script>\n<img src="nowhere.png">\n</body>\n</html>`,
        'app.js': `function start() {\n  undefinedFunction();\n}\nstart();`,
      },
      'index.html',
      400,
    ),
  );
  const brokenLines = texts(broken.logs);
  check(
    'checkPage returns an uncaught error, and the console error before it',
    broken.ok === false && typeof broken.error === 'string' && /^Uncaught TypeError: Cannot read properties of null/.test(broken.error) && brokenLines[1] === 'error: logged by the page',
    show(broken),
  );
  check('checkPage reports the second uncaught error and the image that is missing', brokenLines.some((t) => /Uncaught ReferenceError: undefinedFunction is not defined/.test(t)) && brokenLines.some((t) => /nowhere\.png/.test(t)), show(brokenLines));
  check('the error in the inline script points at line 9 of index.html', /index\.html:9(:\d+)?/.test(broken.error ?? ''), broken.error);
  check('the error in app.js points at line 2 of app.js', brokenLines.some((t) => /app\.js:2(:\d+)?/.test(t)), show(brokenLines));

  const dialogs = await page.evaluate(() =>
    window.__uc.checkPage({ 'index.html': `<html><head></head><body><script>alert('hello'); console.log('confirm said ' + confirm('sure?')); console.log('still running');</script></body></html>` }, 'index.html', 300),
  );
  check('a hidden check never opens a dialog: alert and confirm become log lines', show(texts(dialogs.logs)) === show(['info: alert: hello', 'info: confirm: sure? (answered no)', 'log: confirm said false', 'log: still running']), show(dialogs));

  const noPage = await page.evaluate(() => window.__uc.checkPage({ 'a.txt': 'x' }, 'index.html'));
  check('checkPage says so when there is no such page', noPage.ok === false && /was not found/.test(noPage.error ?? ''), show(noPage));

  /* ───────── a preview through mountSandbox, as the app shows it ───────── */

  const preview = await page.evaluate(
    (secret) =>
      window.__uc.showPreview(
        {
          'site/index.html': `<!DOCTYPE html>\n<html>\n<head>\n<link rel="stylesheet" href="css/site.css">\n</head>\n<body>\n<h1 id="title">Preview</h1>\n<img id="dot" src="img/dot.svg" alt="">\n<a id="next" href="about.html">About</a>\n<a id="up" href="../docs/guide.html#top">Guide</a>\n<script>\n  console.log('hello from the page');\n  console.log('origin=' + self.origin);\n  const tries = {\n    localStorage: () => localStorage.getItem('uc-secret'),\n    sessionStorage: () => sessionStorage.getItem('uc-secret'),\n    cookie: () => document.cookie,\n    parentStorage: () => parent.localStorage.getItem('uc-secret'),\n    parentDocument: () => parent.document.body.innerHTML,\n    topLocation: () => top.location.href,\n    indexedDB: () => indexedDB.open('uc-secret-db'),\n  };\n  for (const [name, attempt] of Object.entries(tries)) {\n    try { console.log(name + '=' + JSON.stringify(String(attempt()))); } catch (e) { console.log(name + ' refused: ' + e.name); }\n  }\n  parent.postMessage({ source: 'uc-preview', token: 'guessed-token', level: 'log', text: 'forged' }, '*');\n  parent.postMessage({ level: 'log', text: 'no token at all' }, '*');\n</script>\n<script type="module">\n  import { describe } from './js/describe.js';\n  const r = await fetch('data/items.json');\n  console.log(describe(await r.json()));\n  console.log('colour=' + getComputedStyle(document.getElementById('title')).color);\n  const img = document.getElementById('dot');\n  await img.decode().catch(() => {});\n  console.log('image width=' + img.naturalWidth);\n</script>\n</body>\n</html>`,
          'site/css/site.css': `@import "base.css";\nh1 { background: url(../img/dot.svg); }`,
          'site/css/base.css': `h1 { color: rgb(10, 20, 30); }`,
          'site/img/dot.svg': `<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"><circle cx="3.5" cy="3.5" r="3"/></svg>`,
          'site/js/describe.js': `export const describe = (items) => 'fetched ' + items.length + ' items';`,
          'site/data/items.json': `[1, 2, 3, 4]`,
          'site/about.html': `<html><body>About</body></html>`,
          'notes.txt': secret,
        },
        'site/index.html',
      ),
    SECRET,
  );
  const previewLines = texts(preview.logs);
  check('a preview built by buildPreview shows in a frame set up with mountSandbox', previewLines.includes('log: hello from the page'), show(preview));
  check(
    'the frame carries the sandbox attribute from contracts.ts, without allow-same-origin, and is not a srcdoc frame',
    preview.sandbox === (await page.evaluate(() => window.__uc.sandboxAttribute)) && !preview.sandbox.includes('allow-same-origin') && preview.hasSrcdoc === false && /sandbox\.html\?v=/.test(preview.src ?? ''),
    show({ sandbox: preview.sandbox, src: preview.src, srcdoc: preview.hasSrcdoc }),
  );
  check('its console.log reaches readMessage with the right token', preview.logs.length >= 10 && preview.logs.every((l) => typeof l.text === 'string' && typeof l.time === 'number'), show(previewLines));
  check('the same messages are dropped with a wrong token', preview.acceptedWithWrongToken === 0 && preview.received > preview.logs.length, `accepted with a wrong token: ${preview.acceptedWithWrongToken}, received: ${preview.received}`);
  check('messages forged by the page with another token, or with none, are dropped', !previewLines.some((t) => t.includes('forged') || t.includes('no token at all')), show(previewLines));
  check('code in the frame sees self.origin === "null"', previewLines.includes('log: origin=null'), show(previewLines));
  check(
    'the frame cannot read the parent\'s localStorage, sessionStorage, cookies, document or IndexedDB',
    ['localStorage', 'sessionStorage', 'cookie', 'parentStorage', 'parentDocument', 'indexedDB'].every((name) => previewLines.some((t) => t.startsWith(`log: ${name} refused: SecurityError`))) &&
      !show(preview).includes(SECRET),
    show(previewLines),
  );
  check('the frame cannot read the address of the app page either', previewLines.some((t) => t.startsWith('log: topLocation refused: SecurityError')), show(previewLines));
  check(
    'stylesheets (with @import), images, modules and fetch() of a project file all work inside the frame',
    previewLines.includes('log: fetched 4 items') && previewLines.includes('log: colour=rgb(10, 20, 30)') && previewLines.includes('log: image width=7'),
    show(previewLines),
  );
  check('a text file that the page never asked for is not readable from the frame', !show(preview).includes(SECRET));

  const frame = page.frames().find((f) => /\/sandbox\.html\?v=/.test(f.url()));
  if (frame) {
    await frame.click('#next');
    await frame.click('#up');
    await page.waitForTimeout(200);
  }
  const afterClicks = await page.evaluate(() => window.__uc.preview().opened);
  check('a click on a link to another page of the project asks the app to open it', show(afterClicks) === show(['site/about.html', 'docs/guide.html']), show(afterClicks));
  check('the frame stayed on the sandbox page after those clicks', frame !== undefined && /\/sandbox\.html\?v=/.test(frame.url()), frame?.url() ?? 'no frame');

  // A script that moves the page cannot be stopped from inside a sandbox. The page must at least say so.
  const moving = await page.evaluate(() =>
    window.__uc.showPreview(
      {
        'shop/index.html': `<html><head></head><body><button id="route" onclick="history.pushState({}, '', '#/cart'); console.log('router moved')">Cart</button><a id="top" href="#route">Top</a><button id="go" onclick="location.href = 'thanks.html?order=7'">Buy</button></body></html>`,
        'shop/thanks.html': `<html><body>Thanks</body></html>`,
      },
      'shop/index.html',
      600,
    ),
  );
  const shop = page.frames().find((f) => /\/sandbox\.html\?v=/.test(f.url()) && f !== frame && !f.isDetached());
  if (shop) {
    await shop.click('#route');
    await shop.click('#top');
    const stayed = /\/sandbox\.html\?v=/.test(shop.url());
    await shop.click('#go');
    await page.waitForTimeout(400);
    const after = await page.evaluate(() => window.__uc.preview());
    check('moves inside the page (an anchor, a pushState router) work and ask the app for nothing', stayed && texts(after.logs).includes('log: router moved') && after.opened.length === 0, show(after));
    check('when a script sends the page to another address, the preview says what happened', texts(after.logs).some((t) => t.startsWith('warn: The page moved itself to another address')), show(texts(after.logs)));
  }
  check('the second preview was shown', shop !== undefined && moving.sandbox !== null);

  /* ───────── sandbox.html on its own ───────── */

  const lone = await context.newPage();
  await lone.goto(`${origin}/sandbox.html`);
  const loneText = await lone.evaluate(() => document.documentElement.textContent);
  check('sandbox.html opened directly says it only works inside the app', loneText.includes('This page only works inside the app.'), loneText);
  await lone.evaluate(() => {
    window.postMessage({ source: 'uc-host', html: '<script>document.title = "RAN"</script><p id="injected">x</p>' }, '*');
  });
  await lone.waitForTimeout(300);
  const loneState = await lone.evaluate(() => ({ title: document.title, injected: document.getElementById('injected') !== null }));
  check('and it runs nothing it is sent', loneState.title === 'Nothing to see here' && loneState.injected === false, show(loneState));
  await lone.close();

  const animated = await page.evaluate(() =>
    window.__uc.checkPage({ 'index.html': `<html><head></head><body><script>let frames = 0; function tick() { if (++frames === 3) console.log('drew 3 frames'); else requestAnimationFrame(tick); } requestAnimationFrame(tick);</script></body></html>` }, 'index.html', 400),
  );
  check('drawing code that waits for animation frames still runs in the hidden frame', texts(animated.logs).includes('log: drew 3 frames'), show(animated));

  // Errors thrown by project code stay inside the sandbox: the app page itself saw none of them.
  const ownErrors = await page.evaluate(() => window.__uc.ownErrors);
  check('no error of the sandboxed code surfaced in the app page itself', ownErrors.length === 0, show(ownErrors));
  check('the sandboxed frames did throw the errors this test planted', pageErrors.some((e) => e.includes('undefinedFunction')) && pageErrors.some((e) => e.includes('nobody caught this')), show(pageErrors));

  failed = results.some((r) => !r.ok);
  console.log(`\n${results.filter((r) => r.ok).length} of ${results.length} checks passed.`);
} catch (e) {
  console.error('\nThe test could not finish:', e);
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
