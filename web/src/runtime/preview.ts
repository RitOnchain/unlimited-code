/**
 * Builds one self-contained HTML document for a page of the project, to be shown in the sandboxed frame.
 *
 * The frame has no server behind it, so everything the page loads from the project is put into the document:
 * stylesheets as <style>, scripts as inline scripts, modules as data: addresses, images and fonts as data: addresses.
 * What comes from the web (http and https addresses) is left as it is.
 *
 * The page's files are untrusted text. They are only parsed (DOMParser never runs anything) and written back as
 * text; nothing of them is ever put into the app's own document.
 */
import { WorkspaceError, type Workspace, type WsPath } from '../contracts';
import { basename, dirname, extname, joinPath, normalizePath } from '../engine';
import { pageBridgeScript } from './bridgeScript';
import { newToken } from './messages';
import { base64, compile, esmUrl, isScriptPath, ModuleBundler, readDependencies } from './modules';

/** One image, font or other asset larger than this is left out. */
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
/** All assets of one page together. */
const MAX_ASSETS_TOTAL = 24 * 1024 * 1024;
/** What fetch() may read from the project: small text files only. */
const MAX_FETCH_FILE = 256 * 1024;
const MAX_FETCH_TOTAL = 2 * 1024 * 1024;
const FETCHABLE = new Set(['.json', '.txt', '.csv', '.md', '.svg', '.tsv', '.xml', '.yaml', '.yml', '.geojson', '.html', '.htm']);

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4',
  '.webm': 'video/webm', '.vtt': 'text/vtt', '.json': 'application/json', '.css': 'text/css', '.txt': 'text/plain',
};

const SCRIPT_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript', 'application/x-javascript']);
/** Read by an in-page compiler (Babel standalone and the like), which fetches the file itself unless it is inline. */
const COMPILED_IN_PAGE = new Set(['text/babel', 'text/jsx', 'text/typescript']);

export interface PreviewOptions {
  /** for the hidden frame of checkPage: dialogs and new windows are turned into log lines */
  headless?: boolean;
}

export interface PreviewResult {
  html: string;
  warnings: string[];
  token: string;
}

/** The project path a URL written in a file means, or null when it points to the web or nowhere. */
export function localPath(raw: string | null, baseDir: WsPath): WsPath | null {
  const text = (raw ?? '').trim();
  if (text === '' || text.startsWith('#') || text.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(text)) return null;
  let path = text.split('#')[0]?.split('?')[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    // not percent-encoded after all
  }
  const clean = normalizePath(path.startsWith('/') ? path : joinPath(baseDir, path));
  return clean.ok && clean.path !== '' ? clean.path : null;
}

/** The page to show for what was asked: a folder means its index.html. */
async function findEntry(ws: Workspace, entry: WsPath): Promise<WsPath> {
  const clean = normalizePath(entry);
  if (!clean.ok) throw new Error(`That page cannot be shown: ${clean.error}.`);
  let path = clean.path;
  const stat = path === '' ? { kind: 'dir' as const } : await ws.stat(path);
  if (stat?.kind === 'dir') path = joinPath(path, 'index.html');
  else if (!stat) throw new Error(`${path} was not found, so there is nothing to preview.`);
  const ext = extname(path);
  if (ext !== '.html' && ext !== '.htm' && ext !== '.svg') throw new Error(`${path} is not a page. The preview shows .html files.`);
  return path;
}

/** Collects what one build needs: warnings without repeats, and the assets already turned into addresses. */
class Assets {
  readonly warnings: string[] = [];
  private readonly seen = new Set<string>();
  private readonly urls = new Map<WsPath, Promise<string | null>>();
  private total = 0;

  constructor(private readonly ws: Workspace) {}

  warn = (text: string): void => {
    if (this.seen.has(text)) return;
    this.seen.add(text);
    this.warnings.push(text);
  };

  /** A data: address for a file of the project, or null (with a warning) when it is missing or too large. */
  dataUrl(path: WsPath, usedBy: WsPath): Promise<string | null> {
    let pending = this.urls.get(path);
    if (!pending) {
      pending = this.read(path, usedBy);
      this.urls.set(path, pending);
    }
    return pending;
  }

  private async read(path: WsPath, usedBy: WsPath): Promise<string | null> {
    let bytes: Uint8Array;
    try {
      const stat = await this.ws.stat(path);
      if (stat?.kind !== 'file') {
        this.warn(`${usedBy} uses ${path}, which was not found.`);
        return null;
      }
      if ((stat.size ?? 0) > MAX_ASSET_BYTES) {
        this.warn(`${path} is larger than 2 MB and is left out of the preview.`);
        return null;
      }
      bytes = await this.ws.readBytes(path);
    } catch {
      this.warn(`${usedBy} uses ${path}, which could not be read.`);
      return null;
    }
    if (bytes.byteLength > MAX_ASSET_BYTES) {
      this.warn(`${path} is larger than 2 MB and is left out of the preview.`);
      return null;
    }
    this.total += bytes.byteLength;
    if (this.total > MAX_ASSETS_TOTAL) {
      this.warn('This page uses more than 24 MB of images and other files. The rest are left out of the preview.');
      return null;
    }
    return `data:${MIME[extname(path)] ?? 'application/octet-stream'};base64,${base64(bytes)}`;
  }

  /** The text of a stylesheet with its url(...) and @import of project files put inline. */
  async css(path: WsPath, usedBy: WsPath, chain: WsPath[] = []): Promise<string | null> {
    let text: string;
    try {
      text = await this.ws.readText(path);
    } catch (e) {
      this.warn(e instanceof WorkspaceError && e.code === 'not_found' ? `${usedBy} uses ${path}, which was not found.` : `${path} could not be read as a stylesheet.`);
      return null;
    }
    return this.cssText(text, path, [...chain, path]);
  }

  async cssText(text: string, path: WsPath, chain: WsPath[] = []): Promise<string> {
    const dir = dirname(path);
    // @import of project stylesheets first: their text takes the place of the rule.
    const imports = [...text.matchAll(/@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s"');]+))\s*\)?([^;]*);/g)];
    let out = '';
    let at = 0;
    for (const m of imports) {
      const target = localPath(m[1] ?? m[2] ?? m[3] ?? '', dir);
      if (target === null) continue;
      const media = (m[4] ?? '').trim();
      let inner = '';
      if (chain.includes(target)) this.warn(`${path} imports ${target}, which imports it back. That import is left out.`);
      else inner = (await this.css(target, path, chain)) ?? '';
      out += text.slice(at, m.index) + (media === '' || inner === '' ? inner : `@media ${media} {\n${inner}\n}`);
      at = m.index + m[0].length;
    }
    text = out + text.slice(at);

    const urls = [...text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"')]+))\s*\)/g)];
    out = '';
    at = 0;
    for (const m of urls) {
      const target = localPath(m[1] ?? m[2] ?? m[3] ?? '', dir);
      if (target === null) continue;
      const url = await this.dataUrl(target, path);
      if (url === null) continue;
      out += `${text.slice(at, m.index)}url("${url}")`;
      at = m.index + m[0].length;
    }
    return out + text.slice(at);
  }
}

/** Text that is safe inside a <script> or <style> element: it cannot close the element early. */
function inElement(text: string, tag: 'script' | 'style'): string {
  const closing = tag === 'script' ? /<\/(script)/gi : /<\/(style)/gi;
  return text.replace(closing, '<\\/$1').replace(/<!--/g, '<\\!--');
}

function isHtmlElement(el: Element): boolean {
  return el.namespaceURI === 'http://www.w3.org/1999/xhtml';
}

/** Line (1-based) at which each inline script's text starts in the page source, found in document order. */
function inlineScriptLines(source: string, scripts: string[]): (number | null)[] {
  const flat = source.replace(/\r\n?/g, '\n');
  let cursor = 0;
  return scripts.map((text) => {
    if (text.trim() === '') return null;
    const at = flat.indexOf(text, cursor);
    if (at === -1) return null;
    cursor = at + text.length;
    let line = 1;
    for (let i = flat.indexOf('\n'); i !== -1 && i < at; i = flat.indexOf('\n', i + 1)) line++;
    return line;
  });
}

async function fetchMap(ws: Workspace, assets: Assets): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const candidates = (await ws.tree())
    .filter((f) => FETCHABLE.has(extname(f.path)) && (f.size === undefined || f.size <= MAX_FETCH_FILE))
    .sort((a, b) => (a.size ?? MAX_FETCH_FILE) - (b.size ?? MAX_FETCH_FILE) || (a.path < b.path ? -1 : 1));
  let total = 0;
  let left = 0;
  for (const file of candidates) {
    if (total >= MAX_FETCH_TOTAL) {
      left++;
      continue;
    }
    let text: string;
    try {
      text = await ws.readText(file.path);
    } catch {
      continue;
    }
    const size = new TextEncoder().encode(text).length;
    if (size > MAX_FETCH_FILE) continue;
    if (total + size > MAX_FETCH_TOTAL) {
      left++;
      continue;
    }
    total += size;
    files[file.path] = text;
  }
  if (left > 0) assets.warn(`fetch() can read 2 MB of the project's data files in the preview. ${left} more ${left === 1 ? 'file was' : 'files were'} left out.`);
  return files;
}

async function svgPage(ws: Workspace, path: WsPath, assets: Assets): Promise<Document> {
  const doc = new DOMParser().parseFromString('<!DOCTYPE html><html><head><meta charset="utf-8"><title></title></head><body></body></html>', 'text/html');
  doc.title = basename(path);
  const style = doc.createElement('style');
  style.textContent = 'body{margin:0;min-height:100vh;display:grid;place-items:center}img{max-width:100%;max-height:100vh}';
  doc.head.appendChild(style);
  const url = await assets.dataUrl(path, path);
  if (url !== null) {
    const img = doc.createElement('img');
    img.setAttribute('src', url);
    img.setAttribute('alt', basename(path));
    doc.body.appendChild(img);
  }
  return doc;
}

export async function buildPreview(ws: Workspace, entry: WsPath, opts: PreviewOptions = {}): Promise<PreviewResult> {
  const path = await findEntry(ws, entry);
  const assets = new Assets(ws);
  const token = newToken();
  const inlineNames = new Set<string>();
  let files: Record<string, string> = {};
  let doc: Document;

  if (extname(path) === '.svg') {
    doc = await svgPage(ws, path, assets);
  } else {
    let source: string;
    try {
      source = await ws.readText(path);
    } catch (e) {
      throw new Error(e instanceof WorkspaceError ? `${path} cannot be shown: ${e.message}` : `${path} could not be read.`);
    }
    doc = new DOMParser().parseFromString(source, 'text/html');
    let dir = dirname(path);

    // A <base href> inside the project moves where relative addresses start. It cannot stay: the frame has its own address.
    for (const base of [...doc.querySelectorAll('base[href]')]) {
      const moved = localPath(`${base.getAttribute('href') ?? ''}/`, dir) ?? (base.getAttribute('href') === '/' ? '' : null);
      if (moved !== null) {
        dir = moved;
        base.removeAttribute('href');
      }
    }

    const deps = await readDependencies(ws);
    const bundler = new ModuleBundler(ws, 'page', deps, assets.warn, {
      assetUrl: (p) => assets.dataUrl(p, path),
      styleModule: async (p) => {
        const css = await assets.css(p, path);
        return css === null ? null : `const style = document.createElement("style");\nstyle.textContent = ${JSON.stringify(css)};\ndocument.head.appendChild(style);\nexport default style.textContent;`;
      },
    });

    /* stylesheets, icons and other <link>s */
    for (const link of [...doc.querySelectorAll('link[href]')]) {
      const target = localPath(link.getAttribute('href'), dir);
      if (target === null) continue;
      const rel = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
      if (rel.includes('stylesheet')) {
        const css = await assets.css(target, path);
        if (css === null) continue;
        const style = doc.createElement('style');
        style.textContent = inElement(css, 'style');
        style.setAttribute('data-uc-src', target);
        const media = link.getAttribute('media');
        if (media !== null) style.setAttribute('media', media);
        link.replaceWith(style);
      } else if (rel.some((r) => r === 'icon' || r === 'apple-touch-icon' || r === 'mask-icon')) {
        const url = await assets.dataUrl(target, path);
        if (url !== null) link.setAttribute('href', url);
      } else if (rel.some((r) => r === 'preload' || r === 'modulepreload' || r === 'prefetch' || r === 'manifest')) {
        // Only hints, and they would point at files the frame cannot reach.
        link.remove();
      }
    }
    for (const style of [...doc.querySelectorAll('style')]) {
      if (style.hasAttribute('data-uc-src') || !/url\(|@import/.test(style.textContent ?? '')) continue;
      style.textContent = inElement(await assets.cssText(style.textContent ?? '', path), 'style');
    }
    for (const el of [...doc.querySelectorAll('[style*="url("]')]) {
      el.setAttribute('style', await assets.cssText(el.getAttribute('style') ?? '', path));
    }

    /* scripts */
    const scripts = [...doc.querySelectorAll('script')].filter(isHtmlElement);
    const inlineTexts = scripts.map((s) => (s.hasAttribute('src') ? '' : (s.textContent ?? '')));
    const lines = inlineScriptLines(source, inlineTexts);
    const deferred: Element[] = [];
    let hasRemoteScript = false;
    let userImportMap: Element | null = null;
    for (const [index, script] of scripts.entries()) {
      const type = (script.getAttribute('type') ?? '').trim().toLowerCase();
      const src = script.getAttribute('src');
      const target = src === null ? null : localPath(src, dir);
      if (type === 'importmap') {
        userImportMap ??= script;
        continue;
      }
      if (src !== null && target === null) {
        hasRemoteScript = true;
        continue;
      }
      if (COMPILED_IN_PAGE.has(type)) {
        if (target === null) continue;
        try {
          script.textContent = inElement(await ws.readText(target), 'script');
          script.removeAttribute('src');
          script.setAttribute('data-uc-src', target);
        } catch {
          assets.warn(`${path} loads ${target}, which was not found.`);
        }
        continue;
      }
      const isModule = type === 'module';
      if (!isModule && !SCRIPT_TYPES.has(type)) continue;

      if (target !== null) {
        script.setAttribute('data-uc-src', target);
        if (!isScriptPath(target) || (await ws.stat(target).catch(() => null))?.kind !== 'file') {
          assets.warn(`${path} loads ${target}, which was not found.`);
          continue;
        }
        if (isModule) {
          const url = await bundler.load(target);
          if (url !== null) script.setAttribute('src', url);
          continue;
        }
        let code: string;
        try {
          code = await ws.readText(target);
        } catch {
          assets.warn(`${path} loads ${target}, which could not be read as text.`);
          continue;
        }
        if (/\bfetch\s*\(/.test(code)) bundler.usesFetch = true;
        try {
          // A classic script cannot import, so JSX in it has to use the React that the page itself loaded.
          code = compile(target, code, { jsx: 'classic', jsxSource: 'react' });
        } catch (e) {
          assets.warn(`${target} could not be compiled: ${e instanceof Error ? e.message.split('\n')[0] : 'syntax error'}`);
        }
        inlineNames.add(target);
        script.textContent = inElement(`${code}\n//# sourceURL=${encodeURI(target)}`, 'script');
        script.removeAttribute('src');
        // An inline script runs at once. One that was marked defer or async expected the page to be there first.
        if (script.hasAttribute('defer') || script.hasAttribute('async')) {
          script.removeAttribute('defer');
          script.removeAttribute('async');
          deferred.push(script);
        }
        continue;
      }

      const text = script.textContent ?? '';
      if (text.trim() === '') continue;
      if (/\bfetch\s*\(/.test(text)) bundler.usesFetch = true;
      // Blank lines in front make the browser's line numbers match the lines of the file.
      const line = lines[index] ?? null;
      const pad = line === null ? '' : '\n'.repeat(line - 1);
      const body = isModule ? await bundler.rewrite(text, path) : text;
      if (line !== null) inlineNames.add(path);
      script.textContent = inElement(`${pad}${body}${line === null ? '' : `\n//# sourceURL=${encodeURI(path)}`}`, 'script');
    }
    for (const script of deferred) doc.body.appendChild(script);

    /* images, sound, video */
    const setUrl = async (el: Element, attr: string): Promise<void> => {
      const target = localPath(el.getAttribute(attr), dir);
      if (target === null) return;
      const url = await assets.dataUrl(target, path);
      if (url !== null) {
        el.setAttribute('data-uc-src', target);
        el.setAttribute(attr, url);
      }
    };
    for (const el of [...doc.querySelectorAll('img[src], source[src], video[src], audio[src], track[src], input[type="image"][src], embed[src]')]) await setUrl(el, 'src');
    for (const el of [...doc.querySelectorAll('video[poster]')]) await setUrl(el, 'poster');
    for (const el of [...doc.querySelectorAll('image[href], use[href]')]) {
      // A <use> that points into another file keeps its "#id" part, which a data: address cannot carry.
      if (el.localName === 'image') await setUrl(el, 'href');
    }
    for (const el of [...doc.querySelectorAll('img[srcset], source[srcset]')]) {
      const parts: string[] = [];
      for (const candidate of (el.getAttribute('srcset') ?? '').split(',')) {
        const [url = '', ...descriptor] = candidate.trim().split(/\s+/);
        const target = localPath(url, dir);
        const data = target === null ? null : await assets.dataUrl(target, path);
        parts.push([data ?? url, ...descriptor].join(' '));
      }
      el.setAttribute('srcset', parts.join(', '));
    }
    for (const frame of [...doc.querySelectorAll('iframe[src]')]) {
      const target = localPath(frame.getAttribute('src'), dir);
      if (target !== null) assets.warn(`${path} shows ${target} in a frame. Frames of project pages are not loaded in the preview.`);
    }

    /* packages: an import map that points each one at esm.sh */
    if (bundler.packages.size > 0) {
      const imports: Record<string, string> = {};
      for (const specifier of [...bundler.packages].sort()) imports[specifier] = esmUrl(specifier, deps);
      let merged = false;
      if (userImportMap !== null) {
        try {
          const theirs = JSON.parse(userImportMap.textContent ?? '') as { imports?: Record<string, string> };
          userImportMap.textContent = inElement(JSON.stringify({ ...theirs, imports: { ...imports, ...(theirs.imports ?? {}) } }), 'script');
          merged = true;
        } catch {
          assets.warn(`${path} has an import map that is not valid JSON.`);
        }
      }
      if (!merged) {
        const map = doc.createElement('script');
        map.setAttribute('type', 'importmap');
        map.textContent = inElement(JSON.stringify({ imports }), 'script');
        doc.head.insertBefore(map, doc.head.firstChild);
      }
    }

    if (bundler.usesFetch || hasRemoteScript) files = await fetchMap(ws, assets);
  }

  // The bridge goes first, so it is listening before any code of the page runs.
  const bridge = doc.createElement('script');
  bridge.textContent = pageBridgeScript({ token, entry: path, files, inline: [...inlineNames], headless: opts.headless === true });
  doc.head.insertBefore(bridge, doc.head.firstChild);

  // The line break keeps the bridge off line 1, which is how it tells how this browser counts script lines.
  const html = `${doc.doctype ? '<!DOCTYPE html>' : ''}\n${doc.documentElement.outerHTML}`;
  return { html, warnings: assets.warnings, token };
}

/** The page to preview when none was named: index.html at the top, else the shallowest .html file. Null when there is none. */
export async function findPreviewEntry(ws: Workspace): Promise<WsPath | null> {
  const pages = (await ws.tree()).map((f) => f.path).filter((p) => extname(p) === '.html' || extname(p) === '.htm');
  if (pages.length === 0) return null;
  const depth = (p: string): number => p.split('/').length;
  pages.sort((a, b) => depth(a) - depth(b) || Number(basename(b).startsWith('index.')) - Number(basename(a).startsWith('index.')) || (a < b ? -1 : 1));
  return pages[0] ?? null;
}
