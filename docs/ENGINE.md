# Engine specification

The engine is the pure logic of Unlimited Code. It exists twice:

- `crates/` in Rattle, used by the self-host server.
- `web/src/engine/` in TypeScript, a line-for-line port used by the page.

Both follow this document and pass the same test vectors (`web/tests/vectors/*.json`, mirrored in `tests/src/*_tests.rt`, one file per crate, which `tests/src/lib.rt` names). The engine has no DOM, no network, no clock of its own (time is passed in) and no randomness.

All text is handled as UTF-8 strings. Line numbers are 1-based. "Tokens" are an estimate (see context). Wherever a text is cut or counted, a character is a Unicode scalar value: a cut never leaves half a surrogate pair.

Each vector file is `{ "module", "cases": [{ "name", "fn", "in", "out" }] }`. `fn` names the function. A few `fn`s are recipes that build a large input from a few numbers, so the files stay small: `diffStatSeries`, `hunkShapeSeries`, `estimateTokensRepeat`, `grepTextRepeat`, and the byte recipe of `looksBinary`; the test of each module (`web/tests/unit/engine/<module>.test.ts`) shows what a recipe means in a few lines. Router cases are scenarios: `in.steps` is a list of calls and `out[i]` is what step `i` gave back (`null` when it gives nothing back). Two `fn`s exist only in TypeScript and are skipped by the Rattle port: `grepTextRegex` and `isValidRegex`.

---

## 1. text (`engine/text.ts`, `crates/edit`)

- `detectEol(text) -> "\n" | "\r\n"`: `"\r\n"` when the text has at least one `\r\n` and more `\r\n` than lone `\n`; else `"\n"`.
- `toLf(text)`: replace every `\r\n` with `\n` (lone `\r` is left alone).
- `withEol(text, eol)`: `text` must be LF; replace every `\n` with `eol`.
- `splitLines(text) -> string[]`: split on `\n`. `""` gives `[""]`. A trailing `\n` gives a last empty element.
- Helpers the other sections use: `rtrim`, `ltrim`, `trimWs` (both ends) and `leadingWs`, which know only the space and the tab; `countOccurrences(hay, needle)` and `replaceEvery(hay, needle, replacement)`, non-overlapping, left to right, with nothing treated as a pattern; `lineAt(text, index)`, the 1-based line of a character; `takeChars(text, max)`, the first `max` characters.

## 2. edit (`engine/edit.ts`, `crates/edit`)

```
applyEdit(text, oldStr, newStr, replaceAll=false) -> EditOk | EditErr
EditOk  { ok: true,  text, count, mode: "exact" | "trailing_ws" | "indent", firstLine }
EditErr { ok: false, code: "not_found" | "ambiguous" | "no_change" | "empty_old", message, matches?, hint?: { line, text } }
```

Work on LF text: `eol = detectEol(text)`, then `T = toLf(text)`, `O = toLf(oldStr)`, `N = toLf(newStr)`. The result is converted back with `withEol(result, eol)`.

1. `O == ""`: if `T == ""` return ok with `text = N`, `count = 1`, `mode = "exact"`, `firstLine = 1`; else `empty_old`.
2. `O == N`: `no_change`.
3. **exact.** Count non-overlapping occurrences of `O` in `T`, scanning left to right. If the count is 1, or `replaceAll` and the count is at least 1: replace them, `mode = "exact"`. If the count is above 1 and not `replaceAll`: `ambiguous` with `matches = count`.
4. **trailing_ws.** Line windows. `OL = splitLines(O)`; drop one leading and one trailing empty line from `OL` if present (keep at least one line). `TL = splitLines(T)`. A window starting at line index `j` matches when for every `i`, `rtrim(TL[j+i]) == rtrim(OL[i])`, where `rtrim` removes trailing spaces and tabs. At least one `OL` line must be non-empty after trimming, else skip this step. Windows are found left to right and do not overlap. Apply the count rule of step 3 with `mode = "trailing_ws"`. The replacement lines are `splitLines(N)` with the same one leading and one trailing empty line dropped only if they were dropped from `OL`. The replacement may end up with no lines at all (`O = "foo\n"`, `N = ""`): the matched lines are then removed and no empty line is left behind.
5. **indent.** As step 4, but lines are compared after removing leading and trailing spaces and tabs (`trim`), and the replacement is re-indented to fit the file. `mode = "indent"`.
   Build `pairs`: for every non-empty line `OL[i]`, in order, the pair `(leadingWs(OL[i]), leadingWs(TL[j+i]))`; a pair whose first part was already seen is skipped (the first one wins).
   Find `step = { from, to }`, how one more level looks in the model's text and in the file:
   - sort the pairs by the length of the first part (stable); for the first neighbours `(a, fa)`, `(b, fb)` where `b` is longer than and starts with `a`, and `fb` is longer than and starts with `fa`: `from = b[len(a)..]`, `to = fb[len(fa)..]`;
   - else, for the first pair `(a, fa)` in original order where `a` is only spaces, `fa` is only tabs and `len(a) % len(fa) == 0`: `from` is `len(a) / len(fa)` spaces and `to` is one tab; or where `a` is only tabs, `fa` only spaces and `len(fa) % len(a) == 0`: `from` is one tab and `to` is `len(fa) / len(a)` spaces;
   - else there is no step.
   `convert(ws)`: when there is a step, `from != to`, and `ws` is exactly `k >= 1` repetitions of `from`, the result is `k` repetitions of `to`; otherwise `ws` unchanged.
   Each replacement line `L` at index `k` (of `R` replacement lines, `shift = R - len(OL)`), with `body = ltrim(L)` and `indent = leadingWs(L)`, becomes the first that applies:
   1. `L` is empty after trimming: the empty string.
   2. `k < len(OL)` and `rtrim(OL[k]) == rtrim(L)`: `leadingWs(TL[j+k]) + body` (an unchanged line keeps the file's own indentation).
   3. `m = k - shift`, `0 <= m < len(OL)` and `rtrim(OL[m]) == rtrim(L)`: `leadingWs(TL[j+m]) + body` (the same, counted from the bottom).
   4. a pair whose first part equals `indent`: its second part `+ body`.
   5. the pair with the longest first part that `indent` starts with (`under`): `under.file + convert(indent[len(under.old)..]) + body`.
   6. otherwise take the pair with the shortest first part (`shallowest`; the first one on a tie). If `shallowest.old` starts with `indent` and `shallowest.file` ends with `missing = convert(shallowest.old[len(indent)..])`: `shallowest.file` without that ending `+ body`. Else `shallowest.file + body`.
6. Otherwise `not_found`. `hint` is the line of `T` most similar to the first non-empty line of `OL`: similarity is the length of the longest common prefix of the two trimmed lines, the first best line wins, and there is no hint when the best length is under 4. `hint.text` is that line without its leading and trailing spaces and tabs, cut to 200 characters.

`firstLine` is the 1-based line where the first replacement starts. `count` is the number of replacements. Messages are fixed English sentences (see the TypeScript source; the Rattle port copies them).

## 3. diff (`engine/diff.ts`, `crates/edit`)

```
diffLines(a, b, context=3) -> Hunk[]
Hunk { oldStart, oldLines, newStart, newLines, lines: string[] }   // each line starts with " ", "+" or "-"
diffStat(a, b) -> { added, removed }
unifiedDiff(path, a, b, context=3) -> string                        // "" when a and b have the same lines
```

Lines come from `splitLines(toLf(x))`; a single trailing empty element (text ending in `\n`) is dropped so a final newline is not a line. Trim the common prefix and suffix, then run Myers' O(ND) on the middle. If the middle has more than 20,000 lines on either side, or D passes 2,000, emit one hunk that removes the old middle and adds the new one. Deletions come before insertions inside a change. Hunks are merged when their context lines touch or overlap. `oldStart`/`newStart` are 1-based; a side with 0 lines uses the line before it (0 at the top), as `diff -u` does. `unifiedDiff` prints `--- a/path`, `+++ b/path`, then `@@ -s,l +s,l @@` blocks, every line ending in `\n`. Two texts that differ only in their line endings or in a final newline have the same lines: they give no hunks, and `unifiedDiff` gives `""`. `diffLinesOf(text)` gives the lines as the diff counts them, and `applyHunks(aText, hunks)` gives the new lines back (used to check a diff).

## 4. sse (`engine/sse.ts`, `crates/protocol`)

`SseParser.feed(chunk) -> SseEvent[]`, `flush() -> SseEvent[]`, `SseEvent { event, data }`.

Follows the WHATWG event stream rules: lines end at `\n`, `\r\n` or `\r` (a line ends at the `\r` at once; a `\n` that comes next, also as the first character of the next chunk, belongs to the same line end); a line starting with `:` is a comment; `field: value` strips one space after the colon; a line with no colon is a field with an empty value; `data` lines join with `\n`; `event` sets the name (default `"message"`); an empty line dispatches when there was at least one `data` line; other fields are ignored. `flush` dispatches a pending event.

## 5. tool calls (`engine/toolcalls.ts`, `crates/protocol`)

- `ToolCallAssembler.add(deltaToolCalls)`: `deltaToolCalls` is the `delta.tool_calls` array of one stream chunk. Each item has an optional `index`, optional `id`, optional `function.name` and optional `function.arguments` (string fragment, or an object, which is serialized as JSON once). A usable `index` is a number from 0 to 999, rounded down. An item without one goes, when it is the first item of its chunk, to a new call after the last one if it brings an id and the last call has a different id, else to the last call (to its own position when there is no call yet); a later item of the same chunk goes to the slot after the one the item before it went to. Argument fragments are appended per call; a name is appended unless it equals the name so far (some hosts repeat it in every piece); the first non-empty id wins.
- `finish() -> RawToolCall[]` in index order, `RawToolCall { id, name, arguments }`. A call with no name is dropped. A missing id becomes `call_<index>`.
- `parseArgs(raw) -> { ok: true, value } | { ok: false, error }`: trim; an empty string is `{}`; strip one Markdown code fence if the whole string is fenced; `JSON.parse`; on failure parse `repairJson(raw)`; if the value is a string that parses as a JSON object, use that; the value must be a plain object. The two errors are `The arguments are not valid JSON.` and `The arguments must be a JSON object, like {"path": "src/app.js"}.`
- `repairJson(s) -> string`: one pass with a small state machine over a stack of open `{` and `[`. It is only used after `JSON.parse` has failed.
  - Strings may use `"` or `'`; the output always uses `"`. A `"` inside a `'` string is written `\"`. A raw line feed, carriage return or tab inside a string is written `\n`, `\r`, `\t`; any other character below U+0020 is written `\u00XX`.
  - Backslash inside a string: a valid escape (`\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`, `\u` plus four hex digits) is kept; `\'` becomes `'`; a `\u` cut off by the end of the input is dropped with everything after it; any other backslash is doubled, so the character after it is kept (`\d` stays `\d` after parsing); a backslash that is the last character is dropped.
  - A string cut off by the end of the input is closed.
  - Bare words: in key position they become a quoted key. In value position `true`, `false`, `null` and numbers are kept; a prefix of `true`/`false`/`null` (case ignored) is completed; a number cut off in the middle is shortened to its longest valid prefix (`0` when none); anything else becomes a quoted string.
  - A comma is kept only after a finished value; a comma that nothing follows is removed when its container closes. A `:` is kept only after a key. A closer with nothing open is dropped. A closer always closes the innermost open container, whatever its kind.
  - When a container closes: a key with no colon gets `:null`, a key with a colon and no value gets `null`.
  - At the end, every open container is closed, innermost first.

## 6. text protocol (`engine/textproto.ts`, `crates/protocol`)

For models without native function calling, calls are written in the reply:

```
<tool_call>
{"name": "read_file", "arguments": {"path": "src/app.ts"}}
</tool_call>
```

- `TextProtoParser.feed(chunk) -> string` returns the new text that is safe to show (what this chunk added, not the whole reply so far): everything outside call blocks, holding back a tail that could be the start of `<tool_call>` or `<function=`. `finish() -> { text, calls: RawToolCall[] }` gives the whole visible text, a held-back tail included, and the calls.
- **Where a block ends.** The closing tag (`</tool_call>`, or `</function>` for the function form) only counts outside a JSON string: scan the block from its start, a `"` opens or closes a string, a backslash inside a string skips the next character, and a closing tag found while inside a string is passed over. So a file whose text mentions `</tool_call>` does not end the call that writes it. The scan keeps its place between chunks. A `<` at the very end that could be the start of the closing tag waits for more text. In `finish()`, while a block is still open and the closing tag as written occurs in what is left (a quote that never closed hid it), the block ends at the first such tag and the rest is fed again; only then is a still-open block taken as an unclosed call.
- Accepted: `<tool_call>…</tool_call>` holding one JSON object with `name` and `arguments` (aliases: `tool` or `function` for the name; `parameters`, `args` or `input` for the arguments); an unclosed `<tool_call>` at the end of the reply (the JSON is repaired); `<function=NAME>{json}</function>`. Text inside a block is never shown. Ids are `call_t<index>`.
  - `{"function": {"name": …, "arguments": …}}` is read too. Arguments that are missing or not an object become `{}`; arguments given as a string are passed on as they are; otherwise they are written as compact JSON.
  - In the `<function=NAME>` form the body is passed on as written (not repaired; `{}` when it is empty) and blanks around NAME are dropped.
  - Every block becomes a call, so that the model can be told when one could not be read. For such a block `arguments` is the text of the block, and `name` is the value of a `"name"`, `"tool"` or `"function"` key when one is found by pattern, else `unknown` (also for an empty NAME). An unclosed `<tool_call>` that holds nothing but blanks makes no call, and a `<function=` whose `>` never came is shown as text.
  - The closing tag is searched as plain text: a block ends at the first `</tool_call>`, also when that is inside a JSON string.
- `splitThink(text) -> { reasoning, text }` moves `<think>…</think>` blocks (also an unclosed one at the end) into `reasoning`. `reasoning` is the blocks joined with nothing between them, then trimmed; `text` is not trimmed. A `</think>` with no `<think>` before it stays in the text.
- `renderToolCall({ name, args }) -> string` and `renderToolResult(name, content, isError) -> string` write history back in this format: `<tool_call>`, a line with `{"name":…,"arguments":…}` as compact JSON, `</tool_call>`; and `<tool_response name="…">`, the content on its own lines, `</tool_response>`, with ` error="true"` after the name for an error. The content is not escaped.
- `textProtoInstructions(tools) -> string` is the system-prompt section that teaches the format and lists the tools with their JSON schemas.

## 7. errors (`engine/classify.ts`, `crates/router`)

`classifyError({ status?, body?, retryAfterSec?, network? }) -> { cls, retryAfterMs? }`. `body` is matched lower-cased. First rule that fits wins:

| Rule | Class |
|---|---|
| `network` is true | `network` |
| body mentions `context length`, `context window`, `maximum context`, `too many tokens`, `prompt is too long`, `reduce the length`; or status 413 | `context` |
| status 429, or body mentions `rate limit` / `too many requests` with status 403 | `rate_long` when `retryAfterSec > 120` or the body mentions `daily`, `per day`, `per-day`, `quota`, `monthly`; else `rate_short` |
| status 401 or 403; or status 400 and the body mentions `api key`, `api_key`, `apikey`, `unauthorized` or `invalid token` | `auth` |
| status 402, or body mentions `insufficient` + `credit`/`balance`/`quota`, or `billing` | `payment` |
| status 404, or body mentions `model_not_found`, `does not exist`, `no such model`, `not a valid model` | `model_gone` |
| body mentions `content_filter`, `content policy`, `safety` + `blocked` | `filtered` |
| status 408, 503, 504, 524, 529, or body mentions `overloaded` | `overloaded` |
| status 500-599 | `server` |
| anything else | `bad_request` |

`retryAfterMs = round(retryAfterSec * 1000)` when `retryAfterSec` is given and not negative, whatever the class.

`mentionsNoTools(body) -> bool`: true when the lower-cased body mentions `tool` or `function` together with `not supported`, `unsupported`, `does not support` or `not available`. The chat client then repeats the request with the text protocol and remembers it for that model.

## 8. router (`engine/router.ts`, `crates/router`)

```
new Router(now)                      // now() -> ms
setRoutes(routes: RouteInfo[])       // keeps state for keys that stay
pick({ inputTokens, pinned?, current?, exclude? }) -> PickResult
reportSuccess(key, usage)
reportFailure(key, cls, retryAfterMs?) -> cooldownMs
resetProvider(provider)              // after a key changes: clears auth and payment cooldowns
usage() -> ProviderUsage[]
snapshot() -> RouterSnapshot ; restore(snapshot)
```

State per route: `cooldownUntil`, `fails` (failures in a row). State per provider: its own `cooldownUntil`, the last error class, the request timestamps of the last 24 h (newest 5,000) and the time and token count of each answered request of the last 24 h (newest 5,000).

**Candidates** are routes that are `ready`, not in `exclude`, and whose `context` is 0 (unknown) or at least `inputTokens + 1024`. If `pinned` is given and is a candidate, it is the only candidate.

A candidate is **free at** `max(cooldownUntil, limitFreeAt)`, where `limitFreeAt` is the earliest time the provider's counts are under every known limit: `rpm` (60 s window), `rph` (3,600 s), `rpd` (86,400 s), `tpm` (60 s window of token counts, compared with `inputTokens` added), `tpd`. A limit that is absent never blocks.

- If some candidates are free now: order by `current` first (stay on the route in use), then `rank` high to low, then `fails` low to high, then key. Return `go` with the first.
- Else if there are candidates: return `wait` with the one that is free soonest and `waitMs = freeAt - now` (at least 250).
- Else return `none` with a reason: `"No model is set up. Add a free key or start a local model."` when no route is ready, else `"This conversation is too long for the models that are set up."`.

`reportSuccess`: `fails = 0`, record the request time and `usage.input + usage.output` tokens for the provider.

`reportFailure` sets `fails += 1` and `cooldownUntil = now + cooldown`, and records the request time (a refused request still counts against most limits):

| Class | Cooldown |
|---|---|
| `rate_short` | `retryAfterMs` if given, else `min(15 s * 2^(fails-1), 5 min)` |
| `rate_long` | `retryAfterMs` if given (capped at 31 days), else until the next UTC midnight |
| `auth`, `payment` | 365 days (cleared by `resetProvider`) and applied to every route of the provider |
| `model_gone` | 24 h |
| `overloaded`, `server` | `min(10 s * 2^(fails-1), 10 min)` |
| `network` | `min(20 s * 2^(fails-1), 10 min)` and applied to every route of the provider |
| `bad_request` | 0, but 5 min once `fails >= 3` |
| `context`, `filtered`, `aborted` | 0, and `fails` is not increased |

`rate_short` and `rate_long` with a `retryAfterMs` apply to every route of the provider when the provider has no per-model limits (the default); the cooldown is stored per provider as well as per route and the larger one wins. Per-model limits are not there yet, so this is always the case.

Details the vectors pin down:

- **Limits.** A window holds the entries newer than `now - window`. `rpm`, `rph` and `rpd` are free while fewer requests than the limit are in the window, else at the moment the limit-th newest request leaves it. `tpm` and `tpd` add up the tokens of the answered requests of the last 60 s and the last 24 h; with `inputTokens` added the sum must be at most the limit, else the route is free once enough of the oldest entries have left. A window with no tokens never blocks, so a request larger than the limit still goes. A limit of 0 or less is ignored.
- **pick.** `none` uses the second reason also when every ready route is in `exclude`. In `wait`, a tie goes to the higher rank.
- **reportFailure** returns the cooldown of this failure. `cooldownUntil` only moves later, so a longer rest that is under way is kept. A `retryAfterMs` is used as given, also 0. `context`, `filtered`, `aborted` and `network` record no request time. The provider's last error is set by every class but `aborted`, and cleared by a success.
- **resetProvider** clears every rest and every failure count of the provider and its routes, whatever class set them, and its last error. What the provider has used is kept.
- **usage()** gives one row per provider that has a route, in route order: `minute`, `hour` and `day` count the requests of the last 60 s, hour and 24 h; `tokensDay` is the tokens of the last 24 h; `cooldownMs` is the provider's own rest, or else the shortest rest among its ready routes (limit windows are not counted in); `lastError` is left out when there is none. A full request window counts as a rest too: `cooldownMs` is at least `limitFreeAt(limits of the provider's first route, 0 input tokens) - now`.
- **setRoutes** drops the state of routes that are gone and keeps what every provider has used.
- **snapshot()** is `{ v: 1, routes: { key: { cooldownUntil, fails } }, providers: { id: { cooldownUntil, times: [ms], tokens: [[ms, tokens]], lastError? } } }`. `restore` replaces all state and skips whatever does not look right; any other `v` is ignored whole.

## 9. context (`engine/context.ts`, `crates/context`)

- `estimateTokens(text)`: `ceil(asciiChars / 4) + nonAsciiChars`, where a character is a Unicode scalar value. Cheap, deterministic and a little pessimistic.
- `messageTokens(message)`: tokens of the content, plus for each tool call the tokens of its name and its JSON arguments, plus 4.
- `inputBudget({ context, maxOutput, limits })`: `byWindow = context > 0 ? context - min(maxOutput > 0 ? maxOutput : 8192, context / 4) - 1024 : 60000`; `byRate = limits.tpm ? floor(limits.tpm * 0.85) : infinity`; result `max(2000, min(byWindow, byRate, 400000))`.
- `truncateMiddle(text, maxTokens)`: unchanged when it fits. Else keep whole lines from the start up to 60% of the budget and whole lines from the end up to 35%, joined by a line `[... N lines omitted ...]`. A line costs its tokens plus 1. When whole lines fit at one end only, the marker is the first or the last line of the result. When no whole line fits at either end (one huge line, or a huge first and last line) the text is cut by characters instead: the longest start that costs at most `floor(maxTokens * 0.6)` tokens and the longest end that costs at most `floor(maxTokens * 0.35)`, joined by a line `[... N characters omitted ...]`.
- `planContext(sizes, budget, keepRecent=6, toolResult=[], stubSize=12) -> { stubBefore, summarizeBefore }`: `sizes[i]` is the token size of message `i` (0 is the system prompt), `toolResult[i]` is true for messages that hold tool output. If the sum fits, or there is at most one message: `{0, 0}`. Else `stubBefore = max(1, n - keepRecent)`: tool results before that index are replaced by a one-line stub, so their size counts as `min(size, stubSize)`. If it then fits: `summarizeBefore = 0`. Else `summarizeBefore` is the smallest index `k >= 1` such that `sizes[0] + 300 + sum(sizes[k..])` (with stubs applied) is at most `floor(budget * 0.6)`; if none, `n - 1`.

## 10. paths (`engine/paths.ts`, `crates/paths`)

- `normalizePath(p) -> { ok: true, path } | { ok: false, error }`: nothing is trimmed. Reject a control character (below U+0020, or U+007F) anywhere: `the path has a control character in it`. Replace `\` with `/`, split on `/`, drop empty and `.` segments (so any number of leading `/` and `./` goes: a model that writes `/src/a.ts` means the project root), and resolve `..` against the segments so far; a `..` with nothing to pop is `the path leaves the project`. A segment made only of dots and spaces (`...`, `.. `, a single space) is refused with `a file or folder name cannot be only dots and spaces`, because Windows drops trailing dots and spaces and would read it as `.` or `..`. Then, on the result (so that normalizing twice gives the same answer): a first segment whose second character is `:` after a letter is `use a path inside the project, not a drive path`, and a first segment that starts with `~` is `use a path inside the project, not a home folder path`. `""` is the root. A value that is not text gives `the path must be text`.
- `joinPath(a, b)`, `dirname`, `basename`, `extname` (lower-cased, with the dot, `""` when none; `.gitignore` has none, `a.` gives `.`).
- `globMatch(pattern, path)`: `*` any run without `/`, `**` any run including `/` (`**/` also matches nothing), `?` one character except `/`, `[abc]`, `[a-z]`, `[!a]`, `{a,b}` (no nesting). A pattern with no `/` is matched against the basename (decided for each `{a,b}` choice on its own). Matching is case-sensitive. `[^a]` negates like `[!a]`; a class never matches `/`; an unclosed `[` or `{` is a plain character. A `\` in a pattern counts as `/`, and leading `./` and `/` are dropped. In TypeScript `?` and a class match one UTF-16 unit, so a character outside the BMP needs two; the vectors stay inside the BMP.
- `IgnoreMatcher(rulesText: string[])`, `ignores(path, isDir)`: the usual `.gitignore` subset: comments, blank lines, `!` negation, trailing `/` for folders only, a leading or inner `/` anchors to the root, otherwise the rule matches at any depth; the last matching rule wins; a path inside an ignored folder is ignored. Each element of `rulesText` may hold several lines (LF or CRLF); trailing spaces and tabs of a rule are dropped; `{a,b}` works in rules too; the root `""` is never ignored.
- `DEFAULT_IGNORES`: `.git/`, `node_modules/`, `dist/`, `build/`, `out/`, `target/`, `.next/`, `.nuxt/`, `.svelte-kit/`, `.cache/`, `.venv/`, `venv/`, `__pycache__/`, `coverage/`, `.idea/`, `.gradle/`, `.DS_Store`, `bazel-*/`.
- `isBinaryPath(path)` by extension (images, audio, video, archives, fonts, office files, executables, `.wasm`, `.pdf`, …) and `looksBinary(bytes)`: a NUL byte in the first 8,000 bytes.

## 11. search (`engine/search.ts`, `crates/paths`)

`grepText(text, query, { regex?, caseSensitive? }, max) -> { line, text }[]`: plain substring by default, case-insensitive by default; with `regex`, the query is a JavaScript regular expression in TypeScript and a literal in the Rattle port (the native server falls back to literal search and says so). `max` defaults to 200. An empty query finds nothing, and so does a pattern that is not valid (`isValidRegex(query)` tells the caller beforehand). Letter case is ignored by lower-casing both sides. A hit's text is the line without the blanks around it, cut to 300 characters; a CR at the end of a line is not part of the line.
