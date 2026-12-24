/**
 * Path helpers for the shell and the editor. Paths are workspace paths: POSIX, relative, "" is the root.
 * They follow docs/ENGINE.md section 10, so they can be swapped for the engine's own once that folder is in.
 */
import type { WsPath } from '../../contracts';

export function basename(path: WsPath): string {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? path : path.slice(cut + 1);
}

export function dirname(path: WsPath): WsPath {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? '' : path.slice(0, cut);
}

/** Lower-cased, with the dot. "" when there is none; a dotfile such as ".gitignore" has none. */
export function extname(path: WsPath): string {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

export function joinPath(dir: WsPath, name: string): WsPath {
  return dir ? `${dir}/${name}` : name;
}

/** Every folder above a path, outermost first: "a/b/c.ts" gives ["a", "a/b"]. */
export function ancestors(path: WsPath): WsPath[] {
  const out: WsPath[] = [];
  let from = path.indexOf('/');
  while (from >= 0) {
    out.push(path.slice(0, from));
    from = path.indexOf('/', from + 1);
  }
  return out;
}

export type NameCheck = { ok: true; path: WsPath } | { ok: false; error: string };

/**
 * Checks a name the user typed for a new or renamed file or folder, and joins it to `dir`.
 * The name may hold folders ("lib/util.ts"). The store normalizes the path again before it reaches a workspace;
 * this check exists so the dialog can say what is wrong in plain words.
 */
export function checkName(dir: WsPath, typed: string): NameCheck {
  const raw = typed.trim().replace(/\\/g, '/');
  if (!raw) return { ok: false, error: 'Type a name.' };
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, error: 'The name has a character that cannot be used.' };
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith('~')) return { ok: false, error: 'Use a name inside this project.' };
  const parts = raw.split('/').filter((part) => part !== '' && part !== '.');
  if (!parts.length) return { ok: false, error: 'Type a name.' };
  if (parts.includes('..')) return { ok: false, error: 'Use a name inside this project, without "..".' };
  if (parts.some((part) => part.length > 255)) return { ok: false, error: 'That name is too long.' };
  return { ok: true, path: joinPath(dir, parts.join('/')) };
}
