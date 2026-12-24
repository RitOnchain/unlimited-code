import { detectEol, extname, isBinaryPath, toLf, withEol } from '../../engine';
import type { WsPath } from '../../contracts';
import { clip, str } from '../args';
import { defineTool } from './define';
import type { Args, ToolContext, ToolOutcome } from './types';
import { WEB_PAGE, diffDisplay, fail, fsProblem, linesOf, plural } from './util';

const PROSE = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst', '.adoc']);
const DOTS = /\.\.\.|…/;
const KEPT = /\b(?:rest of|remaining|remainder|existing|previous|unchanged|as before|same as|omitted|truncated|(?:stays?|remains?) (?:the same|unchanged))\b/i;
const COMMENT = /^(?:\/\/|#|\/\*|\*|<!--|\{\/\*|--|;|%)/;
/** dots, a space, then words: prose such as "... rest unchanged ...", but not a spread like `...existing` */
const BARE = /^[[(]?\s*(?:\.\.\.|…)\s+\S+\s+\S/;
const KEPT_CODE = /\b(?:rest of (?:the |your )?(?:code|file|content|contents|implementation|class|component|functions?|methods?|styles?)|existing code|code (?:stays|remains) (?:the same|unchanged))\b/i;

/**
 * Finds a line that stands in for code the model did not write out, such as "// ... rest of the code ...".
 * write_file replaces the whole file, so a rewrite with one of these deletes what it claims to keep.
 */
export function findPlaceholder(content: string, path: string): string | null {
  // In prose a leading "#" is a heading, not a comment.
  const prose = PROSE.has(extname(path));
  for (const line of content.split('\n')) {
    const t = line.trim();
    if (t.length === 0 || t.length > 120) continue;
    if (!prose && COMMENT.test(t)) {
      if ((DOTS.test(t) && KEPT.test(t)) || KEPT_CODE.test(t)) return t;
    } else if (BARE.test(t) && KEPT.test(t)) {
      return t;
    }
  }
  return null;
}

type Plan = { error: ToolOutcome } | { path: WsPath; before: string | null; after: string };

async function plan(args: Args, ctx: ToolContext): Promise<Plan> {
  const path = str(args, 'path');
  if (path === '') return { error: fail('write_file needs the path of a file, like src/app.js.') };
  if (typeof args.content !== 'string') return { error: fail('write_file needs "content": the full text of the file.') };
  if (!ctx.ws.caps.write) return { error: fail(fsProblem({ code: 'read_only' }, path)) };
  if (isBinaryPath(path)) return { error: fail(`${path} is a binary file type. write_file only writes text files.`) };

  let content = args.content;
  let before: string | null = null;
  try {
    const entry = await ctx.ws.stat(path);
    if (entry?.kind === 'dir') return { error: fail(`${path} is a folder. Give the path of a file inside it, like ${path}/index.js.`) };
    if (entry) before = await ctx.ws.readText(path);
  } catch (err) {
    return { error: fail(fsProblem(err, path)) };
  }

  if (before !== null) {
    if (!ctx.files.seen(path)) {
      return {
        error: fail(
          `${path} already exists and you have not read it in this conversation. Call read_file on it first. Then use edit_file to change part of it, or write_file to replace all of it.`,
        ),
      };
    }
    if (ctx.files.changedSince(path, before)) {
      return { error: fail(`${path} changed since you last read it. Call read_file on it again, then make your change.`) };
    }
    const was = linesOf(before).length;
    const now = linesOf(content).length;
    // Only when the file would also shrink a lot: a comment that merely reads like a placeholder is then left alone.
    const placeholder = now < was * 0.6 ? findPlaceholder(content, path) : null;
    if (placeholder) {
      return {
        error: fail(
          `The content has a placeholder ("${clip(placeholder, 80)}") where the real text should be. write_file replaces the whole file, so this would delete ${plural(was - now, 'line')}. Send the complete file, or use edit_file to change only the part you need.`,
        ),
      };
    }
    // Keep the file's line endings: a rewrite should not turn every line into a change.
    if (detectEol(before) === '\r\n') content = withEol(toLf(content), '\r\n');
    if (content === before) return { error: fail(`${path} already has exactly this content. Nothing was changed.`) };
  }
  return { path, before, after: content };
}

export const writeFile = defineTool({
  name: 'write_file',
  description:
    'Create a new file, or replace everything in an existing file. content must be the complete file. To change part of an existing file, use edit_file instead.',
  kind: 'write',
  params: [
    { name: 'path', type: 'string', role: 'path', required: true, description: 'File path relative to the project folder, like src/app.js', aliases: ['file_path', 'filepath', 'filename', 'file', 'target_file'] },
    { name: 'content', type: 'string', role: 'body', required: true, description: 'The complete text of the file', aliases: ['contents', 'text', 'file_text', 'code', 'data'] },
  ],
  example: '{"path": "src/hello.js", "content": "console.log(\'hello\');\\n"}',
  title: (args) => `Write ${str(args, 'path') || 'a file'}`,
  available: (ws) => ws.caps.write,

  async preview(args, ctx) {
    const p = await plan(args, ctx);
    return 'error' in p ? undefined : diffDisplay(p.path, p.before ?? '', p.after, p.before === null);
  },

  async run(args, ctx) {
    const p = await plan(args, ctx);
    if ('error' in p) return p.error;
    try {
      await ctx.files.write(p.path, p.after);
    } catch (err) {
      return fail(fsProblem(err, p.path));
    }
    const lines = plural(linesOf(p.after).length, 'line');
    const did = p.before === null ? `Created ${p.path} (${lines}).` : `Replaced ${p.path} (${lines}; it had ${linesOf(p.before).length}).`;
    const next = WEB_PAGE.has(extname(p.path)) ? ' Call check_page to make sure the page loads without errors.' : '';
    return {
      content: did + next,
      display: diffDisplay(p.path, p.before ?? '', p.after, p.before === null),
      effect: { changed: [p.path] },
    };
  },
});
