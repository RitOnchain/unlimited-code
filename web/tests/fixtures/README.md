# Fixtures

Real response shapes, captured from a real Chrome on 24 Dec 2026 (ids shortened, text trimmed). Tests replay them.

| File | What it is |
|---|---|
| `kilo-toolcall.sse` | OpenRouter-style stream (Kilo AI Gateway, no key): reasoning deltas, one tool call, usage in the last chunk |
| `kilo-text.sse` | the same host, a plain answer |
| `kilo-length.sse` | the same host: reasoning used up `max_tokens`, no text came back |
| `ovh-toolcall.sse` | vLLM-style stream (OVH AI Endpoints): role and name in every delta, arguments in small pieces, usage in a final chunk with no choices |
| `errors.json` | error replies as received, with the class the engine must give each one |
