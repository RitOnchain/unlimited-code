/**
 * Copies a GitHub repository into a project kept in the browser.
 *
 * Two hosts are called and no others: api.github.com (the file list) and raw.githubusercontent.com (file bodies of
 * public repositories). A token, when given, is sent only to api.github.com, in the Authorization header. It is
 * never stored and never put in a URL. raw.githubusercontent.com refuses the preflight a browser must send before
 * a request with that header, so the bodies of a private repository are read through the API instead.
 */
import { isBinaryPath, normalizePath } from '../engine';
import { BrowserWorkspace, createBrowserWorkspace, deleteBrowserWorkspace } from './browser';
import { abortError, buildIgnore, compareText, emptyReport, ImportError, isAbort, mapLimit, noteSkipped, throwIfAborted } from './common';

export const GITHUB_MAX_FILES = 3000;
export const GITHUB_MAX_FILE_BYTES = 1024 * 1024;
const DOWNLOADS_AT_ONCE = 6;
const WRITE_BATCH_FILES = 200;
const WRITE_BATCH_BYTES = 8 * 1024 * 1024;
/** After this many files that will not download, the import gives up: the connection is gone. */
const MAX_FAILED = 20;

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';

export interface GitHubProgress {
  phase: 'listing' | 'downloading' | 'done';
  /** files downloaded so far */
  done: number;
  /** files that will be downloaded (0 while listing) */
  total: number;
}

export interface GitHubImportOptions {
  /** a personal access token, for private repositories and a higher hourly limit */
  token?: string;
  signal?: AbortSignal;
  /** for tests */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  onProgress?: (progress: GitHubProgress) => void;
}

export interface GitHubTarget {
  owner: string;
  repo: string;
  /** the path segments after /tree/: a branch, perhaps followed by a folder */
  rest: string[];
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

function target(owner: string, repo: string, rest: string[]): GitHubTarget | null {
  const name = repo.replace(/\.git$/i, '');
  if (!OWNER.test(owner) || !REPO.test(name) || name === '.' || name === '..') return null;
  return { owner, repo: name, rest };
}

/** Reads "owner/repo", a github.com link (also with /tree/branch/folder), or a clone address. Null when it is none of those. */
export function parseGitHubInput(input: string): GitHubTarget | null {
  const text = input.trim();
  const ssh = /^git@github\.com:([^/\s]+)\/([^/\s]+)$/i.exec(text);
  if (ssh) return target(ssh[1] as string, ssh[2] as string, []);
  const short = /^([^/\s:]+)\/([^/\s]+)$/.exec(text);
  if (short) return target(short[1] as string, short[2] as string, []);
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !/^(www\.)?github\.com$/i.test(url.hostname)) return null;
  let segments: string[];
  try {
    segments = url.pathname.split('/').filter((s) => s !== '').map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
  const [owner, repo, marker, ...rest] = segments;
  if (owner === undefined || repo === undefined) return null;
  return target(owner, repo, marker === 'tree' ? rest : []);
}

const encodeSegments = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

function clock(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Turns a failed API reply into a sentence a person can act on. */
function apiError(res: Response, hasToken: boolean, bodyText: string): ImportError {
  const limited = res.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(bodyText);
  if ((res.status === 403 || res.status === 429) && limited) {
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    const when = Number.isFinite(reset) && reset > 0 ? `after ${clock(reset)}` : 'later';
    return new ImportError(
      'rate_limit',
      hasToken
        ? `GitHub's hourly limit for this token is used up. Try again ${when}.`
        : `GitHub allows 60 requests an hour without a token. Try again ${when}, or add a token.`,
    );
  }
  if (res.status === 401) return new ImportError('auth', 'GitHub did not accept that token. Check it, or leave it out for a public repository.');
  if (res.status === 404) return new ImportError('not_found', 'That repository was not found, or it is private.');
  if (res.status === 409) return new ImportError('empty', 'That repository is empty.');
  if (res.status === 403 || res.status === 429) return new ImportError('rate_limit', 'GitHub asked to slow down. Try again in a few minutes.');
  if (res.status === 451) return new ImportError('not_found', 'GitHub does not serve that repository.');
  return new ImportError('server', 'GitHub is having trouble right now. Try again in a few minutes.');
}

interface TreeFile {
  /** path inside the repository */
  repoPath: string;
  /** path inside the new project */
  path: string;
  size: number;
  sha: string;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function importGitHub(input: string, opts: GitHubImportOptions = {}): Promise<BrowserWorkspace> {
  const parsed = parseGitHubInput(input);
  if (!parsed) throw new ImportError('bad_input', 'That does not look like a GitHub repository. Use owner/repo or a github.com link.');
  const { owner, repo, rest } = parsed;
  const token = opts.token?.trim() === '' ? undefined : opts.token?.trim();
  const signal = opts.signal;
  const send = opts.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const repoUrl = `${API}/repos/${owner}/${repo}`;

  /** A call to api.github.com: the only place the token ever goes. */
  const api = async (url: string, accept = 'application/vnd.github+json'): Promise<Response> => {
    const headers: Record<string, string> = { accept };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    try {
      return await send(url, { headers, ...(signal ? { signal } : {}) });
    } catch (e) {
      if (isAbort(e) || signal?.aborted === true) throw abortError();
      // An invalid header value is refused before anything is sent.
      if (token !== undefined && e instanceof TypeError && /header|invalid/i.test(e.message)) {
        throw new ImportError('auth', 'That token has characters a GitHub token never has. Paste it again.');
      }
      throw new ImportError('network', 'GitHub could not be reached. Check your connection and try again.');
    }
  };
  const apiJson = async (url: string): Promise<unknown> => {
    const res = await api(url);
    if (!res.ok) throw apiError(res, token !== undefined, await res.text().catch(() => ''));
    return (await res.json().catch(() => null)) as unknown;
  };

  throwIfAborted(signal);
  opts.onProgress?.({ phase: 'listing', done: 0, total: 0 });

  // The repository itself is asked only when needed: for its default branch, or (with a token) whether it is private.
  let isPrivate = false;
  let branch = '';
  if (rest.length === 0 || token !== undefined) {
    const info = await apiJson(repoUrl);
    if (!isRecord(info) || typeof info.default_branch !== 'string') throw new ImportError('server', 'GitHub sent an answer that could not be read. Try again.');
    isPrivate = info.private === true;
    if (rest.length === 0) branch = info.default_branch;
  }

  // "/tree/a/b/c" can mean branch "a" and folder "b/c", or branch "a/b" and folder "c". Try the shortest branch first.
  let tree: unknown = null;
  let folder = '';
  if (branch !== '') {
    tree = await apiJson(`${repoUrl}/git/trees/${encodeSegments(branch)}?recursive=1`);
  } else {
    for (let n = 1; n <= Math.min(rest.length, 4) && tree === null; n++) {
      const candidate = rest.slice(0, n).join('/');
      const res = await api(`${repoUrl}/git/trees/${encodeSegments(candidate)}?recursive=1`);
      if (res.status === 404) continue;
      if (!res.ok) throw apiError(res, token !== undefined, await res.text().catch(() => ''));
      tree = (await res.json().catch(() => null)) as unknown;
      branch = candidate;
      folder = rest.slice(n).join('/');
    }
    if (tree === null) throw new ImportError('not_found', 'That repository or branch was not found, or the repository is private.');
  }
  if (!isRecord(tree) || !Array.isArray(tree.tree)) throw new ImportError('server', 'GitHub sent a file list that could not be read. Try again.');

  const report = emptyReport();
  if (tree.truncated === true) report.notes.push('GitHub listed only part of this repository because it is very large.');
  const ignore = buildIgnore(null);
  const picked: TreeFile[] = [];
  let inFolder = 0;
  for (const raw of tree.tree) {
    if (!isRecord(raw) || raw.type !== 'blob' || typeof raw.path !== 'string' || typeof raw.sha !== 'string') continue;
    let path = raw.path;
    if (folder !== '') {
      if (!path.startsWith(`${folder}/`)) continue;
      path = path.slice(folder.length + 1);
    }
    inFolder++;
    const clean = normalizePath(path);
    // Mode 120000 is a link: its "content" is a path that points somewhere else.
    if (!clean.ok || clean.path !== path || raw.mode === '120000') noteSkipped(report, 'unsafe', path.slice(0, 200));
    else if (ignore.ignores(path, false)) noteSkipped(report, 'ignored', path);
    else if (isBinaryPath(path)) noteSkipped(report, 'binary', path);
    else if (typeof raw.size === 'number' && raw.size > GITHUB_MAX_FILE_BYTES) noteSkipped(report, 'tooLarge', path);
    else picked.push({ repoPath: raw.path, path, size: typeof raw.size === 'number' ? raw.size : 0, sha: raw.sha });
  }
  if (folder !== '' && inFolder === 0) throw new ImportError('not_found', `The folder ${folder} was not found on the branch ${branch}.`);
  picked.sort((a, b) => compareText(a.path, b.path));
  for (const extra of picked.splice(GITHUB_MAX_FILES)) noteSkipped(report, 'overLimit', extra.path);
  if (report.skipped.overLimit > 0) report.notes.push(`Only the first ${GITHUB_MAX_FILES.toLocaleString('en-US')} files were imported.`);
  if (picked.length === 0) throw new ImportError('empty', 'Nothing in that repository can be imported: it has no text files.');

  /** One file body, or null when it will not come. Short network trouble is retried twice. */
  const body = async (file: TreeFile): Promise<Uint8Array | null> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      throwIfAborted(signal);
      if (attempt > 0) await sleep(300 * 3 ** (attempt - 1));
      let res: Response;
      try {
        res = isPrivate
          ? await api(`${repoUrl}/git/blobs/${file.sha}`, 'application/vnd.github.raw+json')
          : await send(`${RAW}/${owner}/${repo}/${encodeSegments(branch)}/${encodeSegments(file.repoPath)}`, signal ? { signal } : {});
      } catch (e) {
        if (isAbort(e) || signal?.aborted === true) throw abortError();
        continue;
      }
      if (res.ok) {
        try {
          return new Uint8Array(await res.arrayBuffer());
        } catch {
          if (signal?.aborted === true) throw abortError();
          continue;
        }
      }
      // The hourly limit will not lift by trying again; stop the whole import with the real reason.
      if (isPrivate && (res.status === 403 || res.status === 429)) throw apiError(res, true, await res.text().catch(() => ''));
      if (res.status !== 429 && res.status < 500) return null;
    }
    return null;
  };

  const detail = `${owner}/${repo}, branch ${branch}${folder === '' ? '' : `, folder ${folder}`}`;
  const ws = await createBrowserWorkspace(`${owner}/${repo}`, undefined, { kind: 'github', detail });
  try {
    let batch: [string, Uint8Array][] = [];
    let batchBytes = 0;
    let done = 0;
    // One writer at a time: downloads finish in any order, the database gets tidy batches.
    let writing: Promise<void> = Promise.resolve();
    const flush = (): Promise<void> => {
      const files = batch;
      batch = [];
      batchBytes = 0;
      writing = writing.then(() => (files.length === 0 ? undefined : ws.writeMany(files)));
      return writing;
    };
    opts.onProgress?.({ phase: 'downloading', done: 0, total: picked.length });
    await mapLimit(picked, DOWNLOADS_AT_ONCE, async (file) => {
      const bytes = await body(file);
      done++;
      if (bytes === null) {
        noteSkipped(report, 'failed', file.path);
        if (report.skipped.failed >= MAX_FAILED) throw new ImportError('network', 'GitHub stopped answering part of the way through. Check your connection and try again.');
      } else if (bytes.byteLength > GITHUB_MAX_FILE_BYTES) {
        noteSkipped(report, 'tooLarge', file.path);
      } else {
        report.imported++;
        report.bytes += bytes.byteLength;
        batch.push([file.path, bytes]);
        batchBytes += bytes.byteLength;
        if (batch.length >= WRITE_BATCH_FILES || batchBytes >= WRITE_BATCH_BYTES) await flush();
      }
      opts.onProgress?.({ phase: 'downloading', done, total: picked.length });
    });
    await flush();
    if (report.imported === 0) throw new ImportError('network', 'None of the files could be downloaded. Check your connection and try again.');
  } catch (e) {
    await ws.close();
    await deleteBrowserWorkspace(ws.id).catch(() => undefined);
    throw e;
  }
  ws.importReport = report;
  opts.onProgress?.({ phase: 'done', done: report.imported, total: picked.length });
  return ws;
}
