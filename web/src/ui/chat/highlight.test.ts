import { describe, expect, it } from 'vitest';
import { highlight, highlightTick, languageId, loadLanguage } from './highlight';

/** The text a browser would show for this HTML: tags gone, entities read back. */
const textOf = (html: string): string =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

describe('languageId', () => {
  it('knows the common names and short forms', () => {
    expect(languageId('js')).toBe('javascript');
    expect(languageId('TypeScript')).toBe('typescript');
    expect(languageId('tsx')).toBe('tsx');
    expect(languageId('py')).toBe('python');
    expect(languageId('bash')).toBe('shell');
    expect(languageId('sh')).toBe('shell');
    expect(languageId('yml')).toBe('yaml');
    expect(languageId('c++')).toBe('cpp');
    expect(languageId(' Rust ')).toBe('rust');
  });

  it('gives null for a language it cannot colour, and for odd input', () => {
    expect(languageId('klingon')).toBeNull();
    expect(languageId('')).toBeNull();
    expect(languageId('constructor')).toBeNull();
    expect(languageId('__proto__')).toBeNull();
    expect(languageId('toString')).toBeNull();
  });
});

describe('highlight', () => {
  it('stays plain until the language has loaded, then colours', async () => {
    const before = highlightTick.value;
    expect(highlight('let x = 1;', 'rust')).toBeNull();
    expect(await loadLanguage('rust')).toBe(true);
    expect(highlightTick.value).toBeGreaterThan(before);
    expect(highlight('let x = 1;', 'rust')).toContain('<span class="tok-k">let</span>');
  });

  it('marks keywords, strings, numbers and comments in JavaScript', async () => {
    await loadLanguage('js');
    const html = highlight('const n = 42; // answer\nconst s = "hi";', 'js')!;
    expect(html).toContain('<span class="tok-k">const</span>');
    expect(html).toContain('<span class="tok-n">42</span>');
    expect(html).toContain('<span class="tok-c">// answer</span>');
    expect(html).toContain('<span class="tok-s">"hi"</span>');
  });

  it('never changes the code itself', async () => {
    await Promise.all(['js', 'ts', 'tsx', 'json', 'css', 'html', 'python', 'go', 'java', 'cpp', 'php', 'sql', 'yaml', 'xml', 'md', 'bash', 'toml', 'diff', 'rb'].map(loadLanguage));
    const samples: [string, string][] = [
      ['js', 'if (a < b && c > d) { return `x${y}` }\n\n  // done\n'],
      ['ts', 'type A<T> = { [K in keyof T]?: T[K] };\nconst x: Array<number> = [];'],
      ['tsx', 'const el = <div className="a">{items.map((i) => <b key={i}>{i}</b>)}</div>;'],
      ['json', '{ "a": [1, 2, { "b": null }], "c": "<&>" }'],
      ['css', 'a > b { color: red; }\n@media (min-width: 10px) { .x::before { content: "<"; } }'],
      ['html', '<!doctype html>\n<div class="x" onclick="go()">a &amp; b<script>if (a < b) {}</script></div>'],
      ['python', 'def f(x):\n    return x < 3 and "a" or \'b\'  # note\n'],
      ['go', 'func main() {\n\tfmt.Println("a < b")\n}'],
      ['java', 'class A<T> { List<String> x = new ArrayList<>(); }'],
      ['cpp', '#include <vector>\nint main() { std::vector<int> v; return v.size() > 0; }'],
      ['php', '<?php echo "a" . $b; ?>'],
      ['sql', "SELECT a, b FROM t WHERE a < 3 AND b <> 'x';"],
      ['yaml', 'a:\n  - b: "c"\n  - d: <e>\n'],
      ['xml', '<a b="c"><![CDATA[x < y]]></a>'],
      ['md', '# Title\n\n- item with `code` and <b>html</b>\n'],
      ['bash', 'for f in *.txt; do echo "$f" > /dev/null; done\n'],
      ['toml', '[a]\nb = "c" # d\n'],
      ['diff', '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n'],
      ['rb', 'def f(x) = x < 3 ? "a" : :b'],
    ];
    for (const [lang, code] of samples) {
      const html = highlight(code, lang);
      expect(html, lang).not.toBeNull();
      expect(textOf(html!), lang).toBe(code);
    }
  });

  it('writes nothing but escaped text and token spans', async () => {
    await loadLanguage('html');
    const html = highlight('<img src=x onerror="alert(1)"><script>alert(2)</script>', 'html')!;
    const withoutSpans = html.replace(/<span class="tok-[a-z]{1,2}(?: tok-[a-z]{1,2})*">|<\/span>/g, '');
    expect(withoutSpans).not.toMatch(/[<>]/);
    expect(html).toContain('&lt;');
  });

  it('gives up on an unknown language and on code that is too long', async () => {
    expect(highlight('x', 'klingon')).toBeNull();
    expect(await loadLanguage('klingon')).toBe(false);
    await loadLanguage('js');
    expect(highlight('a;'.repeat(40_000), 'js')).toBeNull();
  });
});
