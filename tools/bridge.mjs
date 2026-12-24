#!/usr/bin/env node
/**
 * Unlimited Code: the Node self-host bridge. One file, no dependencies, no build step.
 *
 * It serves the built page and gives it three things a browser tab cannot have: a project folder on disk, a shell
 * (only when you turn it on), and a way to reach AI providers that refuse browsers. The contract is docs/BRIDGE_API.md.
 *
 * What keeps it safe, in the order a request meets it (section 9):
 *   - it listens on 127.0.0.1 unless told otherwise
 *   - OPTIONS is refused and no Access-Control-Allow-* header is ever sent, so other sites cannot call it
 *   - the Host header must name this server (this stops DNS rebinding) and an Origin header must be its own
 *   - every /api call must carry the token
 *   - every path is normalized, followed through symbolic links, and refused if it ends outside the root (section 3)
 *   - the file calls cannot change the folder of the page itself, which is the page that holds the token (section 3)
 *   - the shell is off unless the bridge is started with --shell or UC_SHELL=1 (section 6)
 *   - the proxy only calls https hosts on its allow list: the provider catalog plus UC_PROXY_HOSTS (section 7)
 *
 * Sections: 1 settings · 2 replies and errors · 3 paths · 4 ignore rules · 5 files · 6 shell · 7 provider proxy ·
 *           8 the page · 9 the gate · 10 start and stop
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/* ────────────────────────────── 1. settings ────────────────────────────── */

const MB = 1024 * 1024;
const MAX_BODY = 20 * MB; // a larger request body gets 413
const MAX_HEADERS = 16 * 1024; // a longer request line plus headers gets 431 (Node answers that itself)
const MAX_READ = 5 * MB; // largest file /api/fs/read sends
const MAX_TREE = 20000; // most files /api/fs/tree lists
const MAX_OUTPUT = 2 * MB; // most output one command may send back
const EXEC_TIMEOUT = 120_000; // a command is stopped after two minutes, or after the time the caller asks for,
const EXEC_TIMEOUT_MAX = 30 * 60_000; // which is half an hour at most
const KILL_GRACE = 2000; // time between SIGTERM and SIGKILL
const PROXY_IDLE = 5 * 60_000; // give up on a provider that sends nothing for this long
const WINDOWS = process.platform === 'win32';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The page comes from the copy of the app this file belongs to, never from the project folder:
// a project must not be able to supply the page that is handed the token.
const DEFAULT_UI = path.join(REPO, 'web', 'dist');
const CATALOG = path.join(REPO, 'web', 'src', 'data', 'catalog.json');

const USAGE = `Usage: node tools/bridge.mjs [options]

  --root <folder>      the project folder the agent works in    UC_ROOT   default: the current folder
  --ui <folder>        the folder with the built page           UC_UI     default: this app's web/dist
  --host <address>     address to listen on                     UC_HOST   default: 127.0.0.1
  --port <number>      port                                     UC_PORT   default: 8787
  --token <secret>     the secret every API call must carry     UC_TOKEN  default: random
  --shell              let the page run commands (/api/exec)    UC_SHELL=1  default: off
  --proxy-hosts <a,b>  more hosts the provider proxy may call   UC_PROXY_HOSTS
  --verbose            log the method and path of each request
  --help               show this text

Prefer UC_TOKEN to --token: other users of this computer can see command-line flags.
The bridge speaks plain HTTP. To use it from another device, an SSH tunnel is safer than --host.`;

const FLAGS = {
  root: { type: 'string' }, ui: { type: 'string' }, host: { type: 'string' }, port: { type: 'string' }, token: { type: 'string' },
  'proxy-hosts': { type: 'string' }, shell: { type: 'boolean' }, verbose: { type: 'boolean' }, help: { type: 'boolean' },
};

/** Flags win over the environment. An empty variable counts as not set. An unknown flag is an error. */
export function readSettings(argv, env) {
  const flags = parseArgs({ args: argv, options: FLAGS }).values;
  const pick = (flag, variable) => flags[flag] ?? (env[variable] || undefined);
  const port = Number(pick('port', 'UC_PORT') ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('The port must be a whole number from 0 to 65535.');
  return {
    help: flags.help === true,
    verbose: flags.verbose === true,
    shell: flags.shell === true || ['1', 'on', 'true'].includes(String(env.UC_SHELL ?? '').toLowerCase()), // anything else is off
    root: path.resolve(pick('root', 'UC_ROOT') ?? '.'),
    ui: path.resolve(pick('ui', 'UC_UI') ?? DEFAULT_UI),
    host: (pick('host', 'UC_HOST') ?? '127.0.0.1').replace(/^\[(.*)\]$/, '$1'),
    port,
    token: pick('token', 'UC_TOKEN'),
    proxyHosts: (pick('proxy-hosts', 'UC_PROXY_HOSTS') ?? '').split(','),
  };
}

const isLoopback = (host) => host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readJsonFile = (file) => fsp.readFile(file, 'utf8').then(JSON.parse).catch(() => null);

/* ───────────────────────── 2. replies and errors ───────────────────────── */

// Sent with every reply. Note what is missing: no Access-Control-Allow-* header exists anywhere in this file,
// so a browser never lets another site read an answer from this server.
const BASE_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-opener-policy': 'same-origin' };
const MISSING = 'There is no such file or folder.';

/** An error that carries the HTTP status and the short code the caller gets. */
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

function send(res, status, type, body, more = {}) {
  if (res.headersSent) return res.destroy(); // too late for another answer: break the connection instead
  const bytes = Buffer.from(body);
  res.writeHead(status, { ...BASE_HEADERS, 'cache-control': 'no-store', 'content-type': type, 'content-length': bytes.length, ...more });
  res.end(res.req.method === 'HEAD' ? undefined : bytes);
}
const sendJson = (res, status, value, more) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(value), more);

// What a failed file operation means to the caller. The text never contains a path on this machine.
const FILE_ERRORS = new Map([
  ['ENOENT', [404, 'not_found', MISSING]],
  ['EEXIST', [409, 'exists', 'Something with that name already exists.']],
  ['EISDIR', [400, 'is_dir', 'That is a folder, not a file.']],
  ['ENOTDIR', [400, 'not_dir', 'That is not a folder.']],
  ['EINVAL', [400, 'bad_path', 'That cannot be done with this path.']],
  ['ENAMETOOLONG', [400, 'bad_path', 'That name is too long.']],
  ['EACCES', [403, 'denied', 'The system refused. Check the permissions of the folder.']],
  ['EPERM', [403, 'denied', 'The system refused. Check the permissions of the folder.']],
]);

function sendError(res, err) {
  const ours = typeof err?.status === 'number' ? [err.status, err.code, err.message] : FILE_ERRORS.get(err?.code);
  // JSON.parse and decodeURIComponent throw these two when what was sent cannot be read.
  const unreadable = err instanceof SyntaxError || err instanceof URIError;
  const [status, code, message] = ours ?? (unreadable ? [400, 'bad_request', 'The request could not be read.'] : [500, 'io', 'The bridge could not do that.']);
  let more = {};
  if (status === 405) more = { allow: res.req.url.startsWith('/api/') ? 'GET, POST, PUT, DELETE' : 'GET, HEAD' };
  // After a refused upload the rest of the body may still be on its way. Close the connection rather than read it.
  if (status === 413) more = { connection: 'close' };
  sendJson(res, status, { error: code, message }, more);
}

/** Reads the request body, and gives up as soon as it passes the limit: a huge upload is never held in memory. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => reject(fail(413, 'too_large', 'The request body is larger than 20 MB.'));
    if (Number(req.headers['content-length']) > MAX_BODY) return tooLarge();
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
      else {
        req.pause(); // stop reading
        tooLarge();
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('close', () => reject(fail(400, 'bad_request', 'The request ended early.')));
  });
}

async function readJson(req) {
  const value = JSON.parse((await readBody(req)).toString('utf8'));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw fail(400, 'bad_request', 'The request body must be a JSON object.');
  return value;
}

/* ─────────────────────────────── 3. paths ─────────────────────────────── */

const OUTSIDE = 'That path does not stay inside the project folder.';

/** The engine's normalizePath (docs/ENGINE.md, section 10), repeated here so that this file stands alone. */
export function normalizePath(p) {
  if (typeof p !== 'string') return { ok: false, error: 'path is not text' };
  if (/[\u0000-\u001f\u007f]/.test(p)) return { ok: false, error: 'path has a control character' };
  if (/^[A-Za-z]:/.test(p)) return { ok: false, error: 'path has a drive prefix' };
  if (p.startsWith('~')) return { ok: false, error: 'path starts with ~' };
  const kept = [];
  for (const part of p.replaceAll('\\', '/').split('/')) {
    if (part === '' || part === '.') continue; // this also drops every leading "/" and "./": "/src/a.ts" means the project root
    if (part !== '..') kept.push(part);
    else if (kept.length === 0) return { ok: false, error: 'path leaves the project' }; // ".." with nothing left to go up from
    else kept.pop();
  }
  return { ok: true, path: kept.join('/') };
}

const isInside = (root, real) => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * Turns a request path into a place on disk, and proves that the place is inside the root.
 *   Reading:  links may be followed, as long as where they end is still inside the root.
 *   Changing: no part of the path may be a link. `leafLink` lets the last part be one, for rename and remove,
 *             which act on the link itself and never on what it points to.
 */
async function locate(root, requestPath, { change = false, leafLink = false, mustExist = false } = {}) {
  const norm = normalizePath(requestPath);
  if (!norm.ok) throw fail(400, 'bad_path', `That path cannot be used: ${norm.error}.`);
  const parts = norm.path === '' ? [] : norm.path.split('/');
  let found = root; // the deepest part of the path that exists
  let depth = 0;
  let endsInLink = false;
  for (; depth < parts.length; depth++) {
    const next = path.join(found, parts[depth]);
    const st = await fsp.lstat(next).catch(() => null); // lstat looks at a link itself, not through it
    if (st === null) break;
    endsInLink = st.isSymbolicLink() && depth === parts.length - 1;
    if (change && st.isSymbolicLink() && !(leafLink && endsInLink)) throw fail(403, 'outside', 'That path goes through a symbolic link, so it cannot be changed here.');
    found = next;
  }
  // realpath follows every link. What it lands on must be inside the root. If it lands nowhere (a broken link)
  // we cannot tell, so we refuse: saying "not found" would reveal whether a file outside the root exists.
  const linkLeaf = change && endsInLink; // then the question is where the link itself lies, not where it points
  const real = await fsp.realpath(linkLeaf ? path.dirname(found) : found).catch(() => null);
  if (real === null || !isInside(root, real)) throw fail(403, 'outside', OUTSIDE);
  if (mustExist && depth < parts.length) throw fail(404, 'not_found', MISSING);
  // `real` is where the part of the path that exists really is. `place` adds the part that is not there yet.
  const place = path.join(real, ...parts.slice(linkLeaf ? depth - 1 : depth));
  return { rel: norm.path, real, place, exists: depth === parts.length };
}

/** The real location of a path that may not exist yet: its nearest existing parent, resolved, plus the rest. */
async function nearestReal(p) {
  const real = await fsp.realpath(p).catch(() => null);
  if (real !== null) return real;
  const parent = path.dirname(p);
  return parent === p ? p : path.join(await nearestReal(parent), path.basename(p));
}

/**
 * As locate, for a call that changes something. It also guards the page: the page is handed the token, so when
 * the page folder lies inside the project, the file calls must not be able to rewrite it. Refused are paths inside
 * the page folder, the folder itself, and the folders that hold it (moving one of those would move the page).
 */
async function locateForChange(ctx, requestPath, leafLink = false) {
  const item = await locate(ctx.root, requestPath, { change: true, leafLink });
  const place = item.place.toLowerCase(); // some file systems do not tell upper case from lower case
  // The page folder under the name it was given, and where it really is. They differ when the name is a link.
  const named = path.join(await nearestReal(path.dirname(ctx.ui)), path.basename(ctx.ui));
  for (const page of [named, await nearestReal(ctx.ui)]) {
    const folder = page.toLowerCase();
    if (isInside(folder, place) || isInside(place, folder)) throw fail(403, 'ui_folder', 'The folder that holds the page itself cannot be changed from the page.');
  }
  return item;
}

/* ──────────────────────────── 4. ignore rules ──────────────────────────── */

export const DEFAULT_IGNORES = [
  '.git/', 'node_modules/', 'dist/', 'build/', 'out/', 'target/', '.next/', '.nuxt/', '.svelte-kit/', '.cache/',
  '.venv/', 'venv/', '__pycache__/', 'coverage/', '.idea/', '.gradle/', '.DS_Store', 'bazel-*/',
];
const STAR = Symbol('*'); // any run of characters inside one name
const DEEP = Symbol('**'); // any run of whole folders, also none

/**
 * Wildcard matching with one point to go back to, so the work is bounded. It is used instead of a regular
 * expression built from the project's .gitignore, which a hostile project could write so that matching never ends.
 */
function wild(pattern, items, isStar, same) {
  let p = 0;
  let i = 0;
  let star = -1; // where the last star is in the pattern
  let covered = 0; // the first item that star does not cover
  while (i < items.length) {
    const more = p < pattern.length;
    if (more && isStar(pattern[p])) { star = p++; covered = i; }
    else if (more && same(pattern[p], items[i])) { p++; i++; }
    else if (star >= 0) { p = star + 1; i = ++covered; } // let the last star cover one item more, then try again
    else return false;
  }
  while (p < pattern.length && isStar(pattern[p])) p++;
  return p === pattern.length;
}

/** A set such as [abc], [a-z] or [!a], as a test for one character. */
function charSet(body) {
  const negated = body[0] === '!' || body[0] === '^';
  const members = negated ? body.slice(1) : body;
  return (ch) => {
    let hit = false;
    for (let i = 0; i < members.length; i++) {
      const range = members[i + 1] === '-' && i + 2 < members.length;
      hit ||= range ? ch >= members[i] && ch <= members[i + 2] : ch === members[i];
      if (range) i += 2;
    }
    return hit !== negated;
  };
}

/** One name of a rule as a list: STAR for "*", otherwise a test for one character. */
function nameTokens(name) {
  const pieces = name.match(/\[[^\]]+\]|[^]/gu) ?? []; // a set in brackets, or any one character
  return pieces.map((token) => {
    if (token === '*') return STAR;
    if (token === '?') return () => true;
    if (token.length > 2 && token.startsWith('[')) return charSet([...token.slice(1, -1)]);
    return (ch) => ch === token;
  });
}

/**
 * The usual .gitignore subset: comments, blank lines, "!" to keep, a trailing "/" for folders only.
 * A leading or inner "/" ties a rule to the root, otherwise it matches a name at any depth.
 */
export function parseIgnore(lines) {
  const rules = [];
  for (const raw of lines) {
    let line = raw.trimEnd();
    if (line === '' || line.startsWith('#')) continue;
    const keep = line.startsWith('!');
    if (keep) line = line.slice(1);
    const foldersOnly = line.endsWith('/');
    if (foldersOnly) line = line.slice(0, -1);
    const parts = line.split('/').filter((name) => name !== '').map((name) => (name === '**' ? DEEP : nameTokens(name)));
    if (parts.length === 0) continue;
    if (!line.includes('/')) parts.unshift(DEEP);
    if (parts.at(-1) === DEEP) parts.push([STAR]); // "a/**" means what is inside a, not a itself
    rules.push({ keep, foldersOnly, parts });
  }
  return rules;
}

const sameName = (tokens, name) => tokens !== DEEP && wild(tokens, name, (token) => token === STAR, (test, ch) => test(ch));

/** The last rule that matches decides. The tree walk asks about a folder before it goes in, so nothing inside an ignored folder is reached. */
export function isIgnored(rules, rel, isDir) {
  const names = rel.split('/').map((name) => [...name]);
  let ignored = false;
  for (const rule of rules) {
    if ((isDir || !rule.foldersOnly) && wild(rule.parts, names, (part) => part === DEEP, sameName)) ignored = !rule.keep;
  }
  return ignored;
}

/* ─────────────────────────────── 5. files ─────────────────────────────── */

/** How an entry is reported: a folder, or a file with its size and the time it last changed. */
const shape = (st) => (st.isDirectory() ? { kind: 'dir' } : { kind: 'file', size: st.size, mtime: Math.round(st.mtimeMs) });

function info(ctx) {
  const caps = { write: true, shell: ctx.shell, proxy: true, engine: false };
  // Only the folder's name: the page has no need for the full path on this machine.
  const root = path.basename(ctx.root) || ctx.root;
  return { name: 'unlimited-code', api: 1, server: 'node', version: ctx.version, root, caps, proxyHosts: [...ctx.proxyHosts] };
}

async function fsList(ctx, query) {
  const dir = await locate(ctx.root, query.get('path') ?? '', { mustExist: true });
  const entries = [];
  for (const item of await fsp.readdir(dir.real, { withFileTypes: true })) {
    const full = path.join(dir.real, item.name);
    // A link is described by what it points to, but only inside the root: a listing must say nothing about files outside the project.
    const safe = !item.isSymbolicLink() || isInside(ctx.root, await fsp.realpath(full).catch(() => ''));
    const st = safe ? await fsp.stat(full).catch(() => null) : null;
    if (st?.isDirectory() || st?.isFile()) entries.push({ name: item.name, ...shape(st) });
    else if (item.isSymbolicLink()) entries.push({ name: item.name, kind: 'file' }); // still shown, so that it can be removed
  }
  entries.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name < b.name ? -1 : 1));
  return { entries };
}

async function fsTree(ctx) {
  // The root .gitignore counts when it is a plain file of a sensible size inside the root.
  const ignoreFile = await locate(ctx.root, '.gitignore').catch(() => null);
  const ignoreStat = ignoreFile?.exists ? await fsp.stat(ignoreFile.real).catch(() => null) : null;
  const ownRules = ignoreStat?.isFile() && ignoreStat.size <= MB ? (await fsp.readFile(ignoreFile.real, 'utf8')).split('\n') : [];
  const rules = parseIgnore([...DEFAULT_IGNORES, ...ownRules]);
  const files = [];
  const folders = ['']; // still to visit, as project paths
  let truncated = false;
  while (folders.length > 0 && !truncated) {
    const dir = folders.pop();
    for (const item of await fsp.readdir(path.join(ctx.root, dir), { withFileTypes: true }).catch(() => [])) {
      const rel = dir === '' ? item.name : `${dir}/${item.name}`;
      // Links are left out: following one could leave the root, or go round for ever.
      if (item.isSymbolicLink() || isIgnored(rules, rel, item.isDirectory())) continue;
      if (item.isDirectory()) folders.push(rel);
      if (!item.isFile()) continue;
      truncated = files.length >= MAX_TREE;
      if (truncated) break;
      const st = await fsp.lstat(path.join(ctx.root, rel)).catch(() => null);
      if (st !== null) files.push({ path: rel, size: st.size, mtime: Math.round(st.mtimeMs) });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files, truncated };
}

async function fsStat(ctx, query) {
  const item = await locate(ctx.root, query.get('path') ?? '', { mustExist: true });
  return shape(await fsp.stat(item.real));
}

async function fsRead(ctx, query) {
  const file = await locate(ctx.root, query.get('path') ?? '', { mustExist: true });
  const st = await fsp.stat(file.real);
  if (st.isDirectory()) throw fail(400, 'is_dir', 'That is a folder, not a file.');
  if (!st.isFile()) throw fail(400, 'not_file', 'That is not a regular file.'); // a pipe or a device would never finish
  if (st.size > MAX_READ) throw fail(413, 'too_large', 'That file is larger than 5 MB.');
  return fsp.readFile(file.real); // a Buffer, which is sent as raw bytes
}

async function fsWrite(ctx, query, req) {
  const data = await readBody(req);
  const file = await locateForChange(ctx, query.get('path') ?? '');
  const old = await fsp.lstat(file.place).catch(() => null);
  if (old?.isDirectory()) throw fail(400, 'is_dir', 'That is a folder, not a file.');
  const folder = path.dirname(file.place);
  await fsp.mkdir(folder, { recursive: true });
  // Write a temporary file beside the target, then rename it over the target: a reader sees the old content or
  // the new one, never half of one. "wx" refuses a name that already exists, so nothing can be planted there.
  const temp = path.join(folder, `.uc-${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    await fsp.writeFile(temp, data, { flag: 'wx', mode: old ? old.mode & 0o777 : 0o666 });
    await fsp.rename(temp, file.place);
  } finally {
    await fsp.rm(temp, { force: true }).catch(() => {}); // after the rename there is nothing left under this name
  }
  return { ok: true };
}

async function fsMkdir(ctx, query) {
  const dir = await locateForChange(ctx, query.get('path') ?? '');
  await fsp.mkdir(dir.place, { recursive: true }); // fine when the folder is there already
  return { ok: true };
}

async function fsRename(ctx, query) {
  const from = await locateForChange(ctx, query.get('from') ?? '', true);
  const to = await locateForChange(ctx, query.get('to') ?? '', true);
  if (from.rel === '' || to.rel === '') throw fail(403, 'denied', 'The project folder itself cannot be renamed or replaced.');
  if (!from.exists) throw fail(404, 'not_found', MISSING);
  if (to.exists) throw fail(409, 'exists', 'Something with that name already exists.');
  await fsp.mkdir(path.dirname(to.place), { recursive: true });
  await fsp.rename(from.place, to.place);
  return { ok: true };
}

async function fsRemove(ctx, query) {
  const item = await locateForChange(ctx, query.get('path') ?? '', true);
  if (item.rel === '') throw fail(403, 'denied', 'The project folder itself cannot be removed.');
  await fsp.rm(item.place, { recursive: true }); // a link is removed itself, never what it points to
  return { ok: true };
}

/* ─────────────────────────────── 6. shell ─────────────────────────────── */

/** Signals the command's whole process group, so that everything the command started stops with it. */
function signalGroup(child, signal) {
  if (child.pid === undefined) return;
  try {
    if (!WINDOWS) process.kill(-child.pid, signal); // a negative id means "the group this process leads"
    else spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  } catch {
    // the group has gone already
  }
}

async function exec(ctx, query, req, res) {
  const body = await readJson(req);
  const command = body.command;
  if (typeof command !== 'string' || command.trim() === '' || command.includes('\0')) throw fail(400, 'bad_request', 'Send the "command" to run, as text.');
  const where = await locate(ctx.root, body.cwd ?? '');
  if (!where.exists || !(await fsp.stat(where.real)).isDirectory()) throw fail(400, 'not_dir', 'The working folder does not exist.');
  const asked = Number(body.timeoutMs);
  const timeoutMs = Math.min(asked > 0 ? asked : EXEC_TIMEOUT, EXEC_TIMEOUT_MAX);

  // The command gets the user's own environment, because their tools need it. Only the bridge's secret is taken out.
  const env = { ...process.env };
  delete env.UC_TOKEN;
  const options = { cwd: where.real, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };
  const child = WINDOWS
    ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], { ...options, windowsVerbatimArguments: true })
    : spawn(process.env.SHELL || '/bin/sh', ['-c', command], { ...options, detached: true }); // detached: it leads its own process group

  res.writeHead(200, { ...BASE_HEADERS, 'cache-control': 'no-store', 'content-type': 'application/x-ndjson' });
  res.flushHeaders();
  const say = (line) => {
    if (!res.destroyed) res.write(`${JSON.stringify(line)}\n`);
  };
  let sent = 0; // bytes of output passed on so far
  let cut = false; // true once the output has passed 2 MB
  let note = ''; // why the bridge stopped the command, when it did
  let finished = false;
  let killTimer;
  const stop = (why = '') => {
    if (finished || killTimer !== undefined) return;
    note = why;
    signalGroup(child, 'SIGTERM');
    killTimer = setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE);
  };
  const timer = setTimeout(() => stop(`Stopped: the command ran longer than ${timeoutMs / 1000} s.`), timeoutMs);
  ctx.running.add(stop);
  res.on('close', () => stop()); // the page went away. (After a normal end this does nothing.)

  for (const [kind, stream] of [['out', child.stdout], ['err', child.stderr]]) {
    const decoder = new StringDecoder('utf8'); // holds back a character that is split across two chunks
    stream.on('data', (chunk) => {
      if (cut) return; // keep reading so that the command is not blocked, but pass nothing on
      const room = MAX_OUTPUT - sent;
      cut = chunk.length > room;
      sent += Math.min(chunk.length, room);
      const text = decoder.write(cut ? chunk.subarray(0, room) : chunk);
      if (text !== '') say({ kind, data: text });
      if (cut) say({ kind: 'err', data: '\n[bridge] The output was cut at 2 MB.\n' });
    });
    stream.on('end', () => {
      const rest = cut ? '' : decoder.end();
      if (rest !== '') say({ kind, data: rest });
    });
  }
  const finish = (code, why) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearTimeout(killTimer);
    ctx.running.delete(stop);
    if (why !== '') say({ kind: 'err', data: `\n[bridge] ${why}\n` });
    say({ kind: 'exit', code }); // null when a signal ended it
    res.end();
  };
  child.on('error', () => finish(null, 'The shell could not be started.'));
  child.on('close', (code) => finish(code, note));
}

/* ─────────────────────────── 7. provider proxy ─────────────────────────── */

// Some providers refuse requests that come from a web page. The page hands such a request to the bridge, which
// sends it on. The bridge only calls https hosts on the allow list, on port 443, and never follows a redirect,
// so it cannot be used to reach this computer, the local network or a site of the caller's choosing.

const PROXY_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
// Never sent on: headers of the page's own connection to the bridge, the bridge's secret, and the headers
// that every connection sets for itself.
const DROPPED_HEADERS = new Set([
  'host', 'cookie', 'origin', 'referer', 'x-uc-token', 'content-length', 'accept-encoding', 'expect', 'connection', 'keep-alive',
  'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/; // no line break or other control character: one could smuggle in another header

// Addresses that are not on the public internet: this computer, private networks, link-local and multicast.
const PRIVATE = new net.BlockList();
const PRIVATE_V4 = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]];
for (const [prefix, bits] of PRIVATE_V4) PRIVATE.addSubnet(prefix, bits, 'ipv4');
for (const [prefix, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) PRIVATE.addSubnet(prefix, bits, 'ipv6');
export const isPrivateAddress = (address) => PRIVATE.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');

/** DNS lookup that refuses a name which points at a private address, so a listed host cannot aim the proxy inwards. */
export function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, options, (err, address, family) => {
    const found = Array.isArray(address) ? address.map((item) => item.address) : [address];
    const inward = !err && found.some((item) => isPrivateAddress(String(item)));
    callback(inward ? Object.assign(new Error('private address'), { code: 'UC_PRIVATE' }) : err, address, family);
  });
}

/** The host of every provider "baseUrl" in the catalog. Only https counts: the proxy calls nothing else. */
export function catalogHosts(catalog) {
  const urls = (Array.isArray(catalog?.providers) ? catalog.providers : []).map((provider) => provider?.baseUrl);
  return urls.filter((url) => typeof url === 'string' && URL.canParse(url) && new URL(url).protocol === 'https:').map((url) => new URL(url).hostname);
}

/** The address the proxy is asked to call, or an error that says why it will not. */
export function checkProxyUrl(raw, allowed) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) throw fail(400, 'bad_request', 'The "url" is not a full address.');
  const url = new URL(raw);
  const host = url.hostname;
  if (url.protocol !== 'https:') throw fail(400, 'proxy_url', 'The proxy only calls https addresses.');
  if (url.username !== '' || url.password !== '') throw fail(400, 'proxy_url', 'The address must not hold a user name or a password.');
  if (url.port !== '' && url.port !== '443') throw fail(403, 'proxy_port', 'The proxy only calls port 443.');
  // These are refused even when someone put them on the list.
  const local = host.startsWith('[') || net.isIP(host) !== 0 || host === 'localhost' || host.endsWith('.localhost');
  if (local) throw fail(403, 'proxy_host', 'The proxy does not call this computer or a numeric address.');
  if (!allowed.has(host)) throw fail(403, 'proxy_host', 'That host is not on the proxy allow list. If you trust it, add it with UC_PROXY_HOSTS.');
  return url;
}

/** The headers the provider gets: the caller's, minus the ones above. */
export function filterProxyHeaders(headers) {
  const bad = fail(400, 'bad_request', 'The "headers" must be an object of names and text values that can be sent.');
  if (headers === undefined || headers === null) return {};
  if (typeof headers !== 'object' || Array.isArray(headers)) throw bad;
  const given = Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]);
  // A "connection" header may name more headers that are meant for one connection only.
  const perHop = given.filter(([name]) => name === 'connection').flatMap(([, value]) => String(value).toLowerCase().split(/\s*,\s*/));
  const out = {};
  for (const [name, value] of given) {
    if (DROPPED_HEADERS.has(name) || perHop.includes(name)) continue;
    if (typeof value !== 'string' || !HEADER_NAME.test(name) || !HEADER_VALUE.test(value)) throw bad;
    out[name] = value;
  }
  return out;
}

/** The provider's headers the page gets: what it needs to read the reply and to pace itself, nothing else. */
export function replyHeaders(headers) {
  const wanted = (name) => ['content-type', 'content-encoding', 'retry-after'].includes(name) || /^(x-)?ratelimit-/.test(name);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => wanted(name)));
}

async function proxy(ctx, query, req, res) {
  const body = await readJson(req);
  const url = checkProxyUrl(body.url, ctx.proxyHosts);
  const method = String(body.method ?? 'GET').toUpperCase();
  if (!PROXY_METHODS.includes(method)) throw fail(400, 'bad_request', 'That request method is not allowed.');
  if (body.body !== undefined && body.body !== null && typeof body.body !== 'string') throw fail(400, 'bad_request', 'The "body" must be text.');
  const payload = Buffer.from(body.body ?? '', 'utf8');
  const headers = filterProxyHeaders(body.headers);
  headers['accept-encoding'] = 'identity'; // the reply is passed through as it is, so ask for it uncompressed
  headers['user-agent'] ??= `unlimited-code/${ctx.version}`; // say who is calling when the page did not
  if (payload.length > 0) headers['content-length'] = String(payload.length);

  const target = { protocol: 'https:', hostname: url.hostname, port: 443, path: url.pathname + url.search, method, headers };
  const upstream = ctx.request({ ...target, lookup: publicLookup, timeout: PROXY_IDLE }, (reply) => {
    const status = reply.statusCode ?? 502;
    if (status >= 300 && status < 400) {
      reply.destroy(); // a redirect could lead anywhere, so it is never followed
      return sendError(res, fail(502, 'redirect', 'The provider answered with a redirect, and the proxy does not follow redirects.'));
    }
    // "x-uc-upstream" tells the page that this status is the provider's, not the bridge's own.
    res.writeHead(status, { ...BASE_HEADERS, 'cache-control': 'no-store', 'x-uc-upstream': '1', ...replyHeaders(reply.headers) });
    res.flushHeaders();
    pipeline(reply, res, () => {}); // each chunk is passed on as it arrives; if one side breaks, the other is ended
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', (err) => {
    const why = err.code === 'UC_PRIVATE' ? 'That host points at a private address, which the proxy refuses.' : 'The provider could not be reached.';
    sendError(res, fail(502, 'upstream', why)); // if the reply had started, this breaks the connection instead
  });
  res.on('close', () => {
    if (!res.writableFinished) upstream.destroy(); // the page went away: stop the provider request as well
  });
  upstream.end(payload);
}

/* ────────────────────────────── 8. the page ────────────────────────────── */

const NOT_BUILT = 'The page is not built yet. Run: cd web && npm install && npm run build\n';
const TEXT = '; charset=utf-8';
const TYPES = {
  '.html': `text/html${TEXT}`, '.js': `text/javascript${TEXT}`, '.mjs': `text/javascript${TEXT}`, '.css': `text/css${TEXT}`,
  '.json': `application/json${TEXT}`, '.map': `application/json${TEXT}`, '.webmanifest': `application/manifest+json${TEXT}`,
  '.txt': `text/plain${TEXT}`, '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.wasm': 'application/wasm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};

async function servePage(ctx, req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw fail(405, 'method', 'Only GET and HEAD work here.');
  const uiRoot = await fsp.realpath(ctx.ui).catch(() => null);
  if (uiRoot === null) return send(res, 503, `text/plain${TEXT}`, NOT_BUILT);
  const wanted = decodeURIComponent(pathname); // a broken escape throws, and is answered with 400
  const file = await locate(uiRoot, wanted === '/' ? 'index.html' : wanted); // fenced in the same way as the project folder
  const st = file.exists ? await fsp.stat(file.real).catch(() => null) : null;
  if (!st?.isFile() && file.rel === 'index.html') return send(res, 503, `text/plain${TEXT}`, NOT_BUILT);
  if (!st?.isFile()) throw fail(404, 'not_found', MISSING); // a folder is never listed
  const headers = { ...BASE_HEADERS, 'content-type': TYPES[path.extname(file.rel).toLowerCase()] ?? 'application/octet-stream', 'content-length': st.size };
  if (file.rel === 'index.html') headers['cache-control'] = 'no-store'; // so that a rebuilt page is picked up at once
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  pipeline(fs.createReadStream(file.real), res, () => {});
}

/* ────────────────────────────── 9. the gate ────────────────────────────── */

// A handler returns what to send as JSON (a Buffer goes out as raw bytes), or nothing when it has answered itself.
const ROUTES = new Map([
  ['GET /api/info', info],
  ['GET /api/fs/list', fsList],
  ['GET /api/fs/tree', fsTree],
  ['GET /api/fs/stat', fsStat],
  ['GET /api/fs/read', fsRead],
  ['PUT /api/fs/write', fsWrite],
  ['POST /api/fs/mkdir', fsMkdir],
  ['POST /api/fs/rename', fsRename],
  ['DELETE /api/fs/remove', fsRemove],
  ['POST /api/exec', exec],
  ['POST /api/proxy', proxy],
]);

/** The Host values a browser sends when it talks to this server directly. */
function ownHosts(host, port) {
  const names = [host];
  const everywhere = host === '0.0.0.0' || host === '::';
  if (everywhere || isLoopback(host)) names.push('127.0.0.1', 'localhost', '::1');
  // Listening on every address: each address of this machine is a way in. They are numbers, so DNS cannot fake them.
  if (everywhere) names.push(...Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).map((item) => item.address)));
  const shown = names.map((name) => (name.includes(':') ? `[${name}]` : name.toLowerCase()));
  return new Set(shown.flatMap((name) => (port === 80 ? [name, `${name}:80`] : [`${name}:${port}`]))); // a browser leaves port 80 out
}

/** Compares in constant time, so the time an answer takes says nothing about how much of a guess was right. */
function sameToken(given, token) {
  const a = Buffer.from(typeof given === 'string' ? given : '', 'utf8');
  const b = Buffer.from(token, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handle(ctx, req, res) {
  const mark = req.url.indexOf('?');
  const pathname = mark < 0 ? req.url : req.url.slice(0, mark);
  // Method and path only. A query string holds file names; headers and bodies hold secrets.
  if (ctx.verbose) ctx.log(`${req.method} ${pathname.replace(/[^\x21-\x7e]/g, '?')}`);
  try {
    // A browser asks with OPTIONS before it lets another site send our token header. The answer is always no.
    if (req.method === 'OPTIONS') throw fail(405, 'method', 'This server does not answer OPTIONS.');
    // The Host header must name this server. A page that reaches us under another name (DNS rebinding) is turned away.
    const host = String(req.headers.host ?? '').toLowerCase();
    if (!ctx.hosts.has(host)) throw fail(403, 'host', 'That is not an address this bridge answers on.');
    // Browsers add Origin to requests from other sites, and to every request that is not a GET. It must be our own page.
    const origin = req.headers.origin;
    if (origin !== undefined && origin.toLowerCase() !== `http://${host}`) throw fail(403, 'origin', 'Only the page served by this bridge may call it.');
    if (pathname !== '/api' && !pathname.startsWith('/api/')) return await servePage(ctx, req, res, pathname);
    if (!sameToken(req.headers['x-uc-token'], ctx.token)) throw fail(401, 'token', 'The token is missing or wrong.');
    const route = ROUTES.get(`${req.method} ${pathname}`);
    if (route === undefined || (route === exec && !ctx.shell)) throw fail(404, 'not_found', 'There is no such endpoint.');
    const result = await route(ctx, new URLSearchParams(mark < 0 ? '' : req.url.slice(mark + 1)), req, res);
    if (Buffer.isBuffer(result)) send(res, 200, 'application/octet-stream', result);
    else if (result !== undefined) sendJson(res, 200, result);
  } catch (err) {
    sendError(res, err);
  }
}

/* ─────────────────────────── 10. start and stop ─────────────────────────── */

/**
 * Starts the bridge. Options: root, ui, host, port, token, shell, proxyHosts, verbose (as the flags), and for
 * tests: log (where notes go), catalog (path of the provider catalog) and request (stands in for https.request).
 */
export async function startBridge(options = {}) {
  const root = await fsp.realpath(path.resolve(options.root ?? '.')).catch(() => null);
  if (root === null || !(await fsp.stat(root)).isDirectory()) throw new Error(`The project folder does not exist: ${options.root ?? '.'}`);
  const token = options.token || crypto.randomBytes(16).toString('hex');
  // Long enough not to be guessed, and made of characters that survive a header and the address bar.
  if (!/^[A-Za-z0-9._~-]{16,}$/.test(token)) throw new Error('The token must be 16 or more letters, digits, ".", "_", "~" or "-".');
  const host = options.host ?? '127.0.0.1';
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
  const catalog = await readJsonFile(options.catalog ?? CATALOG);
  if (catalog === null) log('The provider catalog (web/src/data/catalog.json) was not found. The proxy only allows the hosts in UC_PROXY_HOSTS.');
  // An extra host may be given as a name or as a whole address. Only the name is kept.
  const extra = (options.proxyHosts ?? []).map((item) => item.trim().toLowerCase().replace(/^https:\/\//, '').replace(/[:/].*$/, ''));
  const ctx = {
    root,
    token,
    log,
    ui: path.resolve(options.ui ?? DEFAULT_UI),
    shell: options.shell === true, // a server that can run commands has to be asked for
    verbose: options.verbose === true,
    version: String((await readJsonFile(path.join(REPO, 'web', 'package.json')))?.version ?? '0.1.0'),
    proxyHosts: new Set([...catalogHosts(catalog), ...extra.filter((item) => item !== '')]),
    request: options.request ?? https.request,
    running: new Set(), // one "stop" function for each command that is still running
    hosts: new Set(), // filled in below, once the port is known
  };
  const server = http.createServer({ maxHeaderSize: MAX_HEADERS }, (req, res) => void handle(ctx, req, res));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 8787, host, resolve);
  });
  const port = server.address().port;
  ctx.hosts = ownHosts(host, port);

  /** Stops accepting, stops every running command and waits for it to end, then drops what is still connected. */
  async function close() {
    server.close();
    for (const stop of ctx.running) stop();
    const deadline = Date.now() + KILL_GRACE + 1000;
    while (ctx.running.size > 0 && Date.now() < deadline) await sleep(20);
    server.closeAllConnections();
  }
  const shown = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  const origin = `http://${shown.includes(':') ? `[${shown}]` : shown}:${port}`;
  // The token goes in the fragment: a browser never sends that part to a server, so it reaches no log.
  return { url: `${origin}/#token=${token}`, origin, token, port, close };
}

async function main() {
  const settings = readSettings(process.argv.slice(2), process.env);
  if (settings.help) return console.log(USAGE);
  const bridge = await startBridge(settings).catch((err) => {
    if (err.code === 'EADDRINUSE') throw new Error(`Port ${settings.port} is in use. Pick another one with --port.`);
    if (err.code === 'EADDRNOTAVAIL' || err.code === 'ENOTFOUND') throw new Error(`This computer has no address "${settings.host}". Check --host.`);
    throw err;
  });
  console.log(`Unlimited Code is ready: ${bridge.url}`);
  const shellOn = `The shell is on: the page can run commands on this computer, in ${settings.root}.`;
  console.log(settings.shell ? shellOn : 'The shell is off: the page cannot run commands. Start with --shell (or UC_SHELL=1) to turn it on.');
  const power = `read and change ${settings.root}${settings.shell ? ' and run commands' : ''}`;
  if (!isLoopback(settings.host)) console.log(`Warning: listening on ${settings.host}. Anyone who can reach this address and has the token can ${power}.`);
  // "once": a second Ctrl-C while commands are being stopped ends the bridge at once.
  const stop = () => bridge.close().then(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

// Run only when this file is started itself, not when it is imported (as the tests do).
if (process.argv[1] !== undefined && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((err) => {
    console.error(`${err.message}\nSee: node tools/bridge.mjs --help`); // a plain sentence: these are mistakes in the settings
    process.exit(1);
  });
}
