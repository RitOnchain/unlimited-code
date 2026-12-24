import { describe, expect, test } from 'vitest';
import { compile, esmUrl, esmVersion, ModuleBundler, scanImports, scriptUrl } from './modules';
import { MemoryWorkspace } from './testing/memoryWorkspace';

const specifiers = (code: string): string[] => scanImports(code).map((r) => r.value);

/** The JavaScript inside a data: address made by scriptUrl. */
export function decodeModule(url: string): string {
  const prefix = 'data:text/javascript;base64,';
  if (!url.startsWith(prefix)) throw new Error(`not a module address: ${url.slice(0, 40)}`);
  return new TextDecoder().decode(Uint8Array.from(atob(url.slice(prefix.length)), (c) => c.charCodeAt(0)));
}

describe('scanImports', () => {
  test('finds every kind of import and re-export', () => {
    const code = `
      import a from './a.js';
      import { b, c as d } from "./b.js";
      import * as ns from './ns.js';
      import e, { f } from './e.js';
      import './side-effect.js';
      import from from './from.js';
      export { g } from './g.js';
      export * from './h.js';
      export * as all from './i.js';
      const lazy = () => import('./lazy.js');
      const also = await import( "./also.js" );
      import {
        multi,
        line,
      } from './multi.js';
      import react from 'react';
    `;
    expect(specifiers(code)).toEqual([
      './a.js', './b.js', './ns.js', './e.js', './side-effect.js', './from.js', './g.js', './h.js', './i.js', './lazy.js', './also.js', './multi.js', 'react',
    ]);
  });

  test('reports where each specifier sits, quotes included', () => {
    const code = `import x from './x.js'; import("./y.js")`;
    const refs = scanImports(code);
    expect(refs.map((r) => code.slice(r.start, r.end))).toEqual([`'./x.js'`, `"./y.js"`]);
  });

  test('ignores the word import inside strings, templates, comments and regular expressions', () => {
    const code = [
      `// import fake1 from './comment.js'`,
      `/* import fake2 from './block.js' */`,
      `const s1 = "import fake3 from './string.js'";`,
      `const s2 = 'import("./single.js")';`,
      'const t = `import fake4 from "./template.js" ${ import("./real-in-template.js") } and import("./still-template.js")`;',
      `const re = /import\\s+x from '\\/regex.js'/g;`,
      `const div = a / b / import.meta.url.length;`,
      `obj.import('./method.js');`,
      `const o = { import: './key.js' };`,
      `import real from './real.js';`,
      `export const notAnExport = 1;`,
      `export default function () {}`,
      `export { local };`,
      `const from = 'from';`,
    ].join('\n');
    expect(specifiers(code)).toEqual(['./real-in-template.js', './real.js']);
  });

  test('copes with tricky slashes and nested templates', () => {
    const code = [
      'const a = x / 2; const b = "/"; import one from "./one.js";',
      'if (ok) /quote\'s/.test(s); import two from "./two.js";',
      'const c = `${`inner ${1 + 1} \' " `}`; import three from "./three.js";',
      'const d = arr[0] / 3 / 4; const e = fn() / 2; import four from "./four.js";',
      'return /[/\'"]/.test(x); import five from "./five.js";',
      "const f = 'it\\'s'; import six from './six.js';",
    ].join('\n');
    expect(specifiers(code)).toEqual(['./one.js', './two.js', './three.js', './four.js', './five.js', './six.js']);
  });

  test('leaves computed dynamic imports alone', () => {
    expect(specifiers('import(name); import(`./${name}.js`); import("./a" + b); import("./fixed.js", { with: { type: "json" } });')).toEqual(['./fixed.js']);
    expect(specifiers('')).toEqual([]);
    expect(specifiers('import')).toEqual([]);
    expect(specifiers('import {')).toEqual([]);
  });
});

describe('esm.sh addresses', () => {
  test('turns package.json ranges into versions esm.sh understands', () => {
    expect(esmVersion('18.2.0')).toBe('18.2.0');
    expect(esmVersion('^18.2.0')).toBe('18');
    expect(esmVersion('~1.4.2')).toBe('1.4');
    expect(esmVersion('^0.5.3')).toBe('0.5');
    expect(esmVersion('^0.0.7')).toBe('0.0.7');
    expect(esmVersion('2')).toBe('2');
    expect(esmVersion('1.0.0-beta.2')).toBe('1.0.0-beta.2');
    for (const loose of ['*', 'latest', '>=1.0.0', 'workspace:*', 'file:../x', 'github:a/b', '', undefined]) expect(esmVersion(loose)).toBe('');
  });

  test('builds the address of a package, a sub-path and a scoped package', () => {
    const deps = { react: '^18.2.0', 'react-dom': '18.3.1', '@scope/pkg': '~2.1.0' };
    expect(esmUrl('react', deps)).toBe('https://esm.sh/react@18');
    expect(esmUrl('react/jsx-runtime', deps)).toBe('https://esm.sh/react@18/jsx-runtime');
    expect(esmUrl('react-dom/client', deps)).toBe('https://esm.sh/react-dom@18.3.1/client');
    expect(esmUrl('@scope/pkg/sub/path', deps)).toBe('https://esm.sh/@scope/pkg@2.1/sub/path');
    expect(esmUrl('lodash-es', deps)).toBe('https://esm.sh/lodash-es');
  });
});

describe('compile', () => {
  const options = { jsx: 'automatic', jsxSource: 'react' } as const;

  test('removes types and keeps the line numbers', () => {
    const ts = `interface User {\n  name: string;\n}\nexport function greet(user: User): string {\n  return 'Hi ' + user.name;\n}\nexport type { User };\n`;
    const js = compile('src/greet.ts', ts, options);
    expect(js).not.toContain('interface');
    expect(js).not.toContain(': string');
    expect(js.split('\n')[4]).toContain("return 'Hi ' + user.name;");
    expect(js.split('\n').length).toBe(ts.split('\n').length);
  });

  test('compiles JSX, in .jsx, .tsx and plain .js files', () => {
    expect(compile('App.jsx', 'export const App = () => <h1 className="t">Hi</h1>;', options)).toContain('react/jsx-runtime');
    expect(compile('App.tsx', 'export const App = (p: { n: number }) => <b>{p.n}</b>;', options)).toContain('_jsx');
    expect(compile('App.js', 'export function App() {\n  return <div>hello</div>;\n}', options)).toContain('_jsx');
    expect(compile('App.jsx', 'const a = <i/>;', { jsx: 'classic', jsxSource: 'react' })).toContain('React.createElement');
    expect(compile('App.jsx', 'const a = <i/>;', { jsx: 'automatic', jsxSource: 'preact' })).toContain('preact/jsx-runtime');
  });

  test('leaves plain JavaScript exactly as it is', () => {
    const js = 'const a = 1 < 2 && 3 > 2;\nconst html = "<div>not jsx</div>";\nexport const f = (x) => x?.y ?? 0;\n';
    expect(compile('plain.js', js, options)).toBe(js);
    expect(compile('styles.css', 'a > b {}', options)).toBe('a > b {}');
  });

  test('throws on code that cannot be read', () => {
    expect(() => compile('bad.ts', 'const = ;', options)).toThrow();
  });
});

describe('ModuleBundler', () => {
  function bundler(files: Record<string, string>, target: 'page' | 'worker' = 'page', deps: Record<string, string> = {}) {
    const warnings: string[] = [];
    const ws = new MemoryWorkspace(files);
    return { warnings, ws, b: new ModuleBundler(ws, target, deps, (w) => warnings.push(w)) };
  }

  test('puts each imported file inside its importer, bottom-up', async () => {
    const { b, warnings } = bundler({
      'src/main.js': `import { double } from './lib/math.js';\nimport { label } from "./label.js";\nconsole.log(label(double(2)));`,
      'src/lib/math.js': `import { TWO } from '../constants.js';\nexport const double = (n) => n * TWO;`,
      'src/constants.js': `export const TWO = 2;`,
      'src/label.js': `import { TWO } from './constants.js';\nexport const label = (n) => 'n=' + n + '/' + TWO;`,
    });
    const main = decodeModule((await b.load('src/main.js')) as string);
    expect(warnings).toEqual([]);
    expect(main).toContain('console.log(label(double(2)));');
    expect(main.endsWith('\n//# sourceURL=src/main.js')).toBe(true);
    expect(main).not.toContain('./lib/math.js');

    const urls = scanImports(main).map((r) => r.value);
    expect(urls.length).toBe(2);
    const math = decodeModule(urls[0] as string);
    const label = decodeModule(urls[1] as string);
    expect(math).toContain('export const double = (n) => n * TWO;');
    expect(math.endsWith('//# sourceURL=src/lib/math.js')).toBe(true);
    // both importers get the very same address for constants.js, so the browser loads it once
    const fromMath = scanImports(math)[0]?.value as string;
    const fromLabel = scanImports(label)[0]?.value as string;
    expect(fromMath).toBe(fromLabel);
    expect(decodeModule(fromMath)).toBe('export const TWO = 2;\n//# sourceURL=src/constants.js');
  });

  test('finds files the way bundlers do: without the ending, as index files, and .ts behind .js', async () => {
    const { b, warnings } = bundler({
      'main.ts': `import a from './a';\nimport b from './dir';\nimport c from './c.js';\nimport d from '/root/d';\nimport data from './data.json' with { type: 'json' };\nexport default [a, b, c, d, data];`,
      'a.tsx': `export default 'a';`,
      'dir/index.js': `export default 'b';`,
      'c.ts': `const c: string = 'c';\nexport default c;`,
      'root/d.mjs': `export default 'd';`,
      'data.json': `{ "n": 1 }`,
    });
    const main = decodeModule((await b.load('main.ts')) as string);
    expect(warnings).toEqual([]);
    const parts = scanImports(main).map((r) => decodeModule(r.value));
    expect(parts.map((p) => p.split('\n//# sourceURL=')[1])).toEqual(['a.tsx', 'dir/index.js', 'c.ts', 'root/d.mjs', 'data.json']);
    expect(parts[2]).toContain("const c = 'c';");
    expect(parts[4]).toContain('export default {"n":1};');
    expect(main).not.toContain('with {');
  });

  test('compiles TypeScript and JSX before bundling', async () => {
    const { b } = bundler({
      'app.tsx': `import { title } from './title';\ntype Props = { n: number };\nexport const App = (p: Props) => <h1>{title}{p.n}</h1>;`,
      'title.ts': `export const title: string = 'Count ';`,
    });
    const app = decodeModule((await b.load('app.tsx')) as string);
    expect(app).not.toContain('type Props');
    expect(app).toContain('_jsx');
    expect(app).toContain('"react/jsx-runtime"');
    expect([...b.packages]).toEqual(['react/jsx-runtime']);
  });

  test('leaves packages to the import map in a page and names them in the warnings', async () => {
    const { b, warnings } = bundler({ 'main.js': `import React from 'react';\nimport { createRoot } from "react-dom/client";\nimport confetti from 'https://cdn.example.com/confetti.js';\nexport default React;` }, 'page', { react: '^18.2.0' });
    const main = decodeModule((await b.load('main.js')) as string);
    expect(main).toContain(`from 'react'`);
    expect(main).toContain(`from "react-dom/client"`);
    expect(main).toContain(`'https://cdn.example.com/confetti.js'`);
    expect([...b.packages].sort()).toEqual(['react', 'react-dom/client']);
    expect(warnings).toEqual(['loads react from esm.sh', 'loads react-dom from esm.sh']);
  });

  test('writes the esm.sh address in place for a script run, which has no import map', async () => {
    const { b } = bundler({ 'run.js': `import { z } from 'zod';\nimport pick from "lodash-es/pick";\nconsole.log(z, pick);` }, 'worker', { zod: '^3.22.0' });
    const run = decodeModule((await b.load('run.js')) as string);
    expect(run).toContain(`from "https://esm.sh/zod@3"`);
    expect(run).toContain(`from "https://esm.sh/lodash-es/pick"`);
  });

  test('reports an import cycle and leaves that import unresolved', async () => {
    const { b, warnings } = bundler({
      'a.js': `import { b } from './b.js';\nexport const a = 'a' + b;`,
      'b.js': `import { c } from './c.js';\nexport const b = 'b' + c;`,
      'c.js': `import { a } from './a.js';\nexport const c = 'c';`,
    });
    const a = decodeModule((await b.load('a.js')) as string);
    expect(warnings).toEqual(['Import cycle: a.js -> b.js -> c.js -> a.js. The last of these imports is left as it is and will not load.']);
    const bCode = decodeModule(scanImports(a)[0]?.value as string);
    const cCode = decodeModule(scanImports(bCode)[0]?.value as string);
    expect(cCode).toContain(`from './a.js'`);
  });

  test('warns about files that are missing, outside the project, or only exist in Node.js', async () => {
    const { b, warnings } = bundler({
      'main.js': `import x from './missing.js';\nimport y from '../../outside.js';\nimport fs from 'fs';\nimport path from 'node:path';\nimport ok from './ok.js';`,
      'ok.js': 'export default 1;',
    });
    const main = decodeModule((await b.load('main.js')) as string);
    expect(warnings).toEqual([
      'main.js imports "./missing.js", which was not found in the project.',
      'main.js imports "../../outside.js", which was not found in the project.',
      'main.js imports "fs", a Node.js module that does not exist in a browser.',
      'main.js imports "node:path", a Node.js module that does not exist in a browser.',
    ]);
    expect(main).toContain(`'./missing.js'`);
    expect(scanImports(main).filter((r) => r.value.startsWith('data:')).length).toBe(1);
    expect(await b.load('nope.js')).toBeNull();
  });

  test('keeps going when a file cannot be compiled, and says which', async () => {
    const { b, warnings } = bundler({ 'bad.ts': 'const = ;' });
    expect(decodeModule((await b.load('bad.ts')) as string)).toContain('const = ;');
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/^bad\.ts could not be compiled: /);
  });

  test('notices when the code fetches something', async () => {
    const { b } = bundler({ 'a.js': `import './b.js';`, 'b.js': `const r = await fetch('data.json');` });
    expect(b.usesFetch).toBe(false);
    await b.load('a.js');
    expect(b.usesFetch).toBe(true);
  });

  test('names a file with unusual characters safely', () => {
    const url = scriptUrl('export default 1;', 'src/my file é.js');
    expect(decodeModule(url)).toBe('export default 1;\n//# sourceURL=src/my%20file%20%C3%A9.js');
  });
});
