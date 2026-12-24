import vm from 'node:vm';
import { describe, expect, test } from 'vitest';
import { pageBridgeScript, runnerDocument, type PageBridgeConfig } from './bridgeScript';
import { readFrameMessage, readMessage } from './messages';
import { scriptUrl } from './modules';

const TOKEN = '00112233445566778899aabbccddeeff';

type Handler = (event: Record<string, unknown>) => void;

/** Runs the real bridge text in a pretend page and records what it posts to the app. */
function page(config: Partial<PageBridgeConfig> = {}, href = 'https://app.example/base/sandbox.html?v=1') {
  const posted: Record<string, unknown>[] = [];
  const windowHandlers = new Map<string, Handler[]>();
  const documentHandlers = new Map<string, Handler[]>();
  const fetched: string[] = [];
  const nativeConsole: unknown[][] = [];
  const on = (map: Map<string, Handler[]>) => (type: string, fn: Handler) => void map.set(type, [...(map.get(type) ?? []), fn]);
  const context: Record<string, unknown> = {
    parent: { postMessage: (message: Record<string, unknown>) => posted.push(JSON.parse(JSON.stringify(message)) as Record<string, unknown>) },
    console: { log: (...args: unknown[]) => nativeConsole.push(args), info() {}, warn() {}, error() {}, debug() {} },
    location: { href },
    document: { baseURI: href, addEventListener: on(documentHandlers) },
    addEventListener: on(windowHandlers),
    fetch: async (input: unknown) => {
      fetched.push(String(input));
      return new Response('from the network');
    },
    setTimeout,
    clearTimeout,
    performance,
    Response,
    Request,
    URL,
    Promise,
    Date,
    atob,
    alert: () => 'real alert',
  };
  context.window = context;
  vm.createContext(context);
  const source = pageBridgeScript({ token: TOKEN, entry: 'site/index.html', files: {}, inline: [], headless: false, ...config });
  vm.runInContext(source, context, { filename: 'uc-bridge.js' });
  const run = (code: string): unknown => vm.runInContext(code, context);
  const fire = (map: Map<string, Handler[]>, type: string, event: Record<string, unknown>): void => {
    for (const fn of map.get(type) ?? []) fn(event);
  };
  return {
    posted,
    fetched,
    nativeConsole,
    source,
    run,
    logs: () => posted.flatMap((m) => (typeof m.level === 'string' ? [`${String(m.level)}: ${String(m.text)}`] : [])),
    window: (type: string, event: Record<string, unknown>) => fire(windowHandlers, type, event),
    document: (type: string, event: Record<string, unknown>) => fire(documentHandlers, type, event),
  };
}

describe('the page bridge', () => {
  test('is one line of script that cannot close its own script element', () => {
    const { source } = page({ files: { 'a.json': '</script><script>alert(1)</script>' } });
    const lines = source.split('\n');
    expect(lines.length).toBe(2);
    expect(lines[1]).toBe('//# sourceURL=uc-bridge.js');
    expect(source.toLowerCase()).not.toContain('</script');
    expect(source).not.toContain('<!--');
  });

  test('announces itself and signs every message with the token', () => {
    const p = page();
    expect(p.posted[0]).toEqual({ event: 'start', source: 'uc-preview', token: TOKEN });
    p.run('console.log("hello")');
    for (const message of p.posted) expect(message).toMatchObject({ source: 'uc-preview', token: TOKEN });
    expect(readMessage(p.posted[1], TOKEN)).toMatchObject({ kind: 'log', log: { level: 'log', text: 'hello' } });
    expect(readMessage(p.posted[1], 'another-token')).toBeNull();
  });

  test('forwards console calls at their level and still calls the real console', () => {
    const p = page();
    p.run('console.log("a", 1, true, null, undefined); console.info("b"); console.warn("c"); console.error("d"); console.debug("e")');
    expect(p.logs()).toEqual(['log: a 1 true null undefined', 'info: b', 'warn: c', 'error: d', 'log: e']);
    expect(p.nativeConsole).toEqual([['a', 1, true, null, undefined]]);
  });

  test('writes values as text safely', () => {
    const p = page();
    p.run(`
      const loop = { name: 'loop' }; loop.self = loop;
      console.log({ a: 1, b: 'two', c: [1, 2, { d: null }] });
      console.log([1, 'x', [2]], new Map([['k', 1]]), new Set([1, 2]));
      console.log(loop);
      console.log(function named() {}, () => {}, Symbol('s'), 10n);
      console.log(new Date(0), /re/g);
      console.log(new Error('boom').message, Object.create(null));
      console.log({ get bad() { throw new Error('getter'); } });
      console.log('%s is %d years and %i', 'Sam', 30.5, 7.9, 'extra');
      console.log('%cstyled', 'color: red', 'after');
      console.log('100%', 'done');
      console.assert(1 === 1, 'fine');
      console.assert(false, 'this is', 'wrong');
    `);
    expect(p.logs()).toEqual([
      'log: {a: 1, b: "two", c: [1, 2, {d: null}]}',
      'log: [1, "x", [2]] Map(1) {"k" => 1} Set(2) {1, 2}',
      'log: {name: "loop", self: [Circular]}',
      'log: [Function named] [Function] Symbol(s) 10n',
      'log: 1970-01-01T00:00:00.000Z /re/g',
      'log: boom {}',
      'log: [object Object]',
      'log: Sam is 30 years and 7 extra',
      'log: styled after',
      'log: 100% done',
      'error: Assertion failed: this is wrong',
    ]);
  });

  test('cuts each message at 2,000 characters', () => {
    const p = page();
    p.run('console.log("x".repeat(100000)); console.log(new Array(5000).fill("item"))');
    for (const message of p.posted.slice(1)) expect(String(message.text).length).toBeLessThanOrEqual(2000);
    expect(String(p.posted[1]?.text).endsWith('…')).toBe(true);
  });

  test('lets at most 200 messages a second out, and says how many it held back', async () => {
    const p = page();
    p.run('for (let i = 0; i < 1000; i++) console.log("line " + i)');
    expect(p.logs().length).toBe(200);
    expect(p.logs()[199]).toBe('log: line 199');
    await new Promise((resolve) => setTimeout(resolve, 1050));
    p.run('console.log("later")');
    expect(p.logs().slice(200)).toEqual(['warn: 800 more messages were not shown: too many at once.', 'log: later']);
  });

  test('reports uncaught errors and rejected promises', () => {
    const p = page();
    const error = new TypeError('x is not a function');
    error.stack = 'TypeError: x is not a function\n    at run (https://app.example/base/sandbox.html?v=1:12:5)';
    p.window('error', { message: 'Uncaught TypeError: x is not a function', error, filename: 'https://app.example/base/sandbox.html?v=1', lineno: 12, colno: 5 });
    p.window('error', { message: 'Script error.', filename: '', lineno: 0 });
    p.window('unhandledrejection', { reason: new Error('no network') });
    p.window('unhandledrejection', { reason: 'just text' });
    const errors = p.posted.filter((m) => m.level === 'error');
    expect(errors.map((m) => m.uncaught)).toEqual([true, true, true, true]);
    // the frame's own address is replaced by the page's name
    expect(errors[0]?.text).toBe('Uncaught TypeError: x is not a function\n    at run (site/index.html:12:5)');
    expect(errors[1]?.text).toBe('Uncaught Script error.');
    expect(String(errors[2]?.text)).toMatch(/^Uncaught \(in promise\) Error: no network/);
    expect(errors[3]?.text).toBe('Uncaught (in promise) just text');
    expect(readFrameMessage(errors[0], TOKEN)).toMatchObject({ kind: 'log', uncaught: true });
  });

  test('explains require() to someone who expected Node.js', () => {
    const p = page();
    p.window('error', { message: 'Uncaught ReferenceError: require is not defined', filename: 'x', lineno: 1 });
    expect(String(p.posted.at(-1)?.text)).toContain('Use import and export.');
  });

  test('reports files that fail to load', () => {
    const p = page();
    const attrs: Record<string, string> = { src: 'data:image/png;base64,AAAA', 'data-uc-src': 'img/logo.png' };
    p.window('error', { target: { tagName: 'IMG', getAttribute: (name: string) => attrs[name] ?? null } });
    p.window('error', { target: { tagName: 'SCRIPT', getAttribute: (name: string) => (name === 'src' ? 'missing.js' : null) } });
    expect(p.logs()).toEqual(['error: Could not load <img> img/logo.png.', 'error: Could not load <script> missing.js.']);
    expect(p.posted.at(-1)?.uncaught).toBeUndefined();
  });

  test('names the project file in errors from bundled modules', () => {
    const p = page();
    const url = scriptUrl('export const a = 1;\n'.repeat(400), 'src/my app/util.js');
    p.run(`console.error(${JSON.stringify(`Error: bad\n    at f (${url}:3:7)\n    at ${url}:9:1`)})`);
    expect(p.logs()).toEqual(['error: Error: bad\n    at f (src/my app/util.js:3:7)\n    at src/my app/util.js:9:1']);
    p.run('console.log("data:text/javascript;base64,AAAA and data:text/javascript;base64,not-base64!")');
    expect(p.logs()[1]).toBe('log: script and script-base64!');
  });

  test('answers fetch() of small project files and says so when a file is not there', async () => {
    const p = page({ files: { 'site/data.json': '{"n":1}', 'shared/list.csv': 'a,b', 'site/pic.svg': '<svg/>' } });
    const read = async (code: string): Promise<unknown> => p.run(`(async () => { const r = await ${code}; return [r.status, r.headers.get('content-type'), await r.text()]; })()`);
    expect(await read('fetch("data.json")')).toEqual([200, 'application/json; charset=utf-8', '{"n":1}']);
    expect(await read('fetch("./data.json?cache=1#x")')).toEqual([200, 'application/json; charset=utf-8', '{"n":1}']);
    expect(await read('fetch("../shared/list.csv")')).toEqual([200, 'text/csv; charset=utf-8', 'a,b']);
    expect(await read('fetch("/shared/list.csv")')).toEqual([200, 'text/csv; charset=utf-8', 'a,b']);
    expect(await read('fetch(new URL("pic.svg", document.baseURI))')).toEqual([200, 'image/svg+xml; charset=utf-8', '<svg/>']);
    expect(await read('fetch(new Request("https://app.example/base/data.json"))')).toEqual([200, 'application/json; charset=utf-8', '{"n":1}']);
    expect(await read('fetch("missing.json")')).toEqual([404, 'text/plain;charset=UTF-8', 'Not found']);
    expect(p.logs()).toEqual(['warn: fetch: site/missing.json is not available in the preview. Only small text files of the project can be fetched.']);
    expect(p.fetched).toEqual([]);

    expect(await read('fetch("https://api.example.com/items")')).toEqual([200, 'text/plain;charset=UTF-8', 'from the network']);
    expect(await read('fetch("data.json", { method: "POST", body: "x" })')).toEqual([200, 'text/plain;charset=UTF-8', 'from the network']);
    expect(await read('fetch("../../outside.json")')).toEqual([200, 'text/plain;charset=UTF-8', 'from the network']);
    expect(p.fetched).toEqual(['https://api.example.com/items', 'data.json', '../../outside.json']);
  });

  test('asks the app to open a project page when its link is clicked', () => {
    const p = page();
    const click = (href: string, extra: Record<string, unknown> = {}): boolean => {
      let prevented = false;
      const a = { getAttribute: (name: string) => (name === 'href' ? href : null), hasAttribute: () => false };
      p.document('click', { button: 0, defaultPrevented: false, preventDefault: () => (prevented = true), target: { closest: () => a }, ...extra });
      return prevented;
    };
    expect(click('about.html')).toBe(true);
    expect(click('../docs/guide.html?x=1#top')).toBe(true);
    expect(click('/index.html')).toBe(true);
    expect(click('pages/my%20page.html')).toBe(true);
    expect(p.posted.slice(1)).toEqual([
      { open: 'site/about.html', source: 'uc-preview', token: TOKEN },
      { open: 'docs/guide.html', source: 'uc-preview', token: TOKEN },
      { open: 'index.html', source: 'uc-preview', token: TOKEN },
      { open: 'site/pages/my page.html', source: 'uc-preview', token: TOKEN },
    ]);
    expect(readMessage(p.posted[1], TOKEN)).toEqual({ kind: 'open', path: 'site/about.html' });
    const before = p.posted.length;
    // links to the web, in-page anchors, modified clicks and clicks the page handled itself are left alone
    expect(click('https://example.com/')).toBe(false);
    expect(click('#section')).toBe(false);
    expect(click('mailto:someone@example.com')).toBe(false);
    expect(click('../../outside.html')).toBe(false);
    expect(click('about.html', { ctrlKey: true })).toBe(false);
    expect(click('about.html', { defaultPrevented: true })).toBe(false);
    expect(click('about.html', { button: 1 })).toBe(false);
    expect(p.posted.length).toBe(before);
  });

  test('stops a form from navigating the frame away', () => {
    const p = page();
    const submit = (action: string | null, handled = false): boolean => {
      let prevented = false;
      p.document('submit', { defaultPrevented: handled, preventDefault: () => (prevented = true), target: { getAttribute: () => action } });
      return prevented;
    };
    expect(submit(null)).toBe(true);
    expect(submit('thanks.html')).toBe(true);
    expect(submit('https://formspree.example/f/abc')).toBe(false);
    expect(submit('thanks.html', true)).toBe(false);
    expect(p.logs().length).toBe(2);
  });

  test('tells the app when the page has loaded', () => {
    const p = page();
    p.window('load', {});
    expect(readFrameMessage(p.posted.at(-1), TOKEN)).toEqual({ kind: 'event', event: 'loaded' });
  });

  test('a visible preview keeps real dialogs; a hidden check turns them into log lines', () => {
    const visible = page();
    expect(visible.run('alert("hi")')).toBe('real alert');
    expect(visible.logs()).toEqual([]);

    const hidden = page({ headless: true });
    expect(hidden.run('[alert("hi"), confirm("sure?"), prompt("name?"), window.open("x.html"), typeof requestAnimationFrame]')).toEqual([undefined, false, null, null, 'function']);
    expect(hidden.logs()).toEqual([
      'info: alert: hi',
      'info: confirm: sure? (answered no)',
      'info: prompt: name? (not answered)',
      'info: window.open was called. The check does not open windows.',
    ]);
  });

  test('drops line numbers it cannot trust for scripts written into the page', () => {
    // In this pretend browser the probe finds line 1, so numbers are kept.
    const trusted = page({ inline: ['site/index.html', 'js/app.js'] });
    trusted.run('console.log("at js/app.js:14:3 and site/index.html:7")');
    expect(trusted.logs()).toEqual(['log: at js/app.js:14:3 and site/index.html:7']);
  });
});

describe('the script runner document', () => {
  test('is a complete page whose scripts parse, with the token and the module inside', () => {
    const moduleUrl = scriptUrl('console.log("</script>")', 'run.js');
    const html = runnerDocument(TOKEN, moduleUrl, 'src/<run>.js');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html.match(/<script>/g)?.length).toBe(1);
    expect(html.match(/<\/script>/g)?.length).toBe(1);
    expect(html).toContain('<title>src/run.js</title>');
    const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
    expect(() => new vm.Script(script)).not.toThrow();

    // run the host script with a pretend Worker to get the worker's own source, and check that it parses too
    const posted: unknown[] = [];
    let workerSource = '';
    const context = {
      parent: { postMessage: (m: unknown) => posted.push(m) },
      URL: { createObjectURL: (blob: { parts: string[] }) => ((workerSource = blob.parts.join('')), 'blob:null/1') },
      Blob: class {
        constructor(readonly parts: string[]) {}
      },
      Worker: class {
        onmessage: ((e: { data: unknown }) => void) | null = null;
        constructor(readonly url: string) {
          setTimeout(() => {
            this.onmessage?.({ data: { event: 'start' } });
            this.onmessage?.({ data: { level: 'log', text: 'from the worker' } });
            this.onmessage?.({ data: { level: 'log', text: 42 } });
            this.onmessage?.({ data: 'junk' });
            this.onmessage?.({ data: { event: 'done' } });
          }, 0);
        }
      },
      setTimeout,
    };
    vm.runInNewContext(script, context);
    expect(() => new vm.Script(workerSource)).not.toThrow();
    expect(workerSource).toContain(JSON.stringify(moduleUrl));
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        expect(posted).toEqual([
          { event: 'start', source: 'uc-preview', token: TOKEN },
          { level: 'log', text: 'from the worker', source: 'uc-preview', token: TOKEN },
          { event: 'done', source: 'uc-preview', token: TOKEN },
        ]);
        resolve();
      }, 20),
    );
  });

  test('the worker runs the module, reports output and errors, and says when it is done', async () => {
    const html = runnerDocument(TOKEN, 'data:text/javascript;base64,AAAA', 'run.js');
    const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
    let workerSource = '';
    vm.runInNewContext(script, {
      parent: { postMessage() {} },
      URL: { createObjectURL: (blob: { parts: string[] }) => ((workerSource = blob.parts.join('')), 'blob:x') },
      Blob: class {
        constructor(readonly parts: string[]) {}
      },
      Worker: class {},
    });

    const run = async (body: string): Promise<Record<string, unknown>[]> => {
      const out: Record<string, unknown>[] = [];
      const handlers = new Map<string, Handler[]>();
      const self: Record<string, unknown> = {
        postMessage: (m: Record<string, unknown>) => out.push(m),
        addEventListener: (type: string, fn: Handler) => void handlers.set(type, [...(handlers.get(type) ?? []), fn]),
        console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
        location: { href: 'blob:null/worker' },
        setTimeout, clearTimeout, setInterval, clearInterval, Promise, Date, atob,
        fetch: async () => new Response('ok'),
      };
      self.self = self;
      vm.createContext(self);
      // stand in for import(): run the test's code as the module
      const source = workerSource.replace('import(cfg.module)', `(async () => { ${body} })()`);
      vm.runInContext(source, self);
      await new Promise((resolve) => setTimeout(resolve, 400));
      return out;
    };

    expect(await run('console.log("one"); console.warn("two");')).toEqual([{ event: 'start' }, { level: 'log', text: 'one' }, { level: 'warn', text: 'two' }, { event: 'done' }]);
    const failing = await run('console.log("before"); throw new RangeError("too big");');
    expect(failing[2]).toMatchObject({ level: 'error', uncaught: true });
    expect(String(failing[2]?.text)).toMatch(/^Uncaught RangeError: too big/);
    expect(failing.at(-1)).toEqual({ event: 'done' });
    // waits for timers and requests the script started
    const later = await run('setTimeout(() => console.log("after a timer"), 100); const r = await fetch("x"); console.log(await r.text());');
    expect(later.map((m) => m.text ?? m.event)).toEqual(['start', 'ok', 'after a timer', 'done']);
    // a cleared timer does not hold the run open; an interval that is never cleared does
    expect((await run('const t = setTimeout(() => console.log("never"), 5000); clearTimeout(t);')).at(-1)).toEqual({ event: 'done' });
    expect((await run('setInterval(() => {}, 50);')).some((m) => m.event === 'done')).toBe(false);
    expect((await run('require("fs")')).some((m) => String(m.text).includes('Use import and export.'))).toBe(true);
  });
});
