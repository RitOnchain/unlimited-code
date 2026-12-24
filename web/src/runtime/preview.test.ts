// @vitest-environment happy-dom
// @vitest-environment-options { "settings": { "handleDisabledFileLoadingAsSuccess": true } }
import { describe, expect, test } from 'vitest';
import { SANDBOX } from '../contracts';
import { createRuntime } from './index';
import { readMessage } from './messages';
import { scanImports } from './modules';
import { buildPreview, findPreviewEntry, localPath } from './preview';
import { MemoryWorkspace } from './testing/memoryWorkspace';

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const PNG_URL = `data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`;

function decodeModule(url: string): string {
  const prefix = 'data:text/javascript;base64,';
  expect(url.startsWith(prefix)).toBe(true);
  return new TextDecoder().decode(Uint8Array.from(atob(url.slice(prefix.length)), (c) => c.charCodeAt(0)));
}

async function build(files: Record<string, string | Uint8Array>, entry = 'index.html') {
  const ws = new MemoryWorkspace(files);
  const result = await buildPreview(ws, entry);
  const doc = new DOMParser().parseFromString(result.html, 'text/html');
  return { ...result, doc, ws };
}

/** The settings object the bridge script was given. */
function bridgeConfig(doc: Document): { token: string; entry: string; files: Record<string, string>; inline: string[]; headless: boolean } {
  const text = doc.head.querySelector('script')?.textContent ?? '';
  const start = text.lastIndexOf('})(') + 3;
  return JSON.parse(text.slice(start, text.lastIndexOf(');'))) as ReturnType<typeof bridgeConfig>;
}

describe('buildPreview', () => {
  test('returns a whole document, a fresh token, and puts the bridge first', async () => {
    const page = '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>Hi</title></head><body><h1>Hello</h1></body></html>';
    const a = await build({ 'index.html': page });
    const b = await build({ 'index.html': page });
    expect(a.html.startsWith('<!DOCTYPE html>\n<html lang="en">')).toBe(true);
    expect(a.doc.querySelector('h1')?.textContent).toBe('Hello');
    expect(a.doc.title).toBe('Hi');
    expect(a.warnings).toEqual([]);
    expect(a.token).toMatch(/^[0-9a-f]{32}$/);
    expect(a.token).not.toBe(b.token);

    const first = a.doc.head.firstElementChild;
    expect(first?.tagName).toBe('SCRIPT');
    expect(first?.textContent).toContain('uc-preview');
    expect(bridgeConfig(a.doc)).toMatchObject({ token: a.token, entry: 'index.html', headless: false, files: {} });
    // the bridge must not be on the first line: that is how it learns how the browser counts lines
    expect(a.html.split('\n')[0]).toBe('<!DOCTYPE html>');
  });

  test('carries no content security policy and never loosens the sandbox', async () => {
    const { html, doc } = await build({ 'index.html': '<html><head></head><body><script>console.log(1)</script></body></html>' });
    expect(doc.querySelector('meta[http-equiv]')).toBeNull();
    expect(html.toLowerCase()).not.toContain('content-security-policy');
    expect(html).not.toContain('allow-same-origin');
    expect(SANDBOX.split(' ')).not.toContain('allow-same-origin');
    // a page without a doctype stays without one, so it is laid out as its author saw it
    expect(html.startsWith('\n<html>')).toBe(true);
  });

  test('puts local stylesheets inline, with their images, fonts and imports', async () => {
    const { doc, warnings } = await build({
      'index.html': '<html><head><link rel="stylesheet" href="css/site.css" media="screen"><link rel="stylesheet" href="https://cdn.example.com/x.css"><link rel="icon" href="img/dot.png"><link rel="preload" href="css/site.css" as="style"></head><body></body></html>',
      'css/site.css': `@import "base.css";\n@import url('https://fonts.example.com/f.css');\nbody { background: url(../img/dot.png) no-repeat; }\n.a { background: url("../img/dot.png"); }\n.b { background: url('https://example.com/remote.png'); }\n.c { background: url(data:image/gif;base64,R0lGOD); }\n.d { content: "</style><script>alert(1)</script>"; }`,
      'css/base.css': '@import "site.css";\n:root { --ink: #222; }',
      'img/dot.png': PNG,
    });
    const style = doc.querySelector('style[data-uc-src="css/site.css"]');
    const css = style?.textContent ?? '';
    expect(style?.getAttribute('media')).toBe('screen');
    expect(css).toContain(':root { --ink: #222; }');
    expect(css).toContain(`@import url('https://fonts.example.com/f.css');`);
    expect(css).toContain(`body { background: url("${PNG_URL}") no-repeat; }`);
    expect(css).toContain(`.a { background: url("${PNG_URL}"); }`);
    expect(css).toContain(`url('https://example.com/remote.png')`);
    expect(css).toContain('url(data:image/gif;base64,R0lGOD)');
    expect(css.toLowerCase()).not.toContain('</style');
    expect(doc.querySelectorAll('style').length).toBe(1);
    expect(doc.querySelector('link[rel="stylesheet"]')?.getAttribute('href')).toBe('https://cdn.example.com/x.css');
    expect(doc.querySelector('link[rel="icon"]')?.getAttribute('href')).toBe(PNG_URL);
    expect(doc.querySelector('link[rel="preload"]')).toBeNull();
    expect(warnings).toEqual(['css/base.css imports css/site.css, which imports it back. That import is left out.']);
  });

  test('resolves url() in <style> blocks and style attributes too', async () => {
    const { doc } = await build({
      'pages/about.html': '<html><head><style>h1 { background: url(../img/dot.png); }</style></head><body><div style="background-image: url(\'../img/dot.png\')"></div></body></html>',
      'img/dot.png': PNG,
    }, 'pages/about.html');
    expect(doc.querySelector('style')?.textContent).toBe(`h1 { background: url("${PNG_URL}"); }`);
    expect(doc.querySelector('div')?.getAttribute('style')).toBe(`background-image: url("${PNG_URL}")`);
  });

  test('puts local classic scripts inline and leaves remote ones alone', async () => {
    const { doc, warnings } = await build({
      'index.html': '<html><head><script src="https://cdn.example.com/lib.js"></script><script src="js/app.js"></script><script src="js/missing.js"></script></head><body><p id="p"></p></body></html>',
      'js/app.js': `const html = "<p></p></script><!-- x -->";\ndocument.getElementById('p').textContent = 'ready';`,
    });
    const scripts = [...doc.querySelectorAll('script')];
    expect(scripts[1]?.getAttribute('src')).toBe('https://cdn.example.com/lib.js');
    const app = scripts[2];
    expect(app?.hasAttribute('src')).toBe(false);
    expect(app?.getAttribute('data-uc-src')).toBe('js/app.js');
    expect(app?.textContent).toContain(`document.getElementById('p').textContent = 'ready';`);
    expect(app?.textContent?.endsWith('\n//# sourceURL=js/app.js')).toBe(true);
    // the script's own text cannot close the element or open a comment
    expect(app?.textContent).toContain('<\\/script><\\!-- x -->');
    expect(scripts[3]?.getAttribute('src')).toBe('js/missing.js');
    expect(warnings).toEqual(['index.html loads js/missing.js, which was not found.']);
    expect(bridgeConfig(doc).inline).toEqual(['js/app.js']);
  });

  test('a deferred script still runs after the page is there', async () => {
    const { doc } = await build({
      'index.html': '<html><head><script src="a.js" defer></script><script src="b.js" async></script><script src="c.js"></script></head><body><main></main><script>window.last = true;</script></body></html>',
      'a.js': 'window.a = document.querySelector("main") !== null;',
      'b.js': 'window.b = 1;',
      'c.js': 'window.c = 1;',
    });
    expect([...doc.head.querySelectorAll('script')].map((s) => s.getAttribute('data-uc-src'))).toEqual([null, 'c.js']);
    const inBody = [...doc.body.querySelectorAll('script')];
    expect(inBody.map((s) => s.getAttribute('data-uc-src'))).toEqual([null, 'a.js', 'b.js']);
    expect(inBody[1]?.hasAttribute('defer')).toBe(false);
    expect(doc.body.lastElementChild).toBe(inBody[2]);
  });

  test('keeps the line numbers of inline scripts equal to the lines of the file', async () => {
    const source = '<!DOCTYPE html>\n<html>\n<head>\n<script>\nconst first = 1;\n</script>\n</head>\n<body>\n<p>text</p>\n<script>\n  console.log("line 11");\n  throw new Error("line 12");\n</script>\n</body>\n</html>';
    const { doc } = await build({ 'index.html': source });
    const [, one, two] = [...doc.querySelectorAll('script')];
    expect(one?.textContent?.split('\n')[4]).toBe('const first = 1;');
    expect(two?.textContent?.split('\n')[11]).toBe('  throw new Error("line 12");');
    expect(two?.textContent?.endsWith('\n//# sourceURL=index.html')).toBe(true);
    expect(bridgeConfig(doc).inline).toEqual(['index.html']);
  });

  test('bundles module scripts with everything they import', async () => {
    const { doc, warnings } = await build({
      'index.html': '<html><head></head><body><div id="app"></div><script type="module" src="./src/main.js"></script><script type="module">import { hello } from "./src/hello.js";\nhello("inline");</script></body></html>',
      'src/main.js': `import { hello } from './hello.js';\nimport { shout } from './util/text.js';\nhello(shout('main'));`,
      'src/hello.js': `import { shout } from './util/text.js';\nexport const hello = (who) => console.log(shout('hello ' + who));`,
      'src/util/text.js': `export const shout = (s) => s.toUpperCase();`,
    });
    expect(warnings).toEqual([]);
    const [main, inline] = [...doc.body.querySelectorAll('script')];
    expect(main?.getAttribute('type')).toBe('module');
    expect(main?.getAttribute('data-uc-src')).toBe('src/main.js');
    const mainCode = decodeModule(main?.getAttribute('src') ?? '');
    expect(mainCode).toContain(`hello(shout('main'));`);
    const [helloUrl, textUrl] = scanImports(mainCode).map((r) => r.value);
    expect(decodeModule(textUrl as string)).toBe('export const shout = (s) => s.toUpperCase();\n//# sourceURL=src/util/text.js');
    const helloCode = decodeModule(helloUrl as string);
    expect(scanImports(helloCode)[0]?.value).toBe(textUrl);

    // the inline module imports the very same address, so both scripts share one copy of hello.js
    const inlineRefs = scanImports(inline?.textContent ?? '');
    expect(inlineRefs[0]?.value).toBe(helloUrl);
    expect(inline?.textContent).toContain('hello("inline");');
    expect(doc.querySelector('script[type="importmap"]')).toBeNull();
  });

  test('compiles TypeScript and JSX, and maps packages to esm.sh with the version from package.json', async () => {
    const { doc, warnings } = await build({
      'index.html': '<html><head></head><body><div id="root"></div><script type="module" src="src/main.tsx"></script></body></html>',
      'src/main.tsx': `import { createRoot } from 'react-dom/client';\nimport { App } from './App';\nconst root: HTMLElement = document.getElementById('root')!;\ncreateRoot(root).render(<App title="Hi" />);`,
      'src/App.tsx': `import { useState } from 'react';\ninterface Props { title: string }\nexport function App({ title }: Props) {\n  const [n, setN] = useState<number>(0);\n  return <button onClick={() => setN(n + 1)}>{title} {n}</button>;\n}`,
      'package.json': JSON.stringify({ dependencies: { react: '^18.2.0', 'react-dom': '^18.2.0' }, devDependencies: { typescript: '^5.4.0' } }),
    });
    const main = decodeModule(doc.querySelector('script[data-uc-src="src/main.tsx"]')?.getAttribute('src') ?? '');
    expect(main).not.toContain(': HTMLElement');
    expect(main).toContain(`from 'react-dom/client'`);
    expect(main).toContain('_jsx(App');
    const app = decodeModule(scanImports(main).find((r) => r.value.startsWith('data:'))?.value ?? '');
    expect(app).not.toContain('interface Props');
    expect(app).toContain('useState(0)');
    expect(app.endsWith('//# sourceURL=src/App.tsx')).toBe(true);

    const map = doc.querySelector('script[type="importmap"]');
    expect(JSON.parse(map?.textContent ?? '')).toEqual({
      imports: {
        react: 'https://esm.sh/react@18',
        'react-dom/client': 'https://esm.sh/react-dom@18/client',
        'react/jsx-runtime': 'https://esm.sh/react@18/jsx-runtime',
      },
    });
    // the import map comes before every module script, right after the bridge
    expect(doc.head.children[1]).toBe(map);
    // the compiled JSX imports react/jsx-runtime first, so react is met before react-dom
    expect(warnings).toEqual(['loads react from esm.sh', 'loads react-dom from esm.sh']);
  });

  test('adds its packages to an import map the page already has', async () => {
    const { doc } = await build({
      'index.html': '<html><head><script type="importmap">{"imports":{"three":"https://cdn.example.com/three.js"},"scopes":{}}</script></head><body><script type="module">import * as THREE from "three";\nimport confetti from "canvas-confetti";</script></body></html>',
    });
    const maps = doc.querySelectorAll('script[type="importmap"]');
    expect(maps.length).toBe(1);
    expect(JSON.parse(maps[0]?.textContent ?? '')).toEqual({
      imports: { 'canvas-confetti': 'https://esm.sh/canvas-confetti', three: 'https://cdn.example.com/three.js' },
      scopes: {},
    });
  });

  test('turns local images, sound and video into data addresses', async () => {
    const { doc, warnings } = await build({
      'site/index.html': '<html><head></head><body><img id="a" src="img/a.png" srcset="img/a.png 1x, img/b%20big.png 2x, https://example.com/c.png 3x"><img id="r" src="https://example.com/r.png"><img id="m" src="img/missing.png"><video poster="/shared/poster.png"><source src="clip.mp4"></video><audio src="./snd/beep.mp3"></audio><svg><image href="img/a.png"></image></svg><a href="other.html">next</a></body></html>',
      'site/img/a.png': PNG,
      'site/img/b big.png': PNG,
      'shared/poster.png': PNG,
      'site/clip.mp4': new Uint8Array([0, 0, 0, 24]),
      'site/snd/beep.mp3': new Uint8Array([255, 251]),
    }, 'site/index.html');
    expect(doc.querySelector('#a')?.getAttribute('src')).toBe(PNG_URL);
    expect(doc.querySelector('#a')?.getAttribute('data-uc-src')).toBe('site/img/a.png');
    expect(doc.querySelector('#a')?.getAttribute('srcset')).toBe(`${PNG_URL} 1x, ${PNG_URL} 2x, https://example.com/c.png 3x`);
    expect(doc.querySelector('#r')?.getAttribute('src')).toBe('https://example.com/r.png');
    expect(doc.querySelector('#m')?.getAttribute('src')).toBe('img/missing.png');
    expect(doc.querySelector('video')?.getAttribute('poster')).toBe(PNG_URL);
    expect(doc.querySelector('source')?.getAttribute('src')).toBe('data:video/mp4;base64,AAAAGA==');
    expect(doc.querySelector('audio')?.getAttribute('src')).toBe('data:audio/mpeg;base64,//s=');
    expect(doc.querySelector('image')?.getAttribute('href')).toBe(PNG_URL);
    // links between pages are handled when they are clicked, not rewritten
    expect(doc.querySelector('a')?.getAttribute('href')).toBe('other.html');
    expect(warnings).toEqual(['site/index.html uses site/img/missing.png, which was not found.']);
  });

  test('leaves out files over 2 MB and says so', async () => {
    const { doc, warnings } = await build({
      'index.html': '<html><head></head><body><img src="huge.png"><img src="ok.png"></body></html>',
      'huge.png': new Uint8Array(2 * 1024 * 1024 + 1),
      'ok.png': PNG,
    });
    const [huge, ok] = [...doc.querySelectorAll('img')];
    expect(huge?.getAttribute('src')).toBe('huge.png');
    expect(ok?.getAttribute('src')).toBe(PNG_URL);
    expect(warnings).toEqual(['huge.png is larger than 2 MB and is left out of the preview.']);
  });

  test('gives fetch() the small text files of the project, and only when the page fetches', async () => {
    const files = {
      'index.html': '<html><head></head><body><script src="app.js"></script></body></html>',
      'app.js': 'fetch("data/items.json").then((r) => r.json()).then(console.log);',
      'data/items.json': '[1,2,3]',
      'notes.md': '# Notes',
      'table.csv': 'a,b',
      'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
      'big.json': `"${'x'.repeat(256 * 1024)}"`,
      'style.css': 'body{}',
      'photo.png': PNG,
      '.gitignore': 'secrets.json\n',
      'secrets.json': '{"key":"do not ship"}',
      'node_modules/pkg/package.json': '{}',
    };
    const fetching = await build(files);
    expect(bridgeConfig(fetching.doc).files).toEqual({
      'data/items.json': '[1,2,3]',
      'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
      'index.html': files['index.html'],
      'notes.md': '# Notes',
      'table.csv': 'a,b',
    });
    expect(fetching.html).not.toContain('do not ship');

    const quiet = await build({ ...files, 'app.js': 'console.log("no requests here");' });
    expect(bridgeConfig(quiet.doc).files).toEqual({});
    expect(quiet.ws.reads).not.toContain('notes.md');
  });

  test('stops adding data files at 2 MB in total', async () => {
    const files: Record<string, string> = { 'index.html': '<html><head></head><body><script>fetch("d0.txt")</script></body></html>' };
    // twelve files of 200 KB: ten fit under 2 MB
    for (let i = 0; i < 12; i++) files[`d${i}.txt`] = 'x'.repeat(200 * 1024);
    const { doc, warnings } = await build(files);
    const included = Object.keys(bridgeConfig(doc).files).filter((p) => p.endsWith('.txt'));
    expect(included.length).toBe(10);
    expect(warnings).toEqual(["fetch() can read 2 MB of the project's data files in the preview. 2 more files were left out."]);
  });

  test('cannot be broken out of by what a file contains', async () => {
    const { html, doc } = await build({
      'index.html': '<html><head></head><body><script src="a.js"></script><script>fetch("x.json")</script></body></html>',
      'a.js': 'var s = "</script><img src=x onerror=alert(1)>";',
      'x.json': '{"t":"</script><script>alert(2)</script>"}',
    });
    expect(doc.querySelectorAll('img').length).toBe(0);
    expect(doc.querySelectorAll('script').length).toBe(3);
    expect(html.match(/<\/script>/gi)?.length).toBe(3);
    expect(bridgeConfig(doc).files['x.json']).toBe('{"t":"</script><script>alert(2)</script>"}');
  });

  test('previews a page in a folder, a folder by its index.html, and an SVG as a picture', async () => {
    const files = { 'docs/index.html': '<html><head></head><body><img src="pic.png"></body></html>', 'docs/pic.png': PNG, 'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' };
    const byFolder = await build(files, 'docs');
    expect(bridgeConfig(byFolder.doc).entry).toBe('docs/index.html');
    expect(byFolder.doc.querySelector('img')?.getAttribute('src')).toBe(PNG_URL);
    expect(bridgeConfig((await build(files, '/docs/./index.html')).doc).entry).toBe('docs/index.html');

    const svg = await build(files, 'logo.svg');
    expect(svg.doc.querySelector('img')?.getAttribute('src')?.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(svg.doc.querySelectorAll('script').length).toBe(1);
  });

  test('says in plain words why a page cannot be shown', async () => {
    const ws = new MemoryWorkspace({ 'main.py': 'print(1)', 'data.bin': new Uint8Array([0, 1]), 'bin.html': new Uint8Array([60, 0, 62]) });
    await expect(buildPreview(ws, 'missing.html')).rejects.toThrow('missing.html was not found, so there is nothing to preview.');
    await expect(buildPreview(ws, '')).rejects.toThrow('index.html');
    await expect(buildPreview(ws, 'main.py')).rejects.toThrow('main.py is not a page. The preview shows .html files.');
    await expect(buildPreview(ws, '../outside.html')).rejects.toThrow('That page cannot be shown');
    await expect(buildPreview(ws, 'bin.html')).rejects.toThrow('bin.html cannot be shown');
  });

  test('is what createRuntime hands out, and its messages are read with its token', async () => {
    const runtime = createRuntime();
    const ws = new MemoryWorkspace({ 'index.html': '<html><head></head><body>ok</body></html>' });
    const built = await runtime.buildPreview(ws, 'index.html');
    expect(Object.keys(built).sort()).toEqual(['html', 'token', 'warnings']);
    const line = { source: 'uc-preview', token: built.token, level: 'log', text: 'from the page' };
    expect(runtime.readMessage(line, built.token)).toMatchObject({ kind: 'log', log: { text: 'from the page' } });
    const other = await runtime.buildPreview(ws, 'index.html');
    expect(readMessage(line, other.token)).toBeNull();
  });
});

describe('localPath', () => {
  test('finds project files and refuses everything else', () => {
    expect(localPath('a.png', 'site')).toBe('site/a.png');
    expect(localPath('./img/a%20b.png?v=2#x', 'site')).toBe('site/img/a b.png');
    expect(localPath('../shared/a.png', 'site/pages')).toBe('site/shared/a.png');
    expect(localPath('/root.png', 'site/pages')).toBe('root.png');
    for (const raw of [null, '', '  ', '#top', 'https://x.example/a.png', 'HTTP://x.example', '//cdn.example/a.js', 'data:image/png;base64,AA', 'mailto:a@b.c', 'javascript:void(0)', 'blob:x', '../../outside.png', '/']) {
      expect(localPath(raw, 'site'), String(raw)).toBeNull();
    }
  });
});

describe('findPreviewEntry', () => {
  test('prefers index.html at the top, then the shallowest page', async () => {
    expect(await findPreviewEntry(new MemoryWorkspace({ 'docs/index.html': '', 'index.html': '', 'about.html': '' }))).toBe('index.html');
    expect(await findPreviewEntry(new MemoryWorkspace({ 'docs/index.html': '', 'zebra.html': '', 'about.htm': '' }))).toBe('about.htm');
    expect(await findPreviewEntry(new MemoryWorkspace({ 'a/b/page.html': '', 'site/index.html': '', 'site/about.html': '' }))).toBe('site/index.html');
    expect(await findPreviewEntry(new MemoryWorkspace({ 'main.py': '', 'node_modules/x/index.html': '' }))).toBeNull();
  });
});
