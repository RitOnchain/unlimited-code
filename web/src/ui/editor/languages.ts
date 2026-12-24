/**
 * Which language a file is written in, from its name. Nothing here loads CodeMirror: the grammars themselves
 * are fetched on demand by loadLanguage.ts, so this file is safe to use from anywhere in the UI.
 */
import type { WsPath } from '../../contracts';

export const LANGUAGES = {
  javascript: 'JavaScript',
  jsx: 'JavaScript JSX',
  typescript: 'TypeScript',
  tsx: 'TypeScript JSX',
  python: 'Python',
  html: 'HTML',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  sass: 'Sass',
  json: 'JSON',
  markdown: 'Markdown',
  rust: 'Rust',
  c: 'C',
  cpp: 'C++',
  java: 'Java',
  go: 'Go',
  php: 'PHP',
  sql: 'SQL',
  xml: 'XML',
  yaml: 'YAML',
  shell: 'Shell',
  toml: 'TOML',
  dockerfile: 'Dockerfile',
  ruby: 'Ruby',
  swift: 'Swift',
  kotlin: 'Kotlin',
  lua: 'Lua',
  perl: 'Perl',
  csharp: 'C#',
  scala: 'Scala',
  dart: 'Dart',
  objectivec: 'Objective-C',
  powershell: 'PowerShell',
  properties: 'Properties',
  diff: 'Diff',
  r: 'R',
  julia: 'Julia',
  haskell: 'Haskell',
  clojure: 'Clojure',
  erlang: 'Erlang',
  groovy: 'Groovy',
  protobuf: 'Protocol Buffers',
  nginx: 'Nginx',
  cmake: 'CMake',
} as const;

export type LanguageId = keyof typeof LANGUAGES;

const BY_EXTENSION: Record<string, LanguageId> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  jsx: 'jsx',
  ts: 'typescript', mts: 'typescript', cts: 'typescript',
  tsx: 'tsx',
  py: 'python', pyw: 'python', pyi: 'python',
  html: 'html', htm: 'html', xhtml: 'html', vue: 'html', svelte: 'html', astro: 'html',
  css: 'css', pcss: 'css', postcss: 'css',
  scss: 'scss',
  less: 'less',
  sass: 'sass',
  json: 'json', jsonc: 'json', json5: 'json', webmanifest: 'json', map: 'json', ipynb: 'json',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown', mdc: 'markdown',
  rs: 'rust',
  c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp', ino: 'cpp',
  java: 'java',
  go: 'go',
  php: 'php', phtml: 'php',
  sql: 'sql',
  xml: 'xml', svg: 'xml', xsl: 'xml', xsd: 'xml', plist: 'xml', csproj: 'xml', rss: 'xml',
  yaml: 'yaml', yml: 'yaml',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ksh: 'shell',
  toml: 'toml',
  dockerfile: 'dockerfile',
  rb: 'ruby', gemspec: 'ruby', rake: 'ruby',
  swift: 'swift',
  kt: 'kotlin', kts: 'kotlin',
  lua: 'lua',
  pl: 'perl', pm: 'perl',
  cs: 'csharp',
  scala: 'scala', sc: 'scala',
  dart: 'dart',
  m: 'objectivec', mm: 'objectivec',
  ps1: 'powershell', psm1: 'powershell',
  ini: 'properties', properties: 'properties', env: 'properties', conf: 'properties', cfg: 'properties',
  diff: 'diff', patch: 'diff',
  r: 'r',
  jl: 'julia',
  hs: 'haskell',
  clj: 'clojure', cljs: 'clojure', edn: 'clojure',
  erl: 'erlang',
  groovy: 'groovy', gradle: 'groovy',
  proto: 'protobuf',
  cmake: 'cmake',
};

/** whole file names (lower-cased) that say what they are without an extension */
const BY_NAME: Record<string, LanguageId> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  gemfile: 'ruby',
  rakefile: 'ruby',
  podfile: 'ruby',
  'cmakelists.txt': 'cmake',
  'nginx.conf': 'nginx',
  jenkinsfile: 'groovy',
  '.bashrc': 'shell',
  '.bash_profile': 'shell',
  '.zshrc': 'shell',
  '.zprofile': 'shell',
  '.profile': 'shell',
  '.env': 'properties',
  '.editorconfig': 'properties',
  '.npmrc': 'properties',
  '.gitconfig': 'properties',
  '.babelrc': 'json',
  '.eslintrc': 'json',
  '.prettierrc': 'json',
  'composer.lock': 'json',
  'cargo.lock': 'toml',
  'poetry.lock': 'toml',
  pipfile: 'toml',
};

/** The language of a file, or null when it is shown as plain text. */
export function languageOf(path: WsPath): LanguageId | null {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const named = BY_NAME[name];
  if (named) return named;
  // "Dockerfile.dev", ".env.local": the first part says what the file is
  if (name.startsWith('dockerfile.')) return 'dockerfile';
  if (name.startsWith('.env.')) return 'properties';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  return BY_EXTENSION[name.slice(dot + 1)] ?? null;
}

/** The name to show for a file's language, for example in the status bar. */
export function languageName(path: WsPath): string {
  const id = languageOf(path);
  return id ? LANGUAGES[id] : 'Plain text';
}
