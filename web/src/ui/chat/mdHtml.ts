/**
 * Markdown to HTML, the first of two safety layers. Only markdown.ts calls this, and it passes every result
 * through the sanitizer before anything reaches the page.
 *
 * A reply from a model is untrusted. This layer already gives it no way to write HTML of its own:
 *   - raw HTML in the text is shown as the characters that were typed, never as tags;
 *   - every tag in the output is written here, from a fixed list;
 *   - a link keeps its address only when it is http, https or mailto;
 *   - an image becomes a text link, so a reply can never make the page fetch anything.
 */
import { Marked } from 'marked';
import type { RendererObject, Token, Tokens } from 'marked';
import { highlight } from './highlight';

/** Every tag a reply can produce. The sanitizer in markdown.ts allows exactly these. */
export const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'span',
] as const;

/** The only attributes a reply can carry: where a link goes, our own class names, and where a numbered list starts. */
export const ALLOWED_ATTR = ['href', 'class', 'start'] as const;

/** Our own class names: token colours, a code block's language, and a few layout hooks. Nothing else gets through. */
export const CLASS_OK = /^(?:tok-[a-z]{1,2}|language-[a-z0-9+#.-]{1,24}|md-(?:right|center|check|on|plain))$/;

export const LINK_REL = 'noopener noreferrer nofollow';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escapes everything that means something in HTML, for text and for attribute values. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESCAPES[ch]!);
}

/** As escapeHtml, but an entity the writer typed on purpose (&amp; &lt; &#39; &nbsp;) is left to mean what it says. */
function escapeText(text: string): string {
  return text.replace(/[<>"']|&(?!(?:#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});)/g, (ch) => ESCAPES[ch]!);
}

/**
 * The address to put in a link, or null when it must not become one.
 * Only http, https and mailto pass. Control characters are refused outright, since browsers drop them
 * while reading an address and "java\tscript:" would otherwise slip by.
 */
export function safeUrl(raw: string): string | null {
  const href = raw.trim();
  if (href.length > 2048 || /[\u0000-\u001f\u007f]/.test(href)) return null;
  if (!/^(?:https?:\/\/|mailto:)[^\s]/i.test(href)) return null;
  let clean: string;
  try {
    clean = encodeURI(href).replace(/%25/g, '%');
    const url = new URL(clean);
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'mailto:') return null;
  } catch {
    return null;
  }
  return clean;
}

/** The language word after a code fence, cut down to something safe to print and to use in a class name. */
export function fenceLanguage(info: string | undefined): string {
  const word = (info ?? '').trim().split(/\s+/)[0] ?? '';
  const name = word.toLowerCase().replace(/^\{?\.?/, '').replace(/[^a-z0-9+#.-]/g, '');
  return name.slice(0, 24);
}

const link = (href: string, inner: string): string => `<a href="${escapeHtml(href)}" target="_blank" rel="${LINK_REL}">${inner}</a>`;

const renderer: RendererObject = {
  // Raw HTML never passes. It is printed as text, except a bare line break, which models use inside tables.
  html({ text }) {
    return /^<br\s*\/?>$/i.test(text.trim()) ? '<br>' : escapeHtml(text);
  },
  // marked prints text as it is when it believes it sits inside a raw HTML element. We never emit such an element, so always escape.
  text(token) {
    if ('tokens' in token && token.tokens) return this.parser.parseInline(token.tokens);
    return escapeText(token.text);
  },
  code({ text, lang }) {
    const name = fenceLanguage(lang);
    const body = (name ? highlight(text, name) : null) ?? escapeHtml(text);
    return `<pre><code${name ? ` class="language-${name}"` : ''}>${body}\n</code></pre>\n`;
  },
  codespan({ text }) {
    return `<code>${escapeHtml(text)}</code>`;
  },
  link({ href, tokens }) {
    const inner = this.parser.parseInline(tokens);
    const url = safeUrl(href);
    // a link cannot hold another link (an image inside a link is one already)
    return url && !inner.includes('<a ') ? link(url, inner) : inner;
  },
  // Never an <img>: loading it would call a server the reply chose. The address is offered as a link instead.
  image({ href, text }) {
    const url = safeUrl(href);
    const label = text.trim();
    if (!url) return escapeHtml(label ? `[image: ${label}]` : '[image]');
    return link(url, escapeHtml(label ? `Image: ${label}` : `Image: ${url}`));
  },
  checkbox({ checked }) {
    return `<span class="md-check${checked ? ' md-on' : ''}"></span> `;
  },
  tablecell(token) {
    const tag = token.header ? 'th' : 'td';
    const cls = token.align === 'right' ? ' class="md-right"' : token.align === 'center' ? ' class="md-center"' : '';
    return `<${tag}${cls}>${this.parser.parseInline(token.tokens)}</${tag}>\n`;
  },
};

const md = new Marked({ gfm: true, breaks: false, async: false, renderer });

export interface SourceBlock {
  /** the Markdown this block was made from; two blocks with the same source give the same HTML */
  source: string;
  tokens: Token[];
}

/**
 * Cuts a reply into its top-level blocks (paragraph, list, code block, table and so on).
 * Each block can be turned into HTML on its own, so while a reply streams only its last block is redone.
 */
export function lexBlocks(text: string): SourceBlock[] {
  const tokens = md.lexer(text);
  const refs = Object.keys(tokens.links).length ? `\u0000${JSON.stringify(tokens.links)}` : '';
  const blocks: SourceBlock[] = [];
  let loose: Token[] = [];
  const flush = (): void => {
    if (!loose.length) return;
    blocks.push({ source: `text\u0000${loose.map((t) => t.raw).join('')}${refs}`, tokens: loose });
    loose = [];
  };
  for (const token of tokens) {
    if (token.type === 'space' || token.type === 'def') {
      flush();
    } else if (token.type === 'text') {
      // marked joins neighbouring loose text into one paragraph, so they have to stay together
      loose.push(token);
    } else {
      flush();
      blocks.push({ source: `${token.type}\u0000${token.raw}${refs}`, tokens: [token] });
    }
  }
  flush();
  return blocks;
}

/** HTML for one block. Not yet sanitized. */
export function blockToHtml(block: SourceBlock): string {
  return md.parser(block.tokens);
}

/** HTML for a whole reply. Not yet sanitized: for the tests of this layer and for markdown.ts. */
export function markdownToHtml(text: string): string {
  return lexBlocks(text).map(blockToHtml).join('');
}

const cells = (row: string): string[] => {
  const inner = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner === '' ? [] : inner.split(/(?<!\\)\|/);
};

const startsTableRow = (line: string | undefined): boolean => line !== undefined && /^\s*\|/.test(line);

/**
 * Hides the half-written tail of a reply that is still streaming, so the page does not flicker:
 *   - a code fence line that is not finished yet ("``" or "```ty"), which would show as stray backticks or a wrong language;
 *   - the head of a table before its divider row is complete, which would show as lines of pipes.
 * Everything hidden here appears as soon as the next characters settle what it is.
 */
export function tidyStreamingTail(text: string): string {
  const cut = text.lastIndexOf('\n');
  const last = text.slice(cut + 1);
  const rest = cut < 0 ? '' : text.slice(0, cut);

  if (/^\s*(?:`{1,2}|~{1,2})$/.test(last) || /^\s*(?:`{3,}|~{3,})[^`\n]*$/.test(last)) return rest;

  const prevCut = rest.lastIndexOf('\n');
  const prev = cut < 0 ? undefined : rest.slice(prevCut + 1);
  const before = prevCut < 0 ? undefined : rest.slice(rest.lastIndexOf('\n', prevCut - 1) + 1, prevCut);

  // a first table row, still alone
  if (startsTableRow(last) && !startsTableRow(prev)) return rest;

  // a first table row and a divider row that is not complete yet
  if (startsTableRow(prev) && !startsTableRow(before) && /^[\s|:-]*$/.test(last)) {
    const done = cells(last).filter((c) => /^\s*:?-+:?\s*$/.test(c)).length;
    if (done < cells(prev!).length) return prevCut < 0 ? '' : rest.slice(0, prevCut);
  }
  return text;
}

/** Marked's own types, re-exported for markdown.ts. */
export type { Tokens };
