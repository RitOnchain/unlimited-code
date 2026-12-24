# Bridge API

Self-hosting gives the page two things a browser tab cannot have: direct access to a folder on the machine without a file picker, and (with the Node bridge) a real shell and a way to reach providers that refuse browsers.

Two programs speak this API:

| Program | Files | Shell | Provider proxy | Needs |
|---|---|---|---|---|
| `crates/server` (Rattle, native) | yes | no (Rattle cannot start a process) | no (Rattle has no TLS) | x86-64 Linux |
| `tools/bridge.mjs` (Node, no dependencies) | yes | yes, when it is turned on | yes | Node 20 or newer |

The Node bridge is one file with no dependencies and no build step. It does not carry the engine: the page runs edits and search with its own engine through the file endpoints. The Rattle server runs them natively (`/api/engine/*`).

Both serve the built page from a folder and the API under `/api`. The page finds out which one it is talking to from `GET /api/info`.

## Start-up

```
unlimited-code            # Rattle server
node tools/bridge.mjs     # Node bridge
```

Settings come from the environment. The Rattle server has no argument parser worth trusting. The Node bridge also takes flags, and a flag wins over the variable.

| Variable | Node flag | Default | Meaning |
|---|---|---|---|
| `UC_ROOT` | `--root <folder>` | the current folder | the project folder the agent works in |
| `UC_UI` | `--ui <folder>` | Rattle: no default, it must be set. Node: the `web/dist` next to `tools/bridge.mjs` | the folder with the built page. Without it the Rattle server answers the API only, and the page address answers `503` with one line of plain text that says to set `UC_UI` |
| `UC_HOST` | `--host <address>` | `127.0.0.1` | address to listen on |
| `UC_PORT` | `--port <number>` | `8787` | port |
| `UC_TOKEN` | `--token <secret>` | random, 32 hex characters | the secret every API call must carry |
| `UC_SHELL` | `--shell` | off (Node only) | `1`, `on` or `true` turns `/api/exec` on. Anything else leaves it off |
| `UC_PROXY_HOSTS` | `--proxy-hosts a,b` | the hosts in the catalog (Node only) | extra comma-separated hosts the proxy may call, as names or as `https://` addresses |

The Node bridge also has `--verbose` (log the method and path of each request, nothing else) and `--help`. An unknown flag is an error.

Two of these defaults are there for safety:

- **The page folder.** The Node bridge takes the page from its own copy of the app, not from the current folder. The current folder is the project, and a project must not be able to supply the page that is handed the token.
- **The token.** The Node bridge refuses a token of your own unless it is 16 or more characters from letters, digits, `.`, `_`, `~` and `-`. That is long enough not to be guessed, and it survives a header and the address bar unchanged. Prefer `UC_TOKEN` to `--token` (see Known limits).

On start the program prints one line the user opens:

```
Unlimited Code is ready: http://127.0.0.1:8787/#token=3f9c…
```

The token is in the fragment, so it is never sent to a server or written to a log. The page reads it, keeps it in `sessionStorage`, and removes it from the address bar.

The Node bridge then prints one line that says whether the shell is on (`The shell is off: …` or `The shell is on: …`). If the host is not a loopback address, a line that starts with `Warning: listening on` follows. All of these go to standard output, the ready line first.

`SIGINT` or `SIGTERM` stops the Node bridge cleanly: it stops accepting, stops every command that is still running, and exits with 0.

## Security rules (both programs)

1. Listen on `127.0.0.1` unless `UC_HOST` says otherwise. If it is not a loopback address, print a warning line.
2. Every `/api` request must carry the header `x-uc-token` equal to the token (compare in constant time). Wrong or missing: `401 {"error":"token"}`. The token is accepted as that header only, never in the address.
3. Check the `Host` header: it must be `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (or the configured host). Anything else: `403 {"error":"host"}`. This stops DNS rebinding. When it listens on every address (`0.0.0.0` or `::`), the Node bridge also accepts each address of the machine with the port.
4. If an `Origin` header is present it must be this server's own origin (`http://` followed by the `Host` value). Otherwise `403 {"error":"origin"}`.
5. Never send `Access-Control-Allow-*` headers. Answer `OPTIONS` with `405`.
6. Every path is passed through the engine's `normalizePath`. A path it rejects (`..` that leaves the project, a NUL or other control character, a drive prefix, a leading `~`) gets `400 {"error":"bad_path"}`. The rest is joined to the root. After joining, resolve symbolic links (`realpath`) and refuse anything that ends up outside the root: `403 {"error":"outside"}`. The Rattle server refuses any path with a symbolic link in it. The Node bridge follows the rules under Symbolic links below.
7. Request bodies over 20 MB: `413`. The Node bridge then closes the connection without reading the rest. Request lines and headers over 16 kB: `431`.
8. Static files: only `GET` and `HEAD`, only from the UI folder, with `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, and `Cache-Control: no-store` for `index.html`. The Node bridge fences the UI folder like the root (rule 6).
9. No directory listings. No request logging of bodies, tokens or query strings.

Three more rules. Rule 11 holds for both programs, and on the Rattle server it covers `engine/edit` too. Rules 10 and 12 are about the shell and the proxy, which only the Node bridge has:

10. **The shell is off unless it is turned on.** A local server that can run commands must be something the person asked for. Without `--shell` or `UC_SHELL=1`, `/api/exec` answers `404` and `caps.shell` is false.
11. **The page folder cannot be changed through the file calls.** The page is handed the token, so an agent that edits the project must not be able to rewrite the page. When the UI folder lies inside the root, `write`, `mkdir`, `remove` and `rename` (source or target) are refused with `403 {"error":"ui_folder"}` for a path inside the UI folder, for the folder itself, and for a folder that holds it (moving that one would move the page). Upper and lower case are treated as the same. Reads stay allowed. If the UI folder does not exist yet, it cannot be created through these calls either.
12. **The proxy only calls what is on its list.** See Provider proxy below.

### Symbolic links (Node bridge)

- **Reading** (`list`, `stat`, `read`, the `cwd` of `exec`): a link is followed when the place it ends at is still inside the root. Otherwise `403 outside`.
- **Changing** (`write`, `mkdir`, `rename`, `remove`): a path with a link anywhere in it is refused with `403 outside`. One exception: `rename` and `remove` accept a link as the last part, and then act on the link itself, never on what it points to.
- A broken link gets `403 outside`, not `404`. Saying "not found" would reveal whether a file outside the root exists.
- `tree` leaves links out. `list` shows a link by name. It gives the kind and size of what the link points to only when that is inside the root. Otherwise the entry is just `{"name":"…","kind":"file"}`.

## Endpoints

All replies are JSON (`Content-Type: application/json; charset=utf-8`) unless noted. Errors are `{"error":"<code>","message":"<plain sentence>"}` with a fitting status. The codes are listed under Error codes.

| Method and path | Body | Reply |
|---|---|---|
| `GET /api/info` | | `{"name":"unlimited-code","api":1,"server":"rattle"\|"node","version":"0.1.0","root":"<folder name only>","caps":{"write":true,"shell":bool,"proxy":bool,"engine":bool}}`. `engine` is true on the Rattle server only: it runs edits and search natively. The Node bridge adds `"proxyHosts":["…"]`, the hosts its proxy may call |
| `GET /api/fs/list?path=<p>` | | `{"entries":[{"name":"src","kind":"dir"},{"name":"a.ts","kind":"file","size":123,"mtime":1798092033000}]}` folders first, then files, by name. Ignored entries are included. `404` not found, `400 {"error":"not_dir"}` for a file |
| `GET /api/fs/tree` | | `{"files":[{"path":"src/a.ts","size":123,"mtime":…}],"truncated":false}` every file outside the default ignore list and the root `.gitignore`, sorted by path, at most 20,000 |
| `GET /api/fs/stat?path=<p>` | | `{"kind":"file","size":123,"mtime":…}`, `{"kind":"dir"}` for a folder, or `404 {"error":"not_found"}` |
| `GET /api/fs/read?path=<p>` | | the raw bytes, `application/octet-stream`. `404` not found, `400 {"error":"is_dir"}`, `413` over 5 MB, `400 {"error":"not_file"}` for a pipe or a device |
| `PUT /api/fs/write?path=<p>` | raw bytes | `{"ok":true}`. Creates parent folders. Writes to a temporary file in the same folder, then renames it over the target, so a reader never sees half a file. `400 {"error":"is_dir"}` for a folder or the root. The Node bridge keeps the permissions of the file it replaces |
| `POST /api/fs/mkdir?path=<p>` | | `{"ok":true}` (fine if it exists). `409 {"error":"exists"}` when a file has that name |
| `POST /api/fs/rename?from=<p>&to=<p>` | | `{"ok":true}`. Creates the parent folders of the target. `404` when the source is missing, `409 {"error":"exists"}` when the target exists, `400 {"error":"bad_path"}` for a folder moved into itself, `403 {"error":"denied"}` for the root |
| `DELETE /api/fs/remove?path=<p>` | | `{"ok":true}`; a folder is removed with its contents. `404` when there is nothing at the path. The root itself is refused: `403 {"error":"denied"}` |
| `POST /api/engine/edit` (Rattle only) | `{"path":"…","old":"…","new":"…","replaceAll":false}` | applies the engine's `applyEdit` to the file on disk and writes it: `{"ok":true,"count":1,"mode":"exact","firstLine":12,"before":"…","after":"…"}` or `{"ok":false,"code":"not_found","message":"…","hint":{"line":40,"text":"…"}}` |
| `POST /api/engine/search` (Rattle only) | `{"query":"…","regex":false,"caseSensitive":false,"include":"src/**/*.ts","max":200}` | `{"matches":[{"path":"…","line":3,"text":"…"}],"truncated":false}` |
| `POST /api/exec` (Node only, and only with the shell on) | `{"command":"npm test","cwd":"","timeoutMs":120000}` | a stream of JSON lines (`application/x-ndjson`): `{"kind":"out","data":"…"}`, `{"kind":"err","data":"…"}`, last `{"kind":"exit","code":0}`. See Shell below |
| `POST /api/proxy` (Node only) | `{"url":"https://…/chat/completions","method":"POST","headers":{…},"body":"…"}` | the upstream status, some of its headers and its body, streamed through unchanged. See Provider proxy below |

Query values are percent-encoded UTF-8. `<p>` is a project-relative path; `path=` (empty) is the root. A value is decoded once. The Node bridge reads a `+` in a query value as a space, so the page must encode with `encodeURIComponent`, which writes `%2B` for a plus sign.

The engine endpoints answer `404` on the Node bridge. `/api/exec` and `/api/proxy` answer `404` on the Rattle server.

### Error codes

| Status | Code | When |
|---|---|---|
| 400 | `bad_path` | `normalizePath` rejects the path (rule 6); a folder is moved into itself; a name is too long |
| 400 | `bad_request` | the body is not a JSON object, or a field is missing or has the wrong kind |
| 400 | `binary` | `engine/edit` on a file that is not text (Rattle only) |
| 400 | `is_dir` | a file was asked for and the path is a folder |
| 400 | `not_dir` | a folder was asked for and the path is a file (also the `cwd` of `exec`) |
| 400 | `not_file` | `read` of something that is not a regular file |
| 400 | `proxy_url` | the proxy address is not `https`, or it holds a user name or password |
| 401 | `token` | the token is missing or wrong |
| 403 | `host` | the `Host` header does not name this server |
| 403 | `origin` | the `Origin` header is another site |
| 403 | `outside` | the path ends outside the root, or breaks a rule about symbolic links |
| 403 | `denied` | the root itself would be removed or renamed, or the system refuses (permissions) |
| 403 | `ui_folder` | a changing call touches the page folder (rule 11) |
| 403 | `proxy_host` | the proxy host is not on the allow list, is this computer, or is a numeric address |
| 403 | `proxy_port` | the proxy address names a port other than 443 |
| 404 | `not_found` | no file or folder at the path, or no such endpoint |
| 405 | `method` | `OPTIONS` anywhere; anything but `GET` and `HEAD` on the page (with an `Allow` header) |
| 409 | `exists` | the target of `rename` exists, or `mkdir` meets a file |
| 413 | `too_large` | a request body over 20 MB, or `read` of a file over 5 MB |
| 500 | `io` | the file system reported something else |
| 502 | `redirect` | the provider answered the proxy with a redirect |
| 502 | `upstream` | the provider could not be reached, stayed silent for five minutes, or its name points at a private address |

Only the Node bridge uses `proxy_url`, `proxy_host`, `proxy_port`, `redirect` and `upstream`.

Three replies of the Node bridge are not JSON. `431` and the `400` for a request that is not valid HTTP come from Node's own parser and have no body. When the UI folder or its `index.html` is missing, a page request gets `503` with one line of plain text that says how to build the page.

### Shell (Node bridge)

- The command runs with the user's shell (`$SHELL`, else `/bin/sh`, with `-c`; `cmd.exe /d /s /c` on Windows). The working folder is the root, or `cwd` inside it. `cwd` goes through the same path checks as a read.
- The command gets the bridge's environment without `UC_TOKEN`. Its standard input is closed.
- `timeoutMs` is 120,000 when left out and 1,800,000 (30 minutes) at most. When the time is up, or when the page closes the connection, the whole process group gets `SIGTERM`, and `SIGKILL` two seconds later.
- `code` in the last line is the exit code, or `null` when a signal ended the command.
- Output is passed on as UTF-8 text while it arrives. After 2 MB the rest is dropped, and the command still runs to its end.
- The bridge adds its own notes as `err` lines that start with `[bridge]`: the output was cut, the command was stopped after its time limit, or the shell could not be started.

### Provider proxy (Node bridge)

The request must pass all of these before anything is sent:

- the address is `https`, with no user name or password, and with no port or port 443;
- the host is on the allow list: the host of every `https` `baseUrl` in `web/src/data/catalog.json`, plus `UC_PROXY_HOSTS`. If the catalog is missing, the bridge says so in one line on standard error and allows only `UC_PROXY_HOSTS`;
- the host is not a numeric address and not `localhost`, even when someone put it on the list;
- the name does not point at a private, loopback or link-local address when it is looked up;
- `method` is `GET` (the default), `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE`; `headers` is an object of text values; `body` is text.

What is sent on:

- the caller's headers, without `host`, `cookie`, `origin`, `referer`, `x-uc-token`, `content-length`, `accept-encoding`, `expect` and the headers that belong to one connection (`connection` and the headers it names, `keep-alive`, `proxy-authenticate`, `proxy-authorization`, `proxy-connection`, `te`, `trailer`, `transfer-encoding`, `upgrade`);
- `accept-encoding: identity`, so the reply can be passed through as it is, and `user-agent: unlimited-code/<version>` when the caller gave none.

What comes back:

- the provider's status and body. The body is streamed chunk by chunk, so server-sent events stay live;
- of the provider's headers only `content-type`, `content-encoding`, `retry-after`, and those that start with `ratelimit-` or `x-ratelimit-`;
- `x-uc-upstream: 1`. It tells the page that the status is the provider's and not the bridge's own (a provider's `401` means a wrong provider key, the bridge's `401` means a wrong bridge token).

A redirect is never followed: the reply is `502 {"error":"redirect"}`. When the page closes the connection, the request to the provider is dropped. When the provider cuts a reply off, the connection to the page is broken instead of ended, so the page can tell the reply is not complete.

## Known limits

- **Check, then use.** A path is checked and then used in two steps. Another program of the same user could swap a folder for a symbolic link in between. Node has no call that closes this gap. It matters only when something that already runs as you works against you.
- **Plain HTTP.** The bridge does not encrypt. On a host that is not loopback, the token and everything else can be read by anyone on the network path. To reach the bridge from another device, use an SSH tunnel and leave `UC_HOST` alone.
- **`--token` shows in the process list.** Other users of the computer can see command-line flags. Pass a token of your own through `UC_TOKEN`, or let the bridge make one.
- **With the shell on, a command can do what you can do.** It can read outside the root and it can change the page folder. Rule 11 covers the file calls only. Turn the shell on for projects and models you trust.
- **A refused upload may look like a network error.** After `413` the connection is closed, and a browser that is still sending may report that instead of the status. The page should check the size before it sends.
- The Node bridge is tested on Linux with Node 22. The Windows branch (`cmd.exe`, `taskkill`) has not been run.

## The page side

`web/src/workspace/bridge.ts` implements the `Workspace` contract on these endpoints. `web/src/providers` sends a request through `/api/proxy` when the provider is marked as not answering browsers and the bridge has `caps.proxy`.

The preview frame (`sandbox.html`) is shown without `allow-same-origin`, so it has no origin of its own. What it sends with an `Origin` header (a `fetch`, a module script) carries `Origin: null` and is refused by rule 4. That is intended: project code must not reach the API.
