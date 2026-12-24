import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Two builds from the same sources:
//   npm run build         -> dist/         the hosted site (GitHub Pages), split into cached chunks
//   npm run build:single  -> dist-single/  one self-contained index.html (embedded in the Rattle server)
/**
 * The single-file build keeps its code inline, which the page's content security policy (script-src 'self') forbids,
 * and it has no sandbox.html beside it. So that build drops the policy tag. It is for opening from disk and for
 * testing; the hosted site and the self-host server use the normal build, with the policy.
 */
const dropPolicy = (): Plugin => ({
  name: 'uc-single-file-policy',
  transformIndexHtml: (html) => html.replace(/\s*<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/, ''),
});

export default defineConfig(({ mode }) => ({
  base: './',
  // JSX is compiled for Preact by the settings in tsconfig.json (jsx: react-jsx, jsxImportSource: preact).
  // No Preact build plugin is used: it brought in an HTML-parsing tool chain this project has no use for.
  plugins: mode === 'single' ? [dropPolicy(), viteSingleFile()] : [],
  build: {
    outDir: mode === 'single' ? 'dist-single' : 'dist',
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  preview: { host: '127.0.0.1', port: 4173, strictPort: true },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'tests/unit/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15000,
  },
}));
