/**
 * Turns a project's ES modules into something a sandboxed frame can load without a server.
 *
 * A module is read, compiled when it is TypeScript or JSX, and every import of another project file is replaced
 * by a data: address that holds that file, done the same way first (bottom-up). A page then needs one address
 * for its entry module. Packages ("react") are not bundled: a page gets an import map that points them at
 * esm.sh, and a script run, which has no import maps, gets the esm.sh address written in place.
 */
import { transform, type Transform } from 'sucrase';
import type { Workspace, WsPath } from '../contracts';
import { dirname, extname, joinPath, normalizePath } from '../engine';

export interface ImportRef {
  /** where the quoted specifier starts and ends in the code, quotes included */
  start: number;
  end: number;
  value: string;
}

const isWordChar = (c: string | undefined): boolean => c !== undefined && /[\w$\u00a0-\uffff]/.test(c);
const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';

/** Words after which a "/" starts a regular expression, not a division. */
const BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/** Words whose parentheses are followed by a statement, where a "/" again starts a regular expression. */
const CONTROL = new Set(['if', 'while', 'for', 'with']);

/**
 * Finds the module specifiers of a JavaScript file: import and export ... from statements, and import("...") calls
 * with a plain string. It walks the code once and skips strings, template text, comments and regular expressions,
 * so the word "import" inside any of those is not mistaken for one.
 */
export function scanImports(code: string): ImportRef[] {
  const refs: ImportRef[] = [];
  const n = code.length;
  let i = 0;
  /** the last thing seen that was not space or a comment: decides what a "/" means */
  let prev = '';
  /** for each open "${" inside a template, how many "{" are open inside it */
  const templates: number[] = [];
  /** for each open "(", whether it belongs to if, while, for or with: after its ")" a statement starts */
  const parens: boolean[] = [];

  const skipSpace = (from: number): number => {
    let j = from;
    for (;;) {
      while (isSpace(code[j])) j++;
      if (code[j] === '/' && code[j + 1] === '/') {
        const end = code.indexOf('\n', j);
        j = end === -1 ? n : end;
      } else if (code[j] === '/' && code[j + 1] === '*') {
        const end = code.indexOf('*/', j + 2);
        j = end === -1 ? n : end + 2;
      } else {
        return j;
      }
    }
  };

  /** The index after a quoted string that starts at `from`, and its text. */
  const readString = (from: number): { end: number; value: string } => {
    const quote = code[from];
    let j = from + 1;
    let value = '';
    while (j < n && code[j] !== quote && code[j] !== '\n') {
      if (code[j] === '\\') {
        value += code[j + 1] ?? '';
        j += 2;
      } else {
        value += code[j++];
      }
    }
    return { end: Math.min(j + 1, n), value };
  };

  /** Skips template text from just after a backtick or a closing "}". Returns the index after the closing backtick or the "${". */
  const skipTemplate = (from: number): number => {
    let j = from;
    while (j < n) {
      const c = code[j];
      if (c === '\\') j += 2;
      else if (c === '`') return j + 1;
      else if (c === '$' && code[j + 1] === '{') {
        templates.push(0);
        return j + 2;
      } else j++;
    }
    return n;
  };

  /** After "import x, {y}" or "export {a}" or "export *": the index of the quote that follows "from", or -1. */
  const findFrom = (from: number): number => {
    let j = from;
    for (let guard = 0; guard < 4000 && j < n; guard++) {
      j = skipSpace(j);
      const c = code[j];
      if (c === '{' || c === '}' || c === ',' || c === '*') j++;
      else if (c === '"' || c === "'") j = readString(j).end;
      else if (isWordChar(c)) {
        let k = j;
        while (isWordChar(code[k])) k++;
        if (code.slice(j, k) === 'from') {
          const q = skipSpace(k);
          if (code[q] === '"' || code[q] === "'") return q;
        }
        j = k;
      } else return -1;
    }
    return -1;
  };

  const add = (quoteAt: number): number => {
    const s = readString(quoteAt);
    refs.push({ start: quoteAt, end: s.end, value: s.value });
    return s.end;
  };

  while (i < n) {
    const c = code[i] as string;
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === '/' && (code[i + 1] === '/' || code[i + 1] === '*')) {
      i = skipSpace(i);
      continue;
    }
    if (c === '"' || c === "'") {
      i = readString(i).end;
      prev = 'value';
      continue;
    }
    if (c === '`') {
      i = skipTemplate(i + 1);
      prev = 'value';
      continue;
    }
    if (c === '{') {
      if (templates.length > 0) templates[templates.length - 1] = (templates[templates.length - 1] as number) + 1;
      i++;
      prev = '{';
      continue;
    }
    if (c === '}') {
      const depth = templates[templates.length - 1];
      if (depth === 0) {
        templates.pop();
        i = skipTemplate(i + 1);
        prev = 'value';
      } else {
        if (depth !== undefined) templates[templates.length - 1] = depth - 1;
        i++;
        prev = '}';
      }
      continue;
    }
    if (c === '(') {
      parens.push(prev === 'control');
      i++;
      prev = '(';
      continue;
    }
    if (c === ')') {
      i++;
      prev = parens.pop() === true ? 'keyword' : ')';
      continue;
    }
    if (c === '/') {
      const division = prev === 'value' || prev === ')' || prev === ']';
      if (!division) {
        // A regular expression: skip to its closing slash. If the line ends first, it was a division after all.
        let j = i + 1;
        let inClass = false;
        while (j < n && code[j] !== '\n') {
          const r = code[j];
          if (r === '\\') j++;
          else if (r === '[') inClass = true;
          else if (r === ']') inClass = false;
          else if (r === '/' && !inClass) break;
          j++;
        }
        if (code[j] === '/') {
          i = j + 1;
          while (isWordChar(code[i])) i++;
          prev = 'value';
          continue;
        }
      }
      i++;
      prev = '/';
      continue;
    }
    if (isWordChar(c)) {
      let j = i;
      while (isWordChar(code[j])) j++;
      const word = code.slice(i, j);
      const afterDot = prev === '.';
      if (!afterDot && word === 'import') {
        const next = skipSpace(j);
        const ch = code[next];
        if (ch === '(') {
          const q = skipSpace(next + 1);
          if (code[q] === '"' || code[q] === "'") {
            const s = readString(q);
            const close = skipSpace(s.end);
            if (code[close] === ')' || code[close] === ',') refs.push({ start: q, end: s.end, value: s.value });
          }
        } else if (ch === '"' || ch === "'") {
          i = add(next);
          prev = 'value';
          continue;
        } else if (ch !== '.' && ch !== ':' && ch !== '=' && ch !== undefined) {
          const q = findFrom(next);
          if (q !== -1) {
            i = add(q);
            prev = 'value';
            continue;
          }
        }
      } else if (!afterDot && word === 'export') {
        const next = skipSpace(j);
        if (code[next] === '{' || code[next] === '*') {
          const q = findFrom(next);
          if (q !== -1) {
            i = add(q);
            prev = 'value';
            continue;
          }
        }
      }
      i = j;
      prev = afterDot ? 'value' : CONTROL.has(word) ? 'control' : BEFORE_REGEX.has(word) ? 'keyword' : 'value';
      continue;
    }
    i++;
    prev = c;
  }
  return refs;
}

/* ───────── compiling ───────── */

const JS_EXTENSIONS = ['.js', '.mjs', '.jsx', '.ts', '.tsx', '.mts'];

export function isScriptPath(path: WsPath): boolean {
  return JS_EXTENSIONS.includes(extname(path));
}

/** A cheap test for JSX in a plain .js file: a tag that follows something a tag can follow in an expression. */
function looksLikeJsx(code: string): boolean {
  return /(?:^|[(=,:?&|;{}\n]|return)\s*<(?:[A-Za-z][\w.]*(?:\s[^<>]*)?\/?>|>)/.test(code);
}

export interface CompileOptions {
  /** how JSX is turned into calls: "automatic" imports a runtime, "classic" calls React.createElement */
  jsx: 'automatic' | 'classic';
  /** the package that provides the automatic runtime: "react" or "preact" */
  jsxSource: string;
}

/** Plain JavaScript for a TypeScript or JSX file. Other files come back unchanged. Line numbers stay the same. */
export function compile(path: WsPath, code: string, opts: CompileOptions): string {
  const ext = extname(path);
  const transforms: Transform[] = [];
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts') transforms.push('typescript');
  if (ext === '.tsx' || ext === '.jsx' || ((ext === '.js' || ext === '.mjs') && looksLikeJsx(code))) transforms.push('jsx');
  if (transforms.length === 0) return code;
  return transform(code, {
    transforms,
    jsxRuntime: opts.jsx,
    jsxImportSource: opts.jsxSource,
    production: true,
    disableESTransforms: true,
    filePath: path,
  }).code;
}

/* ───────── addresses ───────── */

export function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** A data: address for JavaScript text. The last line names the file, so error messages can say where they came from. */
export function scriptUrl(code: string, name: string): string {
  return `data:text/javascript;base64,${base64(new TextEncoder().encode(`${code}\n//# sourceURL=${encodeURI(name)}`))}`;
}

const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dgram', 'dns', 'events', 'fs', 'http', 'http2', 'https', 'module', 'net', 'os',
  'path', 'perf_hooks', 'process', 'readline', 'stream', 'string_decoder', 'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
]);

/** "react-dom/client" gives ["react-dom", "/client"]; "@scope/pkg/x" gives ["@scope/pkg", "/x"]. */
function splitPackage(specifier: string): [string, string] {
  const parts = specifier.split('/');
  const count = specifier.startsWith('@') ? 2 : 1;
  const rest = parts.slice(count).join('/');
  return [parts.slice(0, count).join('/'), rest === '' ? '' : `/${rest}`];
}

/** A package.json range as the short version esm.sh understands: "^18.2.0" gives "18", "~1.4.2" gives "1.4". */
export function esmVersion(range: string | undefined): string {
  const m = /^([\^~]?)(\d+)(?:\.(\d+))?(?:\.(\d+))?(-[\w.]+)?$/.exec((range ?? '').trim());
  if (!m) return '';
  const [, mark, major, minor, patch, tag] = m;
  const exact = [major, minor, patch].filter((p) => p !== undefined).join('.') + (tag ?? '');
  if (mark === '~') return minor === undefined ? `${major}` : `${major}.${minor}`;
  if (mark === '^') {
    if (major !== '0') return `${major}`;
    return minor === undefined || minor !== '0' ? [major, minor].filter((p) => p !== undefined).join('.') : exact;
  }
  return exact;
}

export function esmUrl(specifier: string, deps: Record<string, string>): string {
  const [name, rest] = splitPackage(specifier);
  const version = esmVersion(deps[name]);
  return `https://esm.sh/${name}${version === '' ? '' : `@${version}`}${rest}`;
}

/** The dependencies a project's package.json lists, of every kind, by name. */
export async function readDependencies(ws: Workspace): Promise<Record<string, string>> {
  const deps: Record<string, string> = {};
  try {
    const pkg: unknown = JSON.parse(await ws.readText('package.json'));
    if (typeof pkg !== 'object' || pkg === null) return deps;
    for (const field of ['peerDependencies', 'devDependencies', 'dependencies']) {
      const group = (pkg as Record<string, unknown>)[field];
      if (typeof group !== 'object' || group === null) continue;
      for (const [name, range] of Object.entries(group)) if (typeof range === 'string') deps[name] = range;
    }
  } catch {
    // no package.json, or not one that can be read: every package is loaded at its latest version
  }
  return deps;
}

const isRemote = (specifier: string): boolean => /^[a-z][a-z0-9+.-]*:/i.test(specifier) || specifier.startsWith('//');
const isRelative = (specifier: string): boolean => specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/') || specifier === '.' || specifier === '..';

export interface BundlerHooks {
  /** a module that makes a stylesheet take effect when it is imported, or null when it cannot be read */
  styleModule?(path: WsPath): Promise<string | null>;
  /** a data: address for an image or another asset, or null when it is missing or too large */
  assetUrl?(path: WsPath): Promise<string | null>;
}

export class ModuleBundler {
  /** every package specifier that was imported, for the import map of a page */
  readonly packages = new Set<string>();
  /** true when some module calls fetch(), so the page needs its small data files */
  usesFetch = false;
  private readonly warned = new Set<string>();
  private readonly ready = new Map<WsPath, Promise<string | null>>();
  private readonly loading: WsPath[] = [];
  private known: Set<WsPath> | null = null;
  private compileOptions: CompileOptions;

  constructor(
    private readonly ws: Workspace,
    /** a page has an import map for packages; a worker needs their full addresses written in */
    private readonly target: 'page' | 'worker',
    private readonly deps: Record<string, string>,
    private readonly warn: (text: string) => void,
    private readonly hooks: BundlerHooks = {},
  ) {
    this.compileOptions = { jsx: 'automatic', jsxSource: 'preact' in deps && !('react' in deps) ? 'preact' : 'react' };
  }

  private warnOnce(text: string): void {
    if (this.warned.has(text)) return;
    this.warned.add(text);
    this.warn(text);
  }

  private async exists(path: WsPath): Promise<boolean> {
    if (this.known === null) this.known = new Set((await this.ws.tree()).map((f) => f.path));
    if (this.known.has(path)) return true;
    // tree() hides ignored folders; a file there can still be imported by its exact path.
    return (await this.ws.stat(path).catch(() => null))?.kind === 'file';
  }

  /** The file an import of `specifier` from `from` means, trying the endings that bundlers try. */
  async resolve(specifier: string, from: WsPath): Promise<WsPath | null> {
    const bare = specifier.split('#')[0]?.split('?')[0] ?? '';
    const clean = normalizePath(bare.startsWith('/') ? bare : joinPath(dirname(from), bare));
    if (!clean.ok) return null;
    const p = clean.path;
    const candidates = [p];
    const ext = extname(p);
    // TypeScript projects write "./a.js" for a file that is a.ts on disk.
    if (ext === '.js' || ext === '.mjs' || ext === '.jsx') {
      const stem = p.slice(0, -ext.length);
      candidates.push(`${stem}.ts`, `${stem}.tsx`);
    }
    for (const e of [...JS_EXTENSIONS, '.json']) candidates.push(p + e);
    for (const e of JS_EXTENSIONS) candidates.push(joinPath(p, `index${e}`));
    for (const candidate of candidates) {
      if (candidate !== '' && (await this.exists(candidate))) return candidate;
    }
    return null;
  }

  /** The data: address of a module and everything it imports, or null when the file cannot be read. */
  load(path: WsPath): Promise<string | null> {
    let pending = this.ready.get(path);
    if (!pending) {
      pending = this.build(path);
      this.ready.set(path, pending);
    }
    return pending;
  }

  private async build(path: WsPath): Promise<string | null> {
    const ext = extname(path);
    if (ext === '.css') {
      const code = this.target === 'page' ? ((await this.hooks.styleModule?.(path)) ?? null) : 'export default "";';
      return code === null ? null : scriptUrl(code, path);
    }
    if (ext !== '.json' && !isScriptPath(path)) {
      const url = (await this.hooks.assetUrl?.(path)) ?? null;
      return url === null ? null : scriptUrl(`export default ${JSON.stringify(url)};`, path);
    }
    let source: string;
    try {
      source = await this.ws.readText(path);
    } catch {
      this.warnOnce(`${path} could not be read as text.`);
      return null;
    }
    if (ext === '.json') {
      try {
        return scriptUrl(`export default ${JSON.stringify(JSON.parse(source))};`, path);
      } catch {
        this.warnOnce(`${path} is not valid JSON.`);
        return scriptUrl(`throw new SyntaxError(${JSON.stringify(`${path} is not valid JSON.`)});`, path);
      }
    }
    this.loading.push(path);
    try {
      return scriptUrl(await this.rewrite(this.compileModule(path, source), path), path);
    } finally {
      this.loading.pop();
    }
  }

  compileModule(path: WsPath, source: string): string {
    try {
      return compile(path, source, this.compileOptions);
    } catch (e) {
      this.warnOnce(`${path} could not be compiled: ${e instanceof Error ? e.message.split('\n')[0] : 'syntax error'}`);
      return source;
    }
  }

  /** Replaces the specifiers of project files in `code` (already plain JavaScript) by data: addresses. */
  async rewrite(code: string, from: WsPath): Promise<string> {
    if (!this.usesFetch && /\bfetch\s*\(/.test(code)) this.usesFetch = true;
    let out = '';
    let at = 0;
    for (const ref of scanImports(code)) {
      const replacement = await this.address(ref.value, from);
      if (replacement === null) continue;
      out += code.slice(at, ref.start) + JSON.stringify(replacement.url);
      at = ref.end;
      if (replacement.dropAttributes) {
        // "with { type: 'json' }" would now be wrong: the JSON file has become a JavaScript module.
        const attrs = /^\s*(?:with|assert)\s*\{[^}]*\}/.exec(code.slice(at));
        if (attrs) at += attrs[0].length;
      }
    }
    return out + code.slice(at);
  }

  private async address(specifier: string, from: WsPath): Promise<{ url: string; dropAttributes: boolean } | null> {
    if (specifier === '' || isRemote(specifier)) {
      if (specifier.startsWith('node:')) this.warnOnce(`${from} imports "${specifier}", a Node.js module that does not exist in a browser.`);
      return null;
    }
    if (!isRelative(specifier)) {
      const [name] = splitPackage(specifier);
      if (NODE_BUILTINS.has(name)) {
        this.warnOnce(`${from} imports "${specifier}", a Node.js module that does not exist in a browser.`);
        return null;
      }
      this.packages.add(specifier);
      this.warnOnce(`loads ${name} from esm.sh`);
      return this.target === 'worker' ? { url: esmUrl(specifier, this.deps), dropAttributes: false } : null;
    }
    const path = await this.resolve(specifier, from);
    if (path === null) {
      this.warnOnce(`${from} imports "${specifier}", which was not found in the project.`);
      return null;
    }
    const cycleStart = this.loading.indexOf(path);
    if (cycleStart !== -1) {
      this.warnOnce(`Import cycle: ${[...this.loading.slice(cycleStart), path].join(' -> ')}. The last of these imports is left as it is and will not load.`);
      return null;
    }
    const url = await this.load(path);
    if (url === null) {
      this.warnOnce(`${from} imports "${specifier}", which could not be loaded.`);
      return null;
    }
    return { url, dropAttributes: extname(path) === '.json' };
  }
}
