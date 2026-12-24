/**
 * Shows a model's reply. This is the only component in the chat and settings folders that sets inner HTML,
 * and it only ever sets what renderMarkdown returned.
 *
 * The reply is drawn block by block, so a streamed chunk rewrites the last block and leaves the others alone.
 * The header of a code block (language, Copy) and the links on file names are added afterwards with plain DOM
 * calls, never as HTML, so the sanitized markup stays within its fixed list of tags.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { actions } from '../../state/store';
import { copyText, memo } from './hooks';
import { highlightTick } from './highlight';
import { renderMarkdownBlocks } from './markdown';
import { fileSet } from './state';
import './base.css';
import './markdown.css';

const LANGUAGE_NAMES: Record<string, string> = {
  js: 'JavaScript', javascript: 'JavaScript', jsx: 'JSX', ts: 'TypeScript', typescript: 'TypeScript', tsx: 'TSX',
  py: 'Python', python: 'Python', sh: 'Shell', bash: 'Shell', shell: 'Shell', zsh: 'Shell', console: 'Shell',
  html: 'HTML', css: 'CSS', scss: 'SCSS', json: 'JSON', yaml: 'YAML', yml: 'YAML', md: 'Markdown', markdown: 'Markdown',
  rs: 'Rust', rust: 'Rust', go: 'Go', java: 'Java', c: 'C', cpp: 'C++', 'c++': 'C++', cs: 'C#', csharp: 'C#', php: 'PHP',
  sql: 'SQL', xml: 'XML', toml: 'TOML', rb: 'Ruby', ruby: 'Ruby', diff: 'Diff', dockerfile: 'Dockerfile', text: 'Text', txt: 'Text',
};

/** "src/view.js:12" -> the file and line, when that file is in the project. */
function fileTarget(text: string): { path: string; line?: number } | null {
  const m = /^(?:\.?\/)?([^\s:]+?)(?::(\d{1,7}))?$/.exec(text.trim());
  if (!m || !fileSet.peek().has(m[1]!)) return null;
  return m[2] ? { path: m[1]!, line: Number(m[2]) } : { path: m[1]! };
}

/** Adds what the sanitized HTML cannot carry: the code header with its Copy button, and links on file names. */
function decorate(root: HTMLElement): void {
  for (const pre of root.querySelectorAll('pre')) {
    const lang = /(?:^|\s)language-(\S+)/.exec(pre.firstElementChild?.className ?? '')?.[1] ?? '';
    const head = document.createElement('div');
    head.className = 'chat-md-codehead';
    const name = document.createElement('span');
    name.textContent = LANGUAGE_NAMES[lang] ?? (lang || 'Code');
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'chat-md-copy';
    copy.textContent = 'Copy';
    copy.setAttribute('aria-label', 'Copy code');
    head.append(name, copy);
    pre.before(head);
    pre.tabIndex = 0;
  }
  for (const code of root.querySelectorAll('code')) {
    if (code.parentElement?.tagName === 'PRE' || code.closest('a')) continue;
    const target = fileTarget(code.textContent ?? '');
    if (!target) continue;
    code.classList.add('chat-md-file');
    code.setAttribute('role', 'link');
    code.tabIndex = 0;
    code.dataset.path = target.path;
    if (target.line) code.dataset.line = String(target.line);
  }
}

const Block = memo(
  function Block({ html }: { html: string }) {
    const el = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
      if (el.current) decorate(el.current);
    }, [html]);
    return <div class="chat-md-block" ref={el} dangerouslySetInnerHTML={{ __html: html }} />;
  },
  (prev, next) => prev.html === next.html,
);

/** While a reply streams, redraw at most about fifteen times a second; the last chunk is never dropped. */
function useThrottled(text: string, live: boolean): string {
  const [shown, setShown] = useState(text);
  const latest = useRef(text);
  const timer = useRef(0);
  latest.current = text;
  useEffect(() => {
    if (!live) {
      clearTimeout(timer.current);
      timer.current = 0;
      return;
    }
    if (timer.current) return;
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      setShown(latest.current);
    }, 64);
  }, [text, live]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return live ? shown : text;
}

function onActivate(e: Event): void {
  const target = e.target as HTMLElement;
  const copy = target.closest<HTMLButtonElement>('.chat-md-copy');
  if (copy) {
    const pre = copy.parentElement?.nextElementSibling;
    void copyText((pre?.textContent ?? '').replace(/\n$/, '')).then((ok) => {
      copy.textContent = ok ? 'Copied' : 'Could not copy';
      setTimeout(() => {
        if (copy.isConnected) copy.textContent = 'Copy';
      }, 1600);
    });
    return;
  }
  const file = target.closest<HTMLElement>('.chat-md-file');
  if (file?.dataset.path) void actions.openFile(file.dataset.path, file.dataset.line ? Number(file.dataset.line) : undefined);
}

export function Markdown(props: { text: string; streaming?: boolean; class?: string }) {
  // read, so the reply is drawn again when a language finishes loading and its code can be coloured
  void highlightTick.value;
  const live = Boolean(props.streaming);
  const blocks = renderMarkdownBlocks(useThrottled(props.text, live), { streaming: live });
  return (
    <div
      class={`chat-md${live ? ' is-streaming' : ''}${props.class ? ` ${props.class}` : ''}`}
      onClick={onActivate}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.target as HTMLElement).classList.contains('chat-md-file')) onActivate(e);
      }}
    >
      {blocks.map((block) => (
        <Block key={block.key} html={block.html} />
      ))}
    </div>
  );
}
