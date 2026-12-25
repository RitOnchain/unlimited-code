<div align="center">

<img src="assets/logo.svg" width="132" alt="Unlimited Code logo">

# Unlimited Code

**The free, open-source alternative to Claude Code. It runs in your browser, on free models.**

**Up to 144,000 free model requests a month with no key and no sign-up**: about 430 million tokens.<br>
Add free keys from 76 providers for more, or plug in a local model and have no limit at all.<br>
Open a project, say what to build, and it keeps going: when one free limit runs out, the next model takes over.

[![License: MIT](https://img.shields.io/badge/license-MIT-d97757)](LICENSE)
[![Engine written in Rattle](https://img.shields.io/badge/engine-Rattle-d97757)](https://github.com/anthropics/rattle)
[![CI](https://github.com/RitOnchain/unlimited-code/actions/workflows/ci.yml/badge.svg)](https://github.com/RitOnchain/unlimited-code/actions/workflows/ci.yml)
[![Follow @RitOnchain on X](https://img.shields.io/badge/Follow-%40RitOnchain-000000?logo=x&logoColor=white)](https://x.com/intent/follow?screen_name=RitOnchain)

**[▶ Open the app](https://ritonchain.github.io/unlimited-code/)** · [How it keeps going](#how-it-keeps-going) · [Run it yourself](#run-it-yourself) · [Security](docs/SECURITY.md) · **[Follow the creator](https://x.com/intent/follow?screen_name=RitOnchain)**

<img src="assets/screenshot.png" alt="Unlimited Code on a laptop and a phone: the file tree, the editor, a live preview, and the agent editing a file and asking before it writes" width="100%">

</div>

## Unlimited Code in numbers

| | |
|---|---|
| Free requests with **no key** | **up to 144,000 a month**: 200 an hour per IP address on the keyless gateway |
| The same in tokens | **about 430 million a month**, at the 3,000 tokens a request this app used in our real test run |
| Free providers in the catalog | **76**, with **377** free chat models; 45 work straight from a web page |
| With a local model (Ollama, LM Studio) | **no limit** |
| Sign-up, install, server of ours | **none** |
| Self-host | **one command**: a single Node file, a Rattle binary, or Docker |
| Works on | phones from 320 px wide, tablets, laptops |
| Checked by | 2,616 unit tests, 15 browser tests, 112 bridge security tests, 229 engine and server tests on the Rattle crates |

<sub>The limits belong to the providers and can change. These were checked on 24 December 2026. The request figure is the gateway's own limit used around the clock; the token figure is that limit times a measured request size, so treat it as a ceiling, not a promise.</sub>

## What you get

- **A coding agent in a browser tab.** It reads your files, edits them, searches the project, runs your page and your scripts, reads the errors and fixes them.
- **No sign-up.** It works the moment the page opens, on a free gateway that needs no key. Add free keys from other providers when you want more.
- **It does not stop at a rate limit.** It switches to the next free model, or waits for the first one that comes back and carries on.
- **Your project, your way in.** Open a folder on your computer, import a GitHub repo, drop a zip, or start a project kept in the browser.
- **Made for phones.** Every screen works at 320 px wide with touch only.
- **Private by design.** There is no server of ours. Your files and keys stay in your browser. The page talks straight to the model provider you chose.

## Use it in three steps

1. Open **[the app](https://ritonchain.github.io/unlimited-code/)**.
2. Open a project: **Open folder**, **Import from GitHub**, or **New project**.
3. Type what you want. Review each change and tap **Allow**.

That is all. The model picker shows every free model you can use right now, best first.

## What the agent can do

| | |
|---|---|
| Read and search | `read_file`, `list_dir`, `glob`, `grep` |
| Change files | `write_file`, `edit_file`, `move_file`, `delete_file`: each shown as a diff before it is applied |
| Run and check | `check_page` loads your page and reads its console and errors; `run_script` runs a JavaScript or TypeScript file. Both run in a sandbox |
| Run commands | `bash`, only when you [run it yourself](#run-it-yourself) with the shell turned on |
| Plan | `todo_write` keeps a visible task list |

**Three modes.** *Ask* (the default) shows every change and waits for your tap. *Auto* applies edits without asking. *Plan* reads only and proposes a plan.

**Undo anything.** Every change the agent makes is checkpointed. Put one file back, or rewind the whole conversation to an earlier message.

**Live preview.** Your page runs beside the editor, with its console, and reloads when files change.

## You control the context

Free models have small limits, so what you send matters. Nothing is hidden:

- **A context meter** shows how full the next request is, and what fills it: instructions, tools, project notes, pinned files, the conversation, tool results.
- **A context size** you set: Auto (fits the model and its per-minute limit, up to 60,000 tokens), a fixed size from 8K to 256K, or Max. A smaller size is faster and uses less of a free limit.
- **Auto-compact** summarizes the older part of the conversation when it gets full. You choose when (50% to 95%), or turn it off. `/compact` does it now, and takes a note on what to keep.
- **Pinned files** stay in context on every request. Everything else is read when it is needed.
- **Old tool results are dropped first.** A file that was read again or changed later is not sent twice.
- `/context` prints the breakdown. `/clear` starts fresh and keeps your files.
- **Project notes.** An `AGENTS.md` at the top of the project is read at the start of every conversation. `/init` writes one for you.

## How it keeps going

Every free tier has a limit. Unlimited Code does not pretend otherwise. It keeps working by using them in turn:

1. **It starts with no key.** [Kilo's gateway](https://kilo.ai) serves its free models to a web page without an account (200 requests an hour per IP address when checked on 24 December 2026).
2. **Add free keys for more.** The catalog holds 76 providers from [awesome-free-ai-apis](https://github.com/RitOnchain/awesome-free-ai-apis). Each was checked from a real browser: 45 answer a web page directly. The rest work through the [self-host bridge](#run-it-yourself). A key takes a minute to get and is stored only in your browser.
3. **A router picks the route.** It knows each provider's limits, counts your requests, and reads every error. A short limit: it uses another route and comes back. A daily cap: that route rests until it resets. A wrong key: that provider rests until you fix it.
4. **When everything is resting, it waits.** It shows a countdown and resumes by itself. The task is never lost.
5. **Local models have no limit.** If [Ollama](https://ollama.com) or LM Studio runs on your computer, open Settings, choose **On this computer** and press **Test**. From then on it is used like any other route. (The hosted page does not look for it by itself, because the browser would ask every visitor for access to their local network.)

One key per provider. The app never rotates keys or accounts: that breaks providers' terms and gets free tiers shut down for everyone.

**Which free models can really do the job?** On 24 December 2026 each free model on the keyless route was given the same small bug to fix with four tools, from a real browser: 9 of 14 finished it, the fastest in 8 seconds. Five were not being served at that moment. The results set the default order, and they are in [`data/overlay.json`](data/overlay.json) with the date and the method. Free model lists change every week, so the app asks each provider for its current list and keeps it for six hours.

## Tested with real free models

Checked by hand on 24 December 2026, in Chrome 159 on Windows, with no key and no account:

- **A whole task.** In a new web project the agent was asked: *"Add a dark mode toggle button to this page. It should switch the page between light and dark colours."* The gateway's free auto route read three files, made a task list, edited `index.html`, `style.css` and `script.js` (each edit approved by a tap), loaded the page to check it, and reported what it changed: 13 model calls, all answered. In the live preview the new button turned the page dark and changed its own label.
- **A model that was down.** A free model that was answering `404` at that moment was chosen on purpose. The app said that it was resting and another free model answered the question.
- **GitHub import.** `octocat/Spoon-Knife` was imported without a token and explained by the agent.
- **Context.** `/context` showed the breakdown. `/compact` summarized the conversation with a real model, from 2,162 tokens down to 1,845.

Not yet tried by hand: Safari, Firefox, and a real phone (the phone layout is covered by the browser tests at 320 and 390 px wide).

## Run it yourself

The hosted page is static files. You can serve them from anywhere:

```bash
git clone https://github.com/RitOnchain/unlimited-code.git
cd unlimited-code/web
npm ci && npm run build        # the site is in web/dist
```

### With the bridge: a real folder and a real shell

A browser page cannot run commands. The bridge is a small local server (one file, Node 22 or newer, no dependencies) that gives the page your project folder, a shell if you allow it, and a way to reach providers that do not answer web pages.

```bash
cd my-project
UC_UI=/path/to/unlimited-code/web/dist node /path/to/unlimited-code/tools/bridge.mjs
# prints a link like http://127.0.0.1:8787/#token=...   Open it.
```

| Setting | What it does |
|---|---|
| `UC_ROOT` | the project folder (default: the current folder) |
| `UC_UI` | the built page to serve |
| `UC_PORT`, `UC_HOST` | where to listen (default `127.0.0.1:8787`) |
| `UC_SHELL=1` | lets the agent run commands, each after your approval |
| `UC_TOKEN` | a token of your choice (default: a new random one each start) |

The bridge listens on your own computer only, needs its token on every call, and never touches a file outside the project folder. Read [docs/SECURITY.md](docs/SECURITY.md) before you turn the shell on.

### With the Rattle server

The engine and a self-host server are written in [Rattle](https://github.com/anthropics/rattle), Anthropic's verified systems language. Rattle builds for x86-64 Linux only, so the page runs a line-for-line TypeScript port of the same engine, and both are held to the same specification ([docs/ENGINE.md](docs/ENGINE.md)) and the same test vectors.

```bash
git clone https://github.com/anthropics/rattle.git          # next to this repository
(cd rattle/rattle && ./bootstrap.sh)                        # once: 4 to 6 hours, 32 GiB of memory
cd unlimited-code && bazel build //crates/server:unlimited_code
```

The Rattle server serves the page and your project folder, and answers the engine's functions over HTTP. It has no shell and no provider proxy, because Rattle's standard library cannot start a process or open a TLS connection. Give it the built page with `UC_UI=/path/to/web/dist`, from a folder outside the project.

**How the Rattle code is checked.** Bootstrapping the Rattle compiler takes 32 GiB of memory, so it does not run on every push. The crates are written in Rattle's Rust dialect, and the same source also builds with the Rust compiler. `python3 tools/check-crates-as-rust.py` does that and runs the crates' tests: 193 conformance cases for the engine (the same cases the TypeScript engine passes), 23 for the server and 13 for the JSON reader. This checks the logic and the types. It is not a Rattle build: the first `bazel build` with the real compiler may still ask for small changes.

## How it is built

```
crates/     Rattle: the engine (edits, diff, tool-call parsing, router, context) and the self-host server
web/        the browser app: TypeScript, Preact, CodeMirror 6, Vite
  src/engine/      the same engine, line for line, in TypeScript
  src/providers/   the free-provider catalog, keys, the streaming client, the hub
  src/workspace/   local folder, in-browser projects, GitHub import, zip, bridge
  src/runtime/     the sandboxed live preview and script runner
  src/agent/       the agent loop, tools, permissions, checkpoints, context
  src/ui/          the screens
data/       what was checked about each provider, how and when
tools/      bridge.mjs (self-host), sync-catalog.mjs (rebuilds the catalog)
docs/       ARCHITECTURE.md, ENGINE.md, BRIDGE_API.md, SECURITY.md
```

A few choices that matter:

- **The edit tool forgives.** Weak models get whitespace wrong. An edit is tried exactly, then ignoring trailing spaces, then ignoring indentation, and the new text is re-indented to fit the file (tabs or spaces, at the right depth).
- **Tool calls are repaired.** Cut-off or slightly broken JSON arguments are fixed when that is safe. Models with no function calling get a text format instead, and the switch is automatic.
- **One conversation, any provider.** History is kept in a provider-neutral form, so a task can move between providers in the middle of a turn.
- **Nothing is simulated.** There is no demo mode and no canned answer in the shipped app.

```bash
cd web
npm run dev                 # http://127.0.0.1:5173
npm run typecheck && npm test
npm run test:e2e            # browser tests on phone and desktop sizes, against a scripted model server
node --test ../tools/bridge.test.mjs
python3 ../tools/check-crates-as-rust.py    # the Rattle crates and their tests, compiled as Rust (needs cargo)
```

## Limits, said plainly

- Free models are weaker than paid ones. They make more mistakes and need clearer instructions. Review what they write.
- Free hosts may log or train on what you send. The model picker marks the ones that say so. Do not open a project that holds secrets on a host you do not trust.
- The browser version cannot run a terminal. Use the bridge for that.
- Opening a folder directly needs Chrome, Edge or another Chromium browser on a computer. On phones, Safari and Firefox, use a GitHub import, a zip, or a project kept in the browser.

## Creator

<a href="https://x.com/intent/follow?screen_name=RitOnchain"><img src="assets/creator.webp" width="88" align="left" alt="RitOnchain"></a>

Unlimited Code is built by **[@RitOnchain](https://x.com/RitOnchain)**: open-source AI tools, written up so anyone can follow along.

**[Follow @RitOnchain on X →](https://x.com/intent/follow?screen_name=RitOnchain)**

<br clear="left">

## License

[MIT](LICENSE) © RitOnchain

<sub>Disclaimer: not affiliated with Anthropic. It does not use Claude. It runs the free models listed in <a href="https://github.com/RitOnchain/awesome-free-ai-apis">awesome-free-ai-apis</a>.</sub>
