/**
 * Glyphs the shell needs that the shared icon set does not have: a few toolbar marks and the file-type glyphs
 * of the file tree. Drawn the same way as ui/icons.tsx (24 px grid, 1.8 px round strokes), so they sit beside it.
 */
import type { JSX } from 'preact';
import type { WsPath } from '../../contracts';
import { languageOf } from '../editor/languages';
import type { LanguageId } from '../editor/languages';
import { extname } from './paths';

type Shape = JSX.Element;
const P = (d: string): Shape => <path d={d} />;

const GLYPHS = {
  'file-plus': [P('M6 3h8l4 4v14H6z'), P('M14 3v4h4'), P('M12 11v6M9 14h6')],
  'folder-plus': [P('M3 6h6l2 3h10v10H3z'), P('M12 12v4M10 14h4')],
  collapse: [P('M7 4l5 5 5-5'), P('M7 20l5-5 5 5')],
  redo: [P('M16 5l5 5-5 5'), P('M21 10H10a6 6 0 0 0 0 12h3')],
  braces: [P('M9 4C7 4 6 5 6 7v2c0 1.5-1 2.5-2.5 3C5 12.5 6 13.5 6 15v2c0 2 1 3 3 3'), P('M15 4c2 0 3 1 3 3v2c0 1.5 1 2.5 2.5 3-1.5.5-2.5 1.5-2.5 3v2c0 2-1 3-3 3')],
  hash: [P('M9.5 4L7.5 20M16.5 4l-2 16'), P('M4.5 9h16M3.5 15h16')],
  image: [<rect x="3" y="5" width="18" height="14" rx="2" />, P('M3.5 17l5-5 4 4 2.5-2.5L20.5 19'), <circle cx="15.5" cy="9.5" r="1.3" />],
  lines: [P('M5 6h14M5 10.5h14M5 15h9M5 19.5h11')],
  angle: [P('M8 7l-5 5 5 5'), P('M16 7l5 5-5 5')],
  prompt: [P('M5 7l5 5-5 5'), P('M12 18h7')],
  sliders: [P('M4 7h10M18 7h2'), <circle cx="16" cy="7" r="2" />, P('M4 17h2M10 17h10'), <circle cx="8" cy="17" r="2" />],
  page: [P('M6 3h8l4 4v14H6z'), P('M14 3v4h4')],
  drop: [P('M12 15V4'), P('M7.5 8.5L12 4l4.5 4.5'), P('M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4')],
} satisfies Record<string, Shape[]>;

export type GlyphName = keyof typeof GLYPHS;

export function Glyph({ name, size = 18, class: cls }: { name: GlyphName; size?: number; class?: string }) {
  return (
    <svg class={cls} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      {GLYPHS[name]}
    </svg>
  );
}

/** the colour family of a file glyph; each maps to a design token in tree.css */
export type FileTint = 'plain' | 'script' | 'typed' | 'web' | 'style' | 'data' | 'doc' | 'image' | 'shell' | 'config';

export interface FileLook {
  glyph: GlyphName;
  tint: FileTint;
}

const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp', '.tiff']);
const CONFIG_NAMES = new Set(['.gitignore', '.gitattributes', '.editorconfig', '.npmrc', '.nvmrc', '.prettierrc', '.eslintrc', '.dockerignore', '.env', 'license', 'licence']);

const BY_LANGUAGE: Partial<Record<LanguageId, FileLook>> = {
  javascript: { glyph: 'angle', tint: 'script' },
  jsx: { glyph: 'angle', tint: 'script' },
  typescript: { glyph: 'angle', tint: 'typed' },
  tsx: { glyph: 'angle', tint: 'typed' },
  html: { glyph: 'angle', tint: 'web' },
  xml: { glyph: 'angle', tint: 'web' },
  css: { glyph: 'hash', tint: 'style' },
  scss: { glyph: 'hash', tint: 'style' },
  less: { glyph: 'hash', tint: 'style' },
  sass: { glyph: 'hash', tint: 'style' },
  json: { glyph: 'braces', tint: 'data' },
  yaml: { glyph: 'braces', tint: 'data' },
  toml: { glyph: 'braces', tint: 'data' },
  markdown: { glyph: 'lines', tint: 'doc' },
  shell: { glyph: 'prompt', tint: 'shell' },
  powershell: { glyph: 'prompt', tint: 'shell' },
  dockerfile: { glyph: 'prompt', tint: 'shell' },
  properties: { glyph: 'sliders', tint: 'config' },
  diff: { glyph: 'lines', tint: 'doc' },
};

/** Which glyph and colour family a file gets, from its name. */
export function fileLook(path: WsPath): FileLook {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const ext = extname(path);
  if (IMAGES.has(ext)) return { glyph: 'image', tint: 'image' };
  if (ext === '.svg') return { glyph: 'image', tint: 'image' };
  if (CONFIG_NAMES.has(name) || name.startsWith('.env.')) return { glyph: 'sliders', tint: 'config' };
  if (ext === '.lock') return { glyph: 'braces', tint: 'config' };
  if (ext === '.txt' || ext === '.rst' || ext === '.log') return { glyph: 'lines', tint: 'doc' };
  const language = languageOf(path);
  if (!language) return { glyph: 'page', tint: 'plain' };
  return BY_LANGUAGE[language] ?? { glyph: 'angle', tint: 'typed' };
}

export function FileGlyph({ path, size = 16 }: { path: WsPath; size?: number }) {
  const look = fileLook(path);
  return <Glyph name={look.glyph} size={size} class={`tree-glyph tint-${look.tint}`} />;
}
