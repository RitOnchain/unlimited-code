/**
 * renderMarkdown: the only way text from a model becomes HTML in this app.
 *
 * Two layers, each safe without the other:
 *   1. mdHtml.ts turns Markdown into HTML built from a fixed list of tags. Raw HTML in the reply is printed as text.
 *   2. DOMPurify then checks that HTML against the same list: no other tag, no attribute but a link's address,
 *      our own class names and a list's start number, and no address that is not http, https or mailto.
 *
 * If the sanitizer cannot be shown to work in this browser (it is tested once on a known bad sample),
 * replies are shown as plain text instead. Nothing here ever loads an image, a frame, a style or a script.
 */
import createDOMPurify from 'dompurify';
import { highlightTick } from './highlight';
import { ALLOWED_ATTR, ALLOWED_TAGS, CLASS_OK, LINK_REL, blockToHtml, escapeHtml, lexBlocks, tidyStreamingTail } from './mdHtml';

export interface RenderOptions {
  /** the reply is still arriving: keep a half-written code fence or table head out of sight until it settles */
  streaming?: boolean;
}

export interface MarkdownBlock {
  /** stable while the block only grows, so the view can update it in place */
  key: string;
  html: string;
}

export interface MarkdownRenderer {
  /** false when the sanitizer failed its self-test; replies are then shown as plain text */
  readonly working: boolean;
  render(text: string, options?: RenderOptions): string;
  /** The same HTML as render, cut into top-level blocks. */
  blocks(text: string, options?: RenderOptions): MarkdownBlock[];
  /** The second layer alone: cleans HTML from anywhere. Returns null when the sanitizer does not work here. */
  sanitize(html: string): string | null;
}

/** Longer than this and a reply is shown as plain text: no reply needs it, and parsing it would stall the page. */
const MAX_MARKDOWN = 400_000;
const CACHE_SIZE = 1500;

const PURIFY_CONFIG = {
  ALLOWED_TAGS: [...ALLOWED_TAGS],
  ALLOWED_ATTR: [...ALLOWED_ATTR],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  ALLOWED_URI_REGEXP: /^(?:https?|mailto):/i,
  // "start" is a number, not an address; the hook below checks it
  ADD_URI_SAFE_ATTR: ['start'],
  KEEP_CONTENT: true,
  RETURN_TRUSTED_TYPE: false,
};

/**
 * Small samples a working sanitizer must clean in exactly this way. They are kept apart and simple on purpose:
 * each one shows a different part doing its job (tags, handlers, addresses, our own rules for links and classes).
 */
const PROBES: { html: string; want: string }[] = [
  // No on* attributes in these samples: under the page's content security policy the browser reports each one
  // it parses as a blocked handler, which would put two errors in the console of every visitor. That handlers
  // are removed is covered by the attack list in markdownAttacks.ts, which the tests run.
  { html: '<p>ok<b title="1">b</b><i style="x:1">i</i></p>', want: '<p>okbi</p>' },
  { html: '<p>x<img src="x"></p><script>1</script>', want: '<p>x</p>' },
  { html: '<p><a href="javascript:1">j</a></p>', want: '<p><a>j</a></p>' },
  { html: '<a href="https://ok.example" target="_self" id="x">l</a>', want: `<a href="https://ok.example" target="_blank" rel="${LINK_REL}">l</a>` },
  { html: '<span class="tok-k evil">s</span><ol start="x"><li>a</li></ol>', want: '<span class="tok-k">s</span><ol><li>a</li></ol>' },
];

function plainText(text: string): string {
  return text === '' ? '' : `<p class="md-plain">${escapeHtml(text)}</p>`;
}

type Sanitize = (html: string) => string;

function makeSanitizer(win: unknown): Sanitize | null {
  try {
    if (!win) return null;
    const purify = createDOMPurify(win as Parameters<typeof createDOMPurify>[0]);
    if (!purify.isSupported) return null;

    purify.addHook('uponSanitizeAttribute', (node, data) => {
      if (data.attrName === 'class') {
        const kept = data.attrValue.split(/\s+/).filter((name) => CLASS_OK.test(name));
        if (kept.length) data.attrValue = kept.join(' ');
        else data.keepAttr = false;
      } else if (data.attrName === 'start') {
        if (node.nodeName !== 'OL' || !/^\d{1,9}$/.test(data.attrValue)) data.keepAttr = false;
      } else if (data.attrName === 'href') {
        if (node.nodeName !== 'A') data.keepAttr = false;
      }
    });
    // every link that survives opens in a new tab and tells the other site nothing about this one
    purify.addHook('afterSanitizeAttributes', (node) => {
      if (node.nodeName === 'A' && node.hasAttribute('href')) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', LINK_REL);
      }
    });

    const sanitize: Sanitize = (html) => String(purify.sanitize(html, PURIFY_CONFIG));
    return PROBES.every((probe) => sanitize(probe.html) === probe.want) ? sanitize : null;
  } catch {
    return null;
  }
}

/** Builds a renderer on the given window. The app uses the one below; tests make their own. */
export function createMarkdown(win: unknown): MarkdownRenderer {
  const sanitize = makeSanitizer(win);
  let cache = new Map<string, string>();
  let seenTick = highlightTick.peek();

  const blockHtml = (source: string, make: () => string): string => {
    // a language finished loading: code that was drawn plain can now be coloured
    if (seenTick !== highlightTick.peek()) {
      seenTick = highlightTick.peek();
      cache = new Map();
    }
    const hit = cache.get(source);
    if (hit !== undefined) return hit;
    const html = sanitize!(make());
    if (cache.size >= CACHE_SIZE) {
      const drop = [...cache.keys()].slice(0, CACHE_SIZE / 3);
      for (const key of drop) cache.delete(key);
    }
    cache.set(source, html);
    return html;
  };

  const blocks = (text: string, options: RenderOptions = {}): MarkdownBlock[] => {
    if (text === '') return [];
    if (!sanitize || text.length > MAX_MARKDOWN) return [{ key: '0', html: plainText(text) }];
    try {
      const source = options.streaming ? tidyStreamingTail(text) : text;
      return lexBlocks(source).map((block, index) => ({ key: String(index), html: blockHtml(block.source, () => blockToHtml(block)) }));
    } catch {
      return [{ key: '0', html: plainText(text) }];
    }
  };

  return {
    working: sanitize !== null,
    blocks,
    render: (text, options) => blocks(text, options).map((b) => b.html).join(''),
    sanitize: (html) => (sanitize ? sanitize(html) : null),
  };
}

let shared: MarkdownRenderer | null = null;

const renderer = (): MarkdownRenderer => (shared ??= createMarkdown(typeof window === 'undefined' ? null : window));

/** Markdown from a model, as safe HTML. */
export function renderMarkdown(text: string, options?: RenderOptions): string {
  return renderer().render(text, options);
}

/** The same, one piece per top-level block, for the view that updates a streaming reply block by block. */
export function renderMarkdownBlocks(text: string, options?: RenderOptions): MarkdownBlock[] {
  return renderer().blocks(text, options);
}

/** The sanitizer alone, for checks in a real browser. null when it does not work here. */
export function sanitizeHtml(html: string): string | null {
  return renderer().sanitize(html);
}
