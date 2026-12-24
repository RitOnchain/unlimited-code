# CLAUDE.md

**Unlimited Code**: a free, open-source coding agent that runs in a browser tab, by @RitOnchain. No account, no server of ours. The page talks straight to free model providers and moves to the next one when a limit is hit.

## How it is built

- `web/` is the app: TypeScript, Preact, CodeMirror 6, Vite. Start with `web/src/contracts.ts` and `docs/ARCHITECTURE.md`.
- `crates/` is the engine and the self-host server in Rattle. `web/src/engine/` is a line-for-line TypeScript port of the engine. `docs/ENGINE.md` is the specification both follow, and `web/tests/vectors/` holds the test vectors both must pass.
- `tools/bridge.mjs` is the Node self-host bridge (files, shell, provider proxy). `docs/BRIDGE_API.md` is its contract, shared with the Rattle server.
- `web/src/data/catalog.json` is generated. Never edit it by hand. Edit `data/overlay.json`, then run `node tools/sync-catalog.mjs <path to awesome-free-ai-apis>`.

```bash
cd web
npm ci
npm run dev            # http://127.0.0.1:5173   (add ?demo to see the UI with sample state)
npm run typecheck && npm test
npm run build          # dist/  (the hosted site)
npm run test:e2e       # browser tests against tests/mock-llm.mjs
node --test ../tools/bridge.test.mjs
python3 ../tools/check-crates-as-rust.py   # compiles the Rattle crates as Rust and runs their tests (needs cargo)
```

## Rules

- The security rules in `docs/ARCHITECTURE.md` are hard rules. Model output and file content are untrusted text. Keys stay inside `web/src/providers/`. Project code runs only in a sandboxed frame without `allow-same-origin`.
- No backend, no analytics, no CDN scripts, no web fonts. The only network calls are to the provider the user chose, GitHub (import) and localhost.
- A change to the engine goes into all three places: the Rattle crate, the TypeScript port and the vectors.
- Only list a provider behaviour that was checked. `data/overlay.json` says what was checked, how and when.
- One key per provider. Never add key rotation or many-account tricks: they break providers' terms and kill free tiers.
- The product is called Unlimited Code. Never call it, or its agent, "Claude". "Claude Code alternative" is the only place that word appears. Not affiliated with Anthropic.
- Plain English, short sentences, no hype. Never promise that a free tier is unlimited: the app keeps going by switching providers and by local models.
- Phone first. Every screen works at 320 px wide with touch only.
