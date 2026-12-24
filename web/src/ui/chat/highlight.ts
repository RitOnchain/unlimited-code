/**
 * Syntax colouring for code blocks in a reply. A small highlighter on top of @lezer/highlight and the CodeMirror
 * language parsers the editor already ships. A parser is fetched the first time its language shows up; until it
 * arrives, and for languages we do not know, the code is shown as plain text.
 *
 * The output is HTML made of escaped text and <span class="tok-x"> only. It still goes through the sanitizer.
 */
import { signal } from '@preact/signals';
import { highlightCode, tagHighlighter, tags as t } from '@lezer/highlight';

type Tree = Parameters<typeof highlightCode>[1];

interface CodeParser {
  parse(input: string): Tree;
}

/** One short class per kind of token; the colours are in markdown.css. */
const classes = tagHighlighter([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.self, t.unit], class: 'tok-k' },
  { tag: [t.string, t.character, t.attributeValue, t.inserted], class: 'tok-s' },
  { tag: [t.regexp, t.escape, t.special(t.string), t.deleted, t.invalid], class: 'tok-r' },
  { tag: [t.comment, t.meta, t.processingInstruction, t.documentMeta], class: 'tok-c' },
  { tag: [t.number, t.bool, t.null, t.atom, t.literal, t.color, t.constant(t.name), t.standard(t.name)], class: 'tok-n' },
  { tag: [t.typeName, t.className, t.namespace, t.tagName, t.heading], class: 'tok-t' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName, t.labelName, t.definition(t.variableName)], class: 'tok-f' },
  { tag: [t.propertyName, t.attributeName, t.link, t.url], class: 'tok-p' },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket], class: 'tok-o' },
]);

const lezer = <M>(load: () => Promise<M>, pick: (mod: M) => CodeParser) => (): Promise<CodeParser> => load().then(pick);

/** A CodeMirror 5 style mode, wrapped so it parses like the others. */
const legacy = <M>(load: () => Promise<M>, pick: (mod: M) => unknown) => async (): Promise<CodeParser> => {
  const [{ StreamLanguage }, mod] = await Promise.all([import('@codemirror/language'), load()]);
  return StreamLanguage.define(pick(mod) as Parameters<typeof StreamLanguage.define>[0]).parser;
};

const LOADERS: Record<string, () => Promise<CodeParser>> = {
  javascript: lezer(() => import('@codemirror/lang-javascript'), (m) => m.javascriptLanguage.parser),
  jsx: lezer(() => import('@codemirror/lang-javascript'), (m) => m.jsxLanguage.parser),
  typescript: lezer(() => import('@codemirror/lang-javascript'), (m) => m.typescriptLanguage.parser),
  tsx: lezer(() => import('@codemirror/lang-javascript'), (m) => m.tsxLanguage.parser),
  json: lezer(() => import('@codemirror/lang-json'), (m) => m.jsonLanguage.parser),
  css: lezer(() => import('@codemirror/lang-css'), (m) => m.cssLanguage.parser),
  html: lezer(() => import('@codemirror/lang-html'), (m) => m.htmlLanguage.parser),
  xml: lezer(() => import('@codemirror/lang-xml'), (m) => m.xmlLanguage.parser),
  python: lezer(() => import('@codemirror/lang-python'), (m) => m.pythonLanguage.parser),
  rust: lezer(() => import('@codemirror/lang-rust'), (m) => m.rustLanguage.parser),
  go: lezer(() => import('@codemirror/lang-go'), (m) => m.goLanguage.parser),
  java: lezer(() => import('@codemirror/lang-java'), (m) => m.javaLanguage.parser),
  cpp: lezer(() => import('@codemirror/lang-cpp'), (m) => m.cppLanguage.parser),
  php: lezer(() => import('@codemirror/lang-php'), (m) => m.phpLanguage.parser),
  sql: lezer(() => import('@codemirror/lang-sql'), (m) => m.StandardSQL.language.parser),
  yaml: lezer(() => import('@codemirror/lang-yaml'), (m) => m.yamlLanguage.parser),
  markdown: lezer(() => import('@codemirror/lang-markdown'), (m) => m.markdownLanguage.parser),
  shell: legacy(() => import('@codemirror/legacy-modes/mode/shell'), (m) => m.shell),
  dockerfile: legacy(() => import('@codemirror/legacy-modes/mode/dockerfile'), (m) => m.dockerFile),
  toml: legacy(() => import('@codemirror/legacy-modes/mode/toml'), (m) => m.toml),
  ruby: legacy(() => import('@codemirror/legacy-modes/mode/ruby'), (m) => m.ruby),
  lua: legacy(() => import('@codemirror/legacy-modes/mode/lua'), (m) => m.lua),
  swift: legacy(() => import('@codemirror/legacy-modes/mode/swift'), (m) => m.swift),
  diff: legacy(() => import('@codemirror/legacy-modes/mode/diff'), (m) => m.diff),
  csharp: legacy(() => import('@codemirror/legacy-modes/mode/clike'), (m) => m.csharp),
  kotlin: legacy(() => import('@codemirror/legacy-modes/mode/clike'), (m) => m.kotlin),
  powershell: legacy(() => import('@codemirror/legacy-modes/mode/powershell'), (m) => m.powerShell),
};

const ALIASES: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript',
  jsonc: 'json', json5: 'json',
  scss: 'css', less: 'css',
  htm: 'html', vue: 'html', svelte: 'html',
  svg: 'xml',
  py: 'python', python3: 'python',
  rs: 'rust',
  golang: 'go',
  c: 'cpp', h: 'cpp', 'c++': 'cpp', cc: 'cpp', hpp: 'cpp',
  mysql: 'sql', postgres: 'sql', postgresql: 'sql', sqlite: 'sql',
  yml: 'yaml',
  md: 'markdown',
  sh: 'shell', bash: 'shell', zsh: 'shell', console: 'shell', shellscript: 'shell',
  docker: 'dockerfile',
  rb: 'ruby',
  patch: 'diff',
  cs: 'csharp', 'c#': 'csharp',
  kt: 'kotlin',
  ps1: 'powershell', pwsh: 'powershell',
};

/** Past this size a block is left plain: colouring it again on every streamed chunk would cost too much. */
const MAX_CODE = 60_000;

const ready = new Map<string, CodeParser>();
const loading = new Map<string, Promise<boolean>>();

/** Goes up by one each time a language finishes loading, so views can draw their code again. */
export const highlightTick = signal(0);

/** The name we know a language by, or null when we cannot colour it. */
export function languageId(lang: string): string | null {
  const name = lang.trim().toLowerCase();
  const id = ALIASES[name] ?? name;
  return Object.hasOwn(LOADERS, id) ? id : null;
}

/** Fetches the parser for a language. Resolves to false when it is unknown or cannot be loaded. */
export function loadLanguage(lang: string): Promise<boolean> {
  const id = languageId(lang);
  if (!id) return Promise.resolve(false);
  if (ready.has(id)) return Promise.resolve(true);
  let pending = loading.get(id);
  if (!pending) {
    pending = LOADERS[id]!().then(
      (parser) => {
        ready.set(id, parser);
        highlightTick.value += 1;
        return true;
      },
      () => false,
    );
    loading.set(id, pending);
  }
  return pending;
}

const escapeCode = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Coloured HTML for the code, or null when it has to stay plain for now: unknown language, parser still on its
 * way (the fetch is started here), code too long, or the parser gave up.
 */
export function highlight(code: string, lang: string): string | null {
  const id = languageId(lang);
  if (!id || code.length > MAX_CODE) return null;
  const parser = ready.get(id);
  if (!parser) {
    void loadLanguage(id);
    return null;
  }
  try {
    let out = '';
    highlightCode(
      code,
      parser.parse(code),
      classes,
      (text, cls) => {
        out += cls ? `<span class="${cls}">${escapeCode(text)}</span>` : escapeCode(text);
      },
      () => {
        out += '\n';
      },
    );
    return out;
  } catch {
    return null;
  }
}
