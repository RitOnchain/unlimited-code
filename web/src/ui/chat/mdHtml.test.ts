import { describe, expect, it } from 'vitest';
import { MARKDOWN_ATTACKS } from './markdownAttacks';
import { ALLOWED_TAGS, CLASS_OK, LINK_REL, escapeHtml, fenceLanguage, lexBlocks, markdownToHtml, safeUrl, tidyStreamingTail } from './mdHtml';

/**
 * A strict reader for the HTML this layer writes: a tag is "<name" then attributes in double quotes then ">".
 * Anything else that still holds "<" or ">" is a tag we did not write, and the check fails.
 */
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-z]+="[^"<>]*")*)>/g;

interface SeenTag {
  name: string;
  attrs: Record<string, string>;
}

function readTags(html: string): { tags: SeenTag[]; rest: string } {
  const tags: SeenTag[] = [];
  const rest = html.replace(TAG, (_all, close: string, name: string, attrText: string) => {
    if (!close) {
      const attrs: Record<string, string> = {};
      for (const m of attrText.matchAll(/\s+([a-z]+)="([^"<>]*)"/g)) attrs[m[1]!] = m[2]!;
      tags.push({ name, attrs });
    }
    return '';
  });
  return { tags, rest };
}

const allowed = new Set<string>(ALLOWED_TAGS);

/** Fails with a clear message when the HTML holds anything outside the fixed list. */
function expectOnlySafeHtml(html: string): void {
  const { tags, rest } = readTags(html);
  expect(rest, 'no tag may be left that this layer did not write').not.toMatch(/[<>]/);
  for (const tag of tags) {
    expect(allowed.has(tag.name), `tag <${tag.name}>`).toBe(true);
    for (const [name, value] of Object.entries(tag.attrs)) {
      if (name === 'href') {
        expect(tag.name).toBe('a');
        expect(value).toMatch(/^(?:https?:\/\/|mailto:)/);
      } else if (name === 'target') {
        expect(tag.name).toBe('a');
        expect(value).toBe('_blank');
      } else if (name === 'rel') {
        expect(tag.name).toBe('a');
        expect(value).toBe(LINK_REL);
      } else if (name === 'class') {
        for (const cls of value.split(' ')) expect(cls).toMatch(CLASS_OK);
      } else if (name === 'start') {
        expect(tag.name).toBe('ol');
        expect(value).toMatch(/^\d+$/);
      } else {
        throw new Error(`attribute ${name} on <${tag.name}>`);
      }
    }
    if (tag.name === 'a') expect(Object.keys(tag.attrs).sort()).toEqual(['href', 'rel', 'target']);
  }
}

describe('first layer: attacks', () => {
  it.each(MARKDOWN_ATTACKS)('$name', ({ md }) => {
    const html = markdownToHtml(md);
    expectOnlySafeHtml(html);
    expect(html).not.toMatch(/<img|<script|<iframe|<svg|<math|<form|<style|<link|<meta|<base|<object|<embed/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=\s*"/i);
    expect(html).not.toMatch(/href="(?!https?:\/\/|mailto:)/i);
  });

  it('is still safe when an attack arrives one character at a time', () => {
    for (const { md } of MARKDOWN_ATTACKS) {
      for (let cut = 1; cut < md.length; cut += Math.max(1, Math.floor(md.length / 12))) {
        expectOnlySafeHtml(markdownToHtml(md.slice(0, cut)));
        expectOnlySafeHtml(markdownToHtml(tidyStreamingTail(md.slice(0, cut))));
      }
    }
  });
});

describe('first layer: raw HTML', () => {
  it('prints tags as the characters that were typed', () => {
    expect(markdownToHtml('a <b>bold</b> c')).toBe('<p>a &lt;b&gt;bold&lt;/b&gt; c</p>\n');
    expect(markdownToHtml('<div class="x">hi</div>')).toBe('&lt;div class=&quot;x&quot;&gt;hi&lt;/div&gt;');
  });

  it('keeps HTML inside a code fence as text', () => {
    const html = markdownToHtml('```html\n<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n```');
    expect(html).toContain('<pre><code class="language-html">');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expectOnlySafeHtml(html);
  });

  it('keeps HTML inside inline code as text', () => {
    expect(markdownToHtml('use `<img src=x onerror=alert(1)>` here')).toBe('<p>use <code>&lt;img src=x onerror=alert(1)&gt;</code> here</p>\n');
  });

  it('escapes text that marked would pass through raw inside a pre, script, style or textarea', () => {
    for (const tag of ['pre', 'script', 'style', 'textarea']) {
      const html = markdownToHtml(`a <${tag}><img/src=x onerror=alert(1)></${tag}> b`);
      expect(html).toContain('&lt;img/src=x onerror=alert(1)&gt;');
      expectOnlySafeHtml(html);
    }
  });

  it('lets a bare line break through, since models use it in tables', () => {
    expect(markdownToHtml('| a |\n|---|\n| one<br>two<br/>three<BR /> |')).toContain('<td>one<br>two<br>three<br></td>');
    expect(markdownToHtml('a <br class="x" onclick="alert(1)"> b')).not.toContain('<br');
  });

  it('leaves an entity to mean what it says and escapes a bare ampersand', () => {
    expect(markdownToHtml('a &amp; b &lt; c &#39; d &nbsp; e')).toBe('<p>a &amp; b &lt; c &#39; d &nbsp; e</p>\n');
    expect(markdownToHtml('R&D & more')).toBe('<p>R&amp;D &amp; more</p>\n');
    expect(markdownToHtml('5 < 6 > 4 "q" \'s\'')).toBe('<p>5 &lt; 6 &gt; 4 &quot;q&quot; &#39;s&#39;</p>\n');
  });
});

describe('first layer: links', () => {
  it('opens every link in a new tab without telling the other site where it came from', () => {
    expect(markdownToHtml('[docs](https://example.com/a?b=1&c=2)')).toBe(`<p><a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="${LINK_REL}">docs</a></p>\n`);
    expect(LINK_REL.split(' ')).toEqual(expect.arrayContaining(['noopener', 'noreferrer', 'nofollow']));
  });

  it('accepts http, https and mailto, with bare addresses turned into links', () => {
    expect(markdownToHtml('<https://example.com>')).toContain('href="https://example.com"');
    expect(markdownToHtml('see http://example.com/x now')).toContain('href="http://example.com/x"');
    expect(markdownToHtml('www.example.com')).toContain('href="http://www.example.com"');
    expect(markdownToHtml('[mail](mailto:a@example.com?subject=Hi)')).toContain('href="mailto:a@example.com?subject=Hi"');
    expect(markdownToHtml('write to a@example.com')).toContain('href="mailto:a@example.com"');
  });

  it('keeps the words and drops the address of any other link', () => {
    expect(markdownToHtml('[click](javascript:alert(1))')).toBe('<p>click</p>\n');
    expect(markdownToHtml('[file](src/app.ts) and [top](#top)')).toBe('<p>file and top</p>\n');
    expect(markdownToHtml('[**bold** words](data:text/html,x)')).toBe('<p><strong>bold</strong> words</p>\n');
  });

  it('drops a title, so no extra attribute can ride along', () => {
    expect(markdownToHtml('[a](https://example.com "hover me")')).not.toContain('title');
  });

  it('keeps Markdown inside the link text', () => {
    expect(markdownToHtml('[`code` and *em*](https://example.com)')).toContain('><code>code</code> and <em>em</em></a>');
  });
});

describe('safeUrl', () => {
  it('passes the three kinds of address', () => {
    expect(safeUrl('https://example.com/a b')).toBe('https://example.com/a%20b');
    expect(safeUrl('  http://example.com  ')).toBe('http://example.com');
    expect(safeUrl('HTTPS://EXAMPLE.COM')).toBe('HTTPS://EXAMPLE.COM');
    expect(safeUrl('mailto:a@example.com')).toBe('mailto:a@example.com');
    expect(safeUrl('https://example.com/%E2%9C%93')).toBe('https://example.com/%E2%9C%93');
  });

  it('refuses everything else', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      '\u0000javascript:alert(1)',
      'data:text/html,x',
      'vbscript:x',
      'file:///etc/passwd',
      'blob:https://example.com/1',
      'ftp://example.com',
      '//example.com',
      '/path',
      '#top',
      'page.html',
      'https:',
      'https://',
      'http:example.com',
      'mailto:',
      '',
      `https://example.com/${'a'.repeat(3000)}`,
    ]) {
      expect(safeUrl(bad), bad).toBeNull();
    }
  });
});

describe('first layer: images', () => {
  it('never writes an img tag: the address becomes a text link', () => {
    const html = markdownToHtml('![a chart](https://example.com/chart.png)');
    expect(html).not.toContain('<img');
    expect(html).toBe(`<p><a href="https://example.com/chart.png" target="_blank" rel="${LINK_REL}">Image: a chart</a></p>\n`);
  });

  it('shows the address when there is no description', () => {
    expect(markdownToHtml('![](https://example.com/chart.png)')).toContain('>Image: https://example.com/chart.png</a>');
  });

  it('shows only words for an image that is not on the web', () => {
    expect(markdownToHtml('![logo](data:image/png;base64,AAAA)')).toBe('<p>[image: logo]</p>\n');
    expect(markdownToHtml('![](assets/logo.png)')).toBe('<p>[image]</p>\n');
  });

  it('holds for every way of writing an image', () => {
    const many = ['![a](https://e.example/1.png)', '![a][r]\n\n[r]: https://e.example/2.png', '[![a](https://e.example/3.png)](https://e.example)', '| ![a](https://e.example/4.png) |\n|---|\n| ![b](https://e.example/5.png "t") |', '> - ![a](https://e.example/6.png)'];
    for (const md of many) expect(markdownToHtml(md)).not.toMatch(/<img|src=/i);
  });
});

describe('first layer: code blocks', () => {
  it('names the language in a class and nothing else', () => {
    expect(markdownToHtml('```js\nconst a = 1;\n```')).toMatch(/^<pre><code class="language-js">/);
    expect(markdownToHtml('```\nplain\n```')).toBe('<pre><code>plain\n</code></pre>\n');
    expect(markdownToHtml('    indented')).toBe('<pre><code>indented\n</code></pre>\n');
  });

  it('cuts the language word down to safe characters', () => {
    expect(fenceLanguage('JS')).toBe('js');
    expect(fenceLanguage('c++ title="x"')).toBe('c++');
    expect(fenceLanguage('{.python}')).toBe('python}'.replace('}', ''));
    expect(fenceLanguage('js"><img src=x>')).toBe('jsimg');
    expect(fenceLanguage('" onmouseover="alert(1)')).toBe('');
    expect(fenceLanguage(undefined)).toBe('');
    expect(fenceLanguage('a'.repeat(80))).toHaveLength(24);
  });

  it('renders a fence that is not closed yet as a code block', () => {
    const html = markdownToHtml('Here:\n\n```js\nconst a = 1;\nconst b');
    expect(html).toContain('<pre><code class="language-js">');
    expect(html).toContain('const b');
    expect(html.match(/<pre>/g)).toHaveLength(1);
  });
});

describe('first layer: the rest of Markdown', () => {
  it('writes headings, emphasis, lists, quotes and rules', () => {
    const html = markdownToHtml('# One\n\n## Two\n\n**b** *i* ~~d~~\n\n- a\n- b\n  1. c\n\n> quote\n\n---');
    for (const part of ['<h1>One</h1>', '<h2>Two</h2>', '<strong>b</strong>', '<em>i</em>', '<del>d</del>', '<ul>', '<ol>', '<blockquote>', '<hr>']) expect(html).toContain(part);
    expectOnlySafeHtml(html);
  });

  it('keeps where a numbered list starts', () => {
    expect(markdownToHtml('3. three\n4. four')).toContain('<ol start="3">');
    expect(markdownToHtml('1. one')).toContain('<ol>');
  });

  it('draws a task list without a form control', () => {
    const html = markdownToHtml('- [x] done\n- [ ] todo');
    expect(html).not.toContain('<input');
    expect(html).toContain('<span class="md-check md-on"></span> done');
    expect(html).toContain('<span class="md-check"></span> todo');
  });

  it('writes a table and marks the alignment with a class', () => {
    const html = markdownToHtml('| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |');
    expect(html).toContain('<th>a</th>');
    expect(html).toContain('<th class="md-center">b</th>');
    expect(html).toContain('<td class="md-right">3</td>');
    expect(html).not.toContain('align=');
    expectOnlySafeHtml(html);
  });

  it('does not turn a single line end into a line break', () => {
    expect(markdownToHtml('one\ntwo')).toBe('<p>one\ntwo</p>\n');
  });
});

describe('lexBlocks', () => {
  it('cuts a reply into its top-level blocks', () => {
    const blocks = lexBlocks('# Title\n\nFirst.\n\n- a\n- b\n\n```js\nx\n```\n');
    expect(blocks.map((b) => b.tokens[0]!.type)).toEqual(['heading', 'paragraph', 'list', 'code']);
  });

  it('gives a block the same source while the text after it grows', () => {
    const a = lexBlocks('First paragraph.\n\nSecond par');
    const b = lexBlocks('First paragraph.\n\nSecond paragraph, now longer.\n\nThird.');
    expect(b[0]!.source).toBe(a[0]!.source);
    expect(b[1]!.source).not.toBe(a[1]!.source);
    expect(b).toHaveLength(3);
  });

  it('follows a reference to a link defined in another block', () => {
    expect(markdownToHtml('See [the docs][d].\n\n[d]: https://example.com/docs')).toContain('href="https://example.com/docs"');
    const without = lexBlocks('See [the docs][d].');
    const withDef = lexBlocks('See [the docs][d].\n\n[d]: https://example.com/docs');
    expect(withDef[0]!.source).not.toBe(without[0]!.source);
  });

  it('gives nothing for empty text', () => {
    expect(lexBlocks('')).toEqual([]);
    expect(markdownToHtml('\n\n')).toBe('');
  });
});

describe('tidyStreamingTail', () => {
  it('hides a code fence line until it is finished', () => {
    expect(tidyStreamingTail('Here:\n`')).toBe('Here:');
    expect(tidyStreamingTail('Here:\n``')).toBe('Here:');
    expect(tidyStreamingTail('Here:\n```')).toBe('Here:');
    expect(tidyStreamingTail('Here:\n```j')).toBe('Here:');
    expect(tidyStreamingTail('Here:\n```js')).toBe('Here:');
    expect(tidyStreamingTail('Here:\n```js\n')).toBe('Here:\n```js\n');
    expect(tidyStreamingTail('1. Run:\n   ```ba')).toBe('1. Run:');
    expect(tidyStreamingTail('~~')).toBe('');
  });

  it('hides a closing fence that is still being written, so no stray backticks show in the code', () => {
    expect(tidyStreamingTail('```js\nconst a = 1;\n``')).toBe('```js\nconst a = 1;');
    expect(markdownToHtml(tidyStreamingTail('```js\nconst a = 1;\n``'))).not.toContain('``');
  });

  it('leaves inline code and ordinary lines alone', () => {
    expect(tidyStreamingTail('Use `npm test` to')).toBe('Use `npm test` to');
    expect(tidyStreamingTail('`code` first')).toBe('`code` first');
    expect(tidyStreamingTail('plain text')).toBe('plain text');
    expect(tidyStreamingTail('')).toBe('');
  });

  it('hides the head of a table until its divider row is complete', () => {
    expect(tidyStreamingTail('Files:\n\n| File | Cha')).toBe('Files:\n');
    expect(tidyStreamingTail('Files:\n\n| File | Change |')).toBe('Files:\n');
    expect(tidyStreamingTail('Files:\n\n| File | Change |\n')).toBe('Files:\n');
    expect(tidyStreamingTail('Files:\n\n| File | Change |\n|--')).toBe('Files:\n');
    expect(tidyStreamingTail('Files:\n\n| File | Change |\n|---|')).toBe('Files:\n');
    expect(tidyStreamingTail('| File | Change |\n|---|')).toBe('');
  });

  it('shows the table from the moment the divider row has every column', () => {
    const head = 'Files:\n\n| File | Change |\n|---|---';
    expect(tidyStreamingTail(head)).toBe(head);
    expect(markdownToHtml(tidyStreamingTail(head))).toContain('<table>');
    const rows = 'Files:\n\n| File | Change |\n|---|---|\n| `a.js` | car';
    expect(tidyStreamingTail(rows)).toBe(rows);
    expect(markdownToHtml(rows)).toContain('<td>car</td>');
  });

  it('never shows raw pipes while a table streams in', () => {
    const full = 'Changes:\n\n| File | Change |\n|---|---|\n| `src/view.js` | cards |\n| `src/main.js` | error message |\n\nDone.';
    for (let cut = 0; cut <= full.length; cut++) {
      const html = markdownToHtml(tidyStreamingTail(full.slice(0, cut)));
      expect(html, `at ${cut}`).not.toMatch(/<p>[^<]*\|/);
    }
  });

  it('never shows stray backticks while a code block streams in', () => {
    const full = 'Run this:\n\n```bash\nnpm test\n```\n\nThen `npm run build`.';
    for (let cut = 0; cut <= full.length; cut++) {
      const html = markdownToHtml(tidyStreamingTail(full.slice(0, cut)));
      expect(html, `at ${cut}`).not.toMatch(/``/);
    }
  });
});

describe('escapeHtml', () => {
  it('escapes the five characters that matter', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});
