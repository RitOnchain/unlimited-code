/**
 * Fetches a language's grammar the first time a file of that kind is opened, so the first load of the app stays small.
 * Each grammar is its own chunk; a second request for the same language reuses the first.
 */
import { LanguageSupport, StreamLanguage } from '@codemirror/language';
import type { StreamParser } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import type { LanguageId } from './languages';

const legacy = (parser: StreamParser<unknown>): Extension => new LanguageSupport(StreamLanguage.define(parser));

const LOADERS: Record<LanguageId, () => Promise<Extension>> = {
  javascript: () => import('@codemirror/lang-javascript').then((m) => m.javascript()),
  jsx: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true })),
  typescript: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true })),
  tsx: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true, typescript: true })),
  python: () => import('@codemirror/lang-python').then((m) => m.python()),
  html: () => import('@codemirror/lang-html').then((m) => m.html()),
  css: () => import('@codemirror/lang-css').then((m) => m.css()),
  scss: () => import('@codemirror/legacy-modes/mode/css').then((m) => legacy(m.sCSS)),
  less: () => import('@codemirror/legacy-modes/mode/css').then((m) => legacy(m.less)),
  sass: () => import('@codemirror/legacy-modes/mode/sass').then((m) => legacy(m.sass)),
  json: () => import('@codemirror/lang-json').then((m) => m.json()),
  markdown: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  rust: () => import('@codemirror/lang-rust').then((m) => m.rust()),
  c: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  cpp: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  java: () => import('@codemirror/lang-java').then((m) => m.java()),
  go: () => import('@codemirror/lang-go').then((m) => m.go()),
  php: () => import('@codemirror/lang-php').then((m) => m.php()),
  sql: () => import('@codemirror/lang-sql').then((m) => m.sql()),
  xml: () => import('@codemirror/lang-xml').then((m) => m.xml()),
  yaml: () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
  shell: () => import('@codemirror/legacy-modes/mode/shell').then((m) => legacy(m.shell)),
  toml: () => import('@codemirror/legacy-modes/mode/toml').then((m) => legacy(m.toml)),
  dockerfile: () => import('@codemirror/legacy-modes/mode/dockerfile').then((m) => legacy(m.dockerFile)),
  ruby: () => import('@codemirror/legacy-modes/mode/ruby').then((m) => legacy(m.ruby)),
  swift: () => import('@codemirror/legacy-modes/mode/swift').then((m) => legacy(m.swift)),
  kotlin: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.kotlin)),
  lua: () => import('@codemirror/legacy-modes/mode/lua').then((m) => legacy(m.lua)),
  perl: () => import('@codemirror/legacy-modes/mode/perl').then((m) => legacy(m.perl)),
  csharp: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.csharp)),
  scala: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.scala)),
  dart: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.dart)),
  objectivec: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.objectiveC)),
  powershell: () => import('@codemirror/legacy-modes/mode/powershell').then((m) => legacy(m.powerShell)),
  properties: () => import('@codemirror/legacy-modes/mode/properties').then((m) => legacy(m.properties)),
  diff: () => import('@codemirror/legacy-modes/mode/diff').then((m) => legacy(m.diff)),
  r: () => import('@codemirror/legacy-modes/mode/r').then((m) => legacy(m.r)),
  julia: () => import('@codemirror/legacy-modes/mode/julia').then((m) => legacy(m.julia)),
  haskell: () => import('@codemirror/legacy-modes/mode/haskell').then((m) => legacy(m.haskell)),
  clojure: () => import('@codemirror/legacy-modes/mode/clojure').then((m) => legacy(m.clojure)),
  erlang: () => import('@codemirror/legacy-modes/mode/erlang').then((m) => legacy(m.erlang)),
  groovy: () => import('@codemirror/legacy-modes/mode/groovy').then((m) => legacy(m.groovy)),
  protobuf: () => import('@codemirror/legacy-modes/mode/protobuf').then((m) => legacy(m.protobuf)),
  nginx: () => import('@codemirror/legacy-modes/mode/nginx').then((m) => legacy(m.nginx)),
  cmake: () => import('@codemirror/legacy-modes/mode/cmake').then((m) => legacy(m.cmake)),
};

const loaded = new Map<LanguageId, Promise<Extension>>();

/** Resolves to the editor extension for a language. A failed fetch is not remembered, so the next file tries again. */
export function loadLanguage(id: LanguageId): Promise<Extension> {
  let pending = loaded.get(id);
  if (!pending) {
    pending = LOADERS[id]();
    loaded.set(id, pending);
    pending.catch(() => loaded.delete(id));
  }
  return pending;
}
