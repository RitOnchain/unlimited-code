# Architecture

Unlimited Code is a coding agent that runs in a browser tab. You open a project (a folder on your computer, a GitHub repo, or a project kept in the browser), pick a free model, and the agent reads, edits and runs your code. There is no account, no server of ours and no telemetry. The page talks straight to the model provider you chose.

## Principles

1. **No backend.** The hosted site is static files. Everything runs in the visitor's tab.
2. **No sign-up.** It works at once on providers that need no key. Keys for other free providers are optional and stay in the browser.
3. **Never-ending.** A rate limit never ends a task. The router moves to the next free route, or waits for the first one to come back, and carries on by itself.
4. **Phone first.** Most visitors arrive on a phone. Every screen must work at 320 px wide with touch only.
5. **Safe by construction.** See the security rules below. They are not optional.
6. **Honest.** Nothing is simulated. No fake output, no canned answers, no placeholder data in the shipped app.

## Layout

```
crates/            Rattle: the engine and the self-host server (x86-64 Linux)
  types/ json/ edit/ protocol/ router/ context/ paths/ server/
tests/src/          Rattle conformance tests, one file per crate: the same vectors as the TypeScript engine tests
web/               the browser app (TypeScript, Preact, CodeMirror 6, Vite)
  src/contracts.ts   shared types: read this first
  src/engine/        pure logic, a line-for-line port of crates/ (no DOM, no network)
  src/providers/     catalog, keys, streaming chat client, model discovery, ProviderHub
  src/workspace/     local folder, in-browser project, GitHub import, zip, bridge, search
  src/runtime/       sandboxed live preview and JavaScript runner
  src/agent/         loop, tools, permissions, checkpoints, compaction, sessions
  src/state/         store.ts (signals + actions), wire.ts (connects the modules)
  src/ui/            Preact components: shell/ editor/ chat/ settings/ and theme.css
  tests/             mock-llm.mjs (a scripted OpenAI-compatible server), e2e/, fixtures/
data/              catalog sources: overlay.json (our checks) + what tools/sync-catalog.mjs imports
tools/             sync-catalog.mjs, bridge.mjs (Node self-host bridge with a shell)
docs/              this file, ENGINE.md, BRIDGE_API.md, SECURITY.md
```

## Who owns what

Each folder has one owner at a time. Do not edit files outside your folder. If you need a change in `contracts.ts` or `state/store.ts`, do not make it: write what you need at the top of your final report.

Imports allowed:

| Folder | May import from |
|---|---|
| engine | nothing (only `contracts.ts` types) |
| providers | engine, contracts |
| workspace | engine, contracts |
| runtime | engine, contracts |
| agent | engine, contracts (it gets the hub, workspace, runtime and search through `AgentDeps`) |
| state | everything |
| ui | state/store.ts, contracts, engine (pure helpers such as diff), other ui files |

## Conventions

- TypeScript strict. Named exports only. No `any` (use `unknown` and narrow). No enums, no namespaces.
- Tests sit next to the code as `name.test.ts` and run with Vitest. Test real behaviour, not mocks of your own code.
- Errors a user can see are short plain sentences that say what to do next.
- Comments explain why, not what. No commented-out code. No TODOs left behind.
- UI copy: plain English, short sentences, sentence case, no jargon, no emoji. Icons are inline SVG.
- Product name: import `APP_NAME` from contracts. Never hard-code it. Never write "Claude" as the name of this product or of its agent; the line "Claude Code alternative" is the only place that word appears.

### Commands (run from `web/`)

```bash
npx vitest run src/<your folder>          # your tests only
npx tsc --noEmit 2>&1 | grep "src/<your folder>/"   # your type errors only (other folders may be unfinished)
flock /tmp/uc-build.lock npx vite build   # full build: always under the lock, the machine has 2 cores
```

Never run `npm install`. Every dependency you may use is already in `package.json`. If you believe you need another one, say so in your report instead.

## Security rules

1. **Model output and file content are untrusted text.** Never pass them to `innerHTML`, `dangerouslySetInnerHTML`, `eval`, `new Function` or a script URL. Markdown is rendered only through `ui/chat/markdown.ts`, which sanitizes with DOMPurify.
2. **Keys never leave the browser except to their own provider.** Keys are read only inside `providers/`. They never appear in a URL, a log, an error message, the transcript, a saved session, or anything a tool or the model can read.
3. **Project code runs only in a sandbox.** Previews and scripts run in an `<iframe sandbox="allow-scripts ...">` without `allow-same-origin`, so they get an opaque origin and cannot read this site's storage, keys or files.
4. **Paths.** Every path from the model, the user or a URL goes through `engine/paths.normalizePath` before it reaches a workspace. A workspace never touches anything above its root.
5. **Network.** The app calls only: the provider base URLs, `api.github.com` and `raw.githubusercontent.com` (GitHub import), and `localhost` (local models, the bridge). No analytics, no CDN scripts, no web fonts, no error reporters.
6. **Free hosts may log or train on prompts.** The UI says so wherever a model is chosen. The agent never sends files the user did not open the project for, and never reads outside the workspace.
7. **The agent asks before it changes things** unless the user picked auto mode, and every change can be undone (checkpoints).
8. **The bridge** (self-host) binds to 127.0.0.1, needs a token on every API call, checks `Host` and `Origin`, and never serves CORS headers. See BRIDGE_API.md.

## How a turn runs

```
user text
  -> agent builds the request (system prompt + project notes + history trimmed to the route's budget + tools)
  -> hub.pick() chooses a route: the pinned one, else the best free one that is not resting
       go    -> stream the reply
       wait  -> show a countdown, sleep, pick again        (never-ending)
       none  -> tell the user what to set up
  -> on an error: classify it, hub.reportFailure(), pick again (failover). The partial reply is discarded.
  -> on success: hub.reportSuccess(), append the reply
  -> tool calls? check permission, run each, append results, loop
  -> no tool calls: the turn ends
```

The conversation is kept in a provider-neutral form (`ChatMessage[]`), so a turn can move between providers and between native and text tool calling at any step.

## What the live checks found (24 Dec 2026, from a real Chrome)

These shaped the design. Details and raw samples are in `web/tests/fixtures/`.

- **Kilo AI Gateway** (`https://ai-gateway.kilo.ai/api/v1`) answers a web page with **no key**: free models only, 200 requests an hour per IP. Send **no** `Authorization` header (a wrong key gives 401). `GET /models` is public and marks free models with `isFree`, `supported_parameters` (look for `tools`), `context_length`, `top_provider.max_completion_tokens`, `mayTrainOnYourPrompts`. It exposes no rate-limit headers. A paid model without a key answers `401 {"error":{"code":"PAID_MODEL_AUTH_REQUIRED",...}}`.
- **OVH AI Endpoints** answers a web page with no key, but the anonymous allowance was **one request per model**, then `429` with `retry-after` set to the end of the month. It is not a usable keyless route. It exposes `ratelimit-limit`, `ratelimit-remaining`, `ratelimit-reset`, `retry-after`.
- **About 45 providers answer a web page with a key** (Groq, Google AI Studio, OpenRouter, Cohere, SiliconFlow, ModelScope, Hyperbolic, Fireworks, Novita and more). **About 28 do not** (NVIDIA NIM, Cerebras, Z.AI, BlockRun, Vercel AI Gateway, Scaleway and more): they need the bridge's proxy. The full table is `data/overlay.json`.
- **Streams differ.** OpenRouter-style hosts (Kilo) send `delta.reasoning` and `delta.reasoning_details`, and put `usage` in the last chunk that still has `choices`. vLLM-style hosts (OVH) repeat `role` and `name` in every delta, stream tool-call arguments a few characters at a time, and send `usage` in a final chunk with `choices: []`. Both end with `data: [DONE]`.
- **Reasoning counts against `max_tokens`.** A small `max_tokens` can be eaten whole by reasoning and return no text (`finish_reason: "length"`). Ask for at least 4096, or leave it out.
- **GitHub import works without a token:** `GET https://api.github.com/repos/{owner}/{repo}/git/trees/{ref}?recursive=1` (60 an hour per IP) and file bodies from `https://raw.githubusercontent.com/{owner}/{repo}/{ref}/{path}`.

## Design language

Warm and calm: ink background, cream text, one clay accent. Tokens are in `web/src/ui/theme.css`; use the variables, never raw colours. System fonts only. Dark is the default, light follows the system or the setting.

- Desktop (900 px and wider): top bar, left sidebar (Files, Search, Changes), editor with tabs and an optional preview beside it, agent panel on the right.
- Phone (under 900 px): one pane at a time (Chat, Files, Editor, Preview) with a bottom tab bar. Chat is the home pane. Touch targets are at least 44 px. Inputs are 16 px so iOS does not zoom. Respect the safe areas and the on-screen keyboard (`100dvh`, `visualViewport`).
- Motion is short and quiet. Honour `prefers-reduced-motion`.
