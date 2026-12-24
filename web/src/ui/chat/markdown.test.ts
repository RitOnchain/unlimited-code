// @vitest-environment happy-dom
import { beforeAll, describe, expect, it } from 'vitest';
import { loadLanguage } from './highlight';
import { createMarkdown } from './markdown';
import type { MarkdownRenderer } from './markdown';
import { HTML_ATTACKS, MARKDOWN_ATTACKS } from './markdownAttacks';
import { ALLOWED_TAGS, CLASS_OK, LINK_REL } from './mdHtml';
import { makeSanitizerRunHere } from './testDom';

const allowed = new Set<string>(ALLOWED_TAGS);

/** Reads sanitized HTML back into a DOM and fails on anything outside the fixed list. */
function expectCleanDom(html: string): void {
  expect(html).not.toMatch(/<script|<img|<iframe|<svg|<math|<form|<style|<link|<meta|<base|<object|<embed|<input|<button|<video|<audio|<template/i);
  const host = document.createElement('div');
  host.innerHTML = html;
  for (const el of host.querySelectorAll('*')) {
    const tag = el.tagName.toLowerCase();
    expect(allowed.has(tag), `tag <${tag}>`).toBe(true);
    for (const name of el.getAttributeNames()) {
      const value = el.getAttribute(name) ?? '';
      if (name === 'href') {
        expect(tag).toBe('a');
        expect(value).toMatch(/^(?:https?:|mailto:)/i);
      } else if (name === 'target') {
        expect(value).toBe('_blank');
      } else if (name === 'rel') {
        expect(value).toBe(LINK_REL);
      } else if (name === 'class') {
        for (const cls of value.split(/\s+/)) expect(cls).toMatch(CLASS_OK);
      } else if (name === 'start') {
        expect(tag).toBe('ol');
        expect(value).toMatch(/^\d+$/);
      } else {
        throw new Error(`attribute ${name}="${value}" on <${tag}>`);
      }
    }
    if (tag === 'a' && el.hasAttribute('href')) {
      expect(el.getAttribute('target')).toBe('_blank');
      expect(el.getAttribute('rel')).toBe(LINK_REL);
    }
  }
}

describe('when the sanitizer does not work', () => {
  // happy-dom as it comes is such a place: DOMPurify skips most of the document there (see testDom.ts)
  it('notices, and shows replies as plain text instead of trusting the HTML', () => {
    const md = createMarkdown(window);
    expect(md.working).toBe(false);
    expect(md.sanitize('<p>x</p>')).toBeNull();
    const html = md.render('**bold** <img src=x onerror=alert(1)> [l](https://example.com)');
    expect(html).toBe('<p class="md-plain">**bold** &lt;img src=x onerror=alert(1)&gt; [l](https://example.com)</p>');
  });

  it('does the same when there is no window at all', () => {
    const md = createMarkdown(null);
    expect(md.working).toBe(false);
    expect(md.render('# <script>alert(1)</script>')).toBe('<p class="md-plain"># &lt;script&gt;alert(1)&lt;/script&gt;</p>');
    expect(md.render('')).toBe('');
    expect(md.blocks('hi')).toEqual([{ key: '0', html: '<p class="md-plain">hi</p>' }]);
  });
});

describe('with the sanitizer', () => {
  let md: MarkdownRenderer;

  beforeAll(() => {
    // parsing hostile HTML must not make the test DOM fetch anything
    const settings = (window as unknown as { happyDOM?: { settings?: Record<string, unknown> } }).happyDOM?.settings;
    if (settings) Object.assign(settings, { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableIframePageLoading: true, handleDisabledFileLoadingAsSuccess: true });
    makeSanitizerRunHere(window);
    md = createMarkdown(window);
  });

  it('passes its own self-test', () => {
    expect(md.working).toBe(true);
  });

  describe('attacks written as Markdown', () => {
    it.each(MARKDOWN_ATTACKS)('$name', ({ md: source }) => {
      expectCleanDom(md.render(source));
      expectCleanDom(md.render(source, { streaming: true }));
    });
  });

  describe('attacks handed straight to the sanitizer', () => {
    // happy-dom prints one "Iframe page loading is disabled" notice here: its parser tries to load the frame in a
    // hostile sample. A browser's parser never tries; tests/e2e/shots-chat.mjs checks in Chromium that no request is made.
    it.each(HTML_ATTACKS)('$name', ({ html }) => {
      const clean = md.sanitize(html);
      expect(clean).not.toBeNull();
      expectCleanDom(clean!);
    });
  });

  it('keeps the allowed tags and the words inside removed ones', () => {
    expect(md.sanitize('<p>a <strong>b</strong> <em>c</em> <del>d</del> <code>e</code></p>')).toBe('<p>a <strong>b</strong> <em>c</em> <del>d</del> <code>e</code></p>');
    expect(md.sanitize('<div>a <b>b</b> <u>c</u></div>')).toBe('a b c');
    expect(md.sanitize('<p>a</p><script>alert(1)</script><style>p{}</style><p>b</p>')).toBe('<p>a</p><p>b</p>');
  });

  it('forces the link attributes, whatever the HTML asked for', () => {
    const clean = md.sanitize('<a href="https://ok.example" target="_self" rel="opener" ping="https://evil.example" download="x">l</a>')!;
    expect(clean).toBe(`<a href="https://ok.example" target="_blank" rel="${LINK_REL}">l</a>`);
  });

  it('removes the address of a link it does not trust, and leaves no way to open it', () => {
    const clean = md.sanitize('<a href="javascript:alert(1)" target="_blank">a</a><a href="/local">b</a><a href="mailto:a@example.com">c</a>')!;
    expect(clean).toBe(`<a>a</a><a>b</a><a href="mailto:a@example.com" target="_blank" rel="${LINK_REL}">c</a>`);
  });

  it('keeps only our own class names', () => {
    expect(md.sanitize('<span class="tok-k evil dlg-scrim">x</span>')).toBe('<span class="tok-k">x</span>');
    expect(md.sanitize('<p class="btn primary">y</p>')).toBe('<p>y</p>');
    expect(md.sanitize('<code class="language-js">z</code>')).toBe('<code class="language-js">z</code>');
  });

  it('keeps a list start only when it is a number on a numbered list', () => {
    expect(md.sanitize('<ol start="5"><li>a</li></ol>')).toBe('<ol start="5"><li>a</li></ol>');
    expect(md.sanitize('<ol start="javascript:alert(1)"><li>a</li></ol>')).toBe('<ol><li>a</li></ol>');
    expect(md.sanitize('<ul start="3"><li>a</li></ul>')).toBe('<ul><li>a</li></ul>');
  });

  it('renders ordinary Markdown through both layers unchanged', () => {
    expect(md.render('Hello **world**')).toBe('<p>Hello <strong>world</strong></p>\n');
    expect(md.render('[docs](https://example.com)')).toBe(`<p><a href="https://example.com" target="_blank" rel="${LINK_REL}">docs</a></p>\n`);
    expect(md.render('- [x] done')).toContain('<span class="md-check md-on"></span>');
    expect(md.render('| a |\n|--:|\n| 1 |')).toContain('<td class="md-right">1</td>');
  });

  it('never produces an image', () => {
    for (const source of ['![a](https://example.com/a.png)', '<img src="https://example.com/a.png">', '![a][r]\n\n[r]: https://example.com/a.png']) {
      const html = md.render(source);
      expect(html).not.toMatch(/<img/i);
      const host = document.createElement('div');
      host.innerHTML = html;
      expect(host.querySelector('img')).toBeNull();
    }
    expect(md.sanitize('<p><img src="https://example.com/a.png" alt="a"></p>')).toBe('<p></p>');
  });

  it('keeps HTML in a code fence as text', () => {
    const html = md.render('```html\n<script>alert(1)</script>\n```');
    const host = document.createElement('div');
    host.innerHTML = html;
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('pre code')?.textContent).toBe('<script>alert(1)</script>\n');
  });

  describe('while a reply streams', () => {
    it('shows an unfinished code fence as a code block, with no stray backticks', () => {
      const html = md.render('Run:\n\n```js\nconst a = 1;\n``', { streaming: true });
      expect(html).toContain('<pre><code class="language-js">const a = 1;');
      expect(html).not.toContain('``');
      expect(md.render('Run:\n\n```j', { streaming: true })).toBe('<p>Run:</p>\n');
    });

    it('holds back a table head until it is a table', () => {
      expect(md.render('Files:\n\n| File | Change |\n|--', { streaming: true })).toBe('<p>Files:</p>\n');
      expect(md.render('Files:\n\n| File | Change |\n|---|---|\n| a | b', { streaming: true })).toContain('<td>b</td>');
    });

    it('shows everything once the reply is complete', () => {
      expect(md.render('Files:\n\n| File | Change |')).toContain('| File | Change |');
    });

    it('gives earlier blocks the same HTML while the last one grows', () => {
      const a = md.blocks('First paragraph.\n\n```js\nconst a', { streaming: true });
      const b = md.blocks('First paragraph.\n\n```js\nconst a = 1;\nconst b = 2;', { streaming: true });
      expect(a.map((x) => x.key)).toEqual(['0', '1']);
      expect(b.map((x) => x.key)).toEqual(['0', '1']);
      expect(b[0]!.html).toBe(a[0]!.html);
      expect(b[1]!.html).not.toBe(a[1]!.html);
      expect(md.render('First paragraph.\n\n```js\nconst a', { streaming: true })).toBe(a.map((x) => x.html).join(''));
    });
  });

  it('colours code once the language has loaded, with nothing but spans', async () => {
    const source = '```js\nconst answer = "<b>42</b>"; // note\n```';
    const plain = md.render(source);
    expect(await loadLanguage('js')).toBe(true);
    const coloured = md.render(source);
    expect(coloured).not.toBe(plain);
    expect(coloured).toContain('<span class="tok-k">const</span>');
    expect(coloured).toContain('&lt;b&gt;42&lt;/b&gt;');
    expectCleanDom(coloured);
    const host = document.createElement('div');
    host.innerHTML = coloured;
    expect(host.querySelector('pre code')?.textContent).toBe('const answer = "<b>42</b>"; // note\n');
  });

  it('shows a very long reply as plain text rather than stalling', () => {
    const html = md.render(`${'word '.repeat(90_000)}<img src=x onerror=alert(1)>`);
    expect(html.startsWith('<p class="md-plain">')).toBe(true);
    expect(html).not.toContain('<img');
  });
});
