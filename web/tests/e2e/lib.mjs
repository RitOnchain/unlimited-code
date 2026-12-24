/**
 * Shared pieces of the browser tests: a static server for the built site, the scripted model server,
 * and a browser. Everything listens on 127.0.0.1, and the browser may not reach anything else.
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startMock } from '../mock-llm.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const DIST = resolve(HERE, '../../dist');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/** Serves web/dist the way a static host does. Resolves with { url, close }. */
export function serveDist(root = DIST) {
  if (!existsSync(join(root, 'index.html'))) throw new Error(`No built site at ${root}. Run "npm run build" first.`);
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    const file = normalize(join(root, path.endsWith('/') ? `${path}index.html` : path));
    if (file !== root && !file.startsWith(root + sep)) {
      res.writeHead(403).end();
      return;
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    createReadStream(file).pipe(res);
  });
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      done({ url: `http://127.0.0.1:${port}/`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

export const SIZES = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  small: { viewport: { width: 320, height: 568 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
};

/** Starts the site, the scripted model server and a browser. */
export async function startAll() {
  const site = await serveDist();
  const mock = await startMock();
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  return {
    site,
    mock,
    browser,
    /** A fresh visitor: empty storage, the given screen size. Collects console and page errors in `errors`. */
    async visitor(size = 'phone', options = {}) {
      const context = await browser.newContext({ ...SIZES[size], colorScheme: 'dark', ...options });
      // the tests must never depend on the internet, and must notice if the page tries to use it
      const blocked = [];
      await context.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.protocol === 'data:' || url.protocol === 'blob:') return route.continue();
        blocked.push(route.request().url());
        return route.abort();
      });
      const page = await context.newPage();
      const errors = [];
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text());
      });
      page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
      return { context, page, errors, blocked };
    },
    async close() {
      await browser.close();
      await mock.close();
      await site.close();
    },
  };
}

/** True when the page can be scrolled sideways: something is wider than the screen. */
export const scrollsSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
