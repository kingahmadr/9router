# Token Saver Optimization: Feature Plan

**Status:** Steps 1, 2 and 4 done, step 3 skipped (2026-12-30). Not committed. Results: [`PROGRESS.md`](PROGRESS.md).

> The step 4 potential below (4.69%) was wrong. The measured saving is **0.96%**. See `PROGRESS.md`.
**Branch:** `feat/TokenSaverOptimazion` (created from `master` at `ac9a14d5`)
**Goal:** Cut the latency Headroom adds and save tokens on JSON-wrapped tool output, without losing information the model needs.

## Summary

1. Turn Kompress (Headroom's ML compressor) off. It costs time and saves little. This is a setting, not code.
2. Fix the RTK `ls` filter first. It silently deletes lines that are not `ls` rows.
3. Let RTK read the `output` field inside JSON tool results. Expected gain is small (under 1%).
4. Replace exact repeats of a tool result with a pointer to the first copy. Measured after building: 0.96%.

An earlier 24-sample test suggested 3.7% for step 3. **That figure does not hold.** Almost all of it came from one `ls` hit, the filter with the data-loss bug.

## Measurements (2026-12-29)

### Headroom, all of `proxy.log`

| Metric | Value |
|---|---|
| Pipeline runs | 1,971 |
| Tokens saved | 1,485,949 of 117,344,237 (1.27%) |
| Added latency | median 1.2 s, p95 5.3 s, max 17.5 s |

A later read of the same log, split by compressor:

| Runs | Count | Median | p95 |
|---|---|---|---|
| Used a text, mixed, log, config or lossless compressor (may call ML) | 805 | 1.6 s | 7.5 s |
| Used none of those | 1,210 | 0.9 s | 3.5 s |

This is a correlation, not an A/B test. Those runs may also be larger. Even without ML, Headroom still adds noticeable latency.

### Why little is saved

- Hermes wraps tool output as `{"output":"...","exit_code":0,"error":null}`. About 78% of tool-result characters in the sample are JSON.
- Headroom sends JSON to `json_minifier` and deliberately keeps it away from Kompress.
- RTK sees one long JSON line, so its line-based filters do not match.

### RTK potential, about 3,000 recent Hermes tool results (7.4 MB)

| Approach | Characters saved | Share |
|---|---|---|
| RTK today | 3 | 0.00% |
| Read `output`, filters unchanged | 79,473 | 1.08%, **not safe**, see below |
| Read `output`, safe filters only (includes fixed `ls`) | 27,835 | 0.38% |
| Exact repeats within a session, 500+ characters | ~~347,240~~ | ~~4.69%~~ mostly the same call stored twice, see `PROGRESS.md` |

The sample is one user's stored Hermes history. It is not the exact traffic sent upstream, and other clients will differ. The repeat figure ignores context compaction, which can remove the first copy.

## Existing bug: `ls` drops non-`ls` lines

`open-sse/rtk/filters/ls.js` skips every line it cannot parse. Autodetect picks this filter when only the first 1,024 characters look like `ls`.

Reproduced on current code with raw tool output: an `ls` listing followed by `FAIL src/a.test.js: expected 1 got 2` and `HTTP 500 ...`. **Both lines were removed.**

In the sample, 22 of 23 `ls` matches contained other lines, 884 lines in total. JSON wrapping currently hides this from Hermes. Step 3 would expose it, so step 2 must land first. Clients that send raw output are affected today.

`find` and `git-status` also omit content on mixed output, so they stay out of step 3.

## Steps

### Step 1: turn Kompress off (setting only)

Token Saver page: switch off the `ml` extra, then restart the Headroom proxy. This stores `headroomKompress: false` and starts the proxy with `--disable-kompress`.

- Keep the package installed, so this is reversible.
- Record median and p95 latency and percent saved over at least 100 real requests, before and after.
- If Headroom still saves about 1% at around 1 s per request, consider turning it off completely.

### Step 2: make `ls` lossless for unrelated lines

File: `open-sse/rtk/filters/ls.js`

- Compact only consecutive runs of 3 or more real `ls` rows.
- Copy every other line unchanged and in order.
- Keep a run unchanged when compaction does not make it shorter.
- Existing output for a pure `ls` listing stays the same.

Known limit: compaction still removes permissions, owner and date, as it does today. See decision 1.

### Step 3: read `output` inside JSON tool results

File: `open-sse/rtk/index.js`, inside `compressText`, so all supported request shapes share it.

Rules:

1. Only a JSON object with a string `output` field qualifies. No other field is touched. `content` (file reads) and `diff` (patches) stay exact.
2. Skip when `error` is set or `exit_code` is present and not `0`.
3. The existing read-tool exemption and size limits still run first.
4. Apply normalization plus an allowlist: `dedup-log` and the fixed `ls`. Put the list in `rtk/constants.js`.
5. Replace only the encoded `output` string in the original text. Do not re-serialize the object, because that can alter large integers and duplicate keys.
6. If the encoded string is not found exactly once, leave the result unchanged.
7. Accept only a shorter result. Any parse error returns the original text.

Sketch:

```js
const encoded = JSON.stringify(parsed.output);
const at = text.indexOf(encoded);
if (at === -1 || text.indexOf(encoded, at + 1) !== -1) return text;
return text.slice(0, at) + JSON.stringify(compressed) + text.slice(at + encoded.length);
```

The measurements above used re-serialization, so re-measure after this is built.

Existing `[RTK]` logs and Token Saver stats pick up the new hits without UI or API changes.

### Step 4: point exact repeats to the first copy

Separate commit, only after steps 2 and 3 are verified.

- Compare tool results within one request only. Store nothing between requests.
- Require identical text of at least 500 characters.
- Keep the **first** copy and replace later ones. Earlier bytes stay stable, which protects the upstream prompt cache.
- The pointer names the first call's ID and says the content is identical.
- Skip results marked as errors, and results without a tool-call ID.
- If the client removes the first copy, the next request keeps the remaining copy in full.

Risk: the model must follow a reference instead of seeing the text nearby. Test this with real tasks before enabling it by default. See decision 2.

## Not planned

| Option | Reason |
|---|---|
| Lower Headroom `target_ratio` | Lossy. Can drop paths, IDs and numbers. |
| Headroom `ccr` mode | Replaces content with markers that need `headroom_retrieve`. 9Router does not provide that tool. |
| Unwrap JSON before Headroom | Saved 4.0% on 24 samples but took 78 s in total. |
| Run Kompress on the GPU | The installed ONNX Runtime has no CUDA provider, and faster ML does not fix the low savings. |
| Enable the disabled lossy RTK filters | They were disabled because they can hide content. |

## Tests

Add to `tests/unit/rtk.test.js`:

- `ls` followed by failure lines: every failure line survives, in order.
- Pure `ls`: output unchanged from today.
- Wrapped `output`: compressed, still valid JSON, and all other fields byte-identical, including an integer above 2^53.
- Unchanged: non-zero `exit_code`, `error` set, read tools, `content`, `diff`, invalid JSON, arrays, and an ambiguous duplicate string.
- Text containing `$&` and Unicode survives replacement.
- OpenAI, Claude, Responses and Kiro shapes all work.
- Step 4: first copy kept, later copy replaced, errors skipped, and a second pass changes nothing.

Baseline on this branch: 109 tests pass across the RTK, Kiro, Cursor and Headroom test files.

```bash
cd tests && npx vitest run unit/rtk.test.js unit/rtkKiro.test.js unit/rtk-cursor-pretranslate.test.js unit/headroom.test.js
```

Then run eslint on changed files, compare the full suite with unmodified `HEAD`, build into a separate directory, and send one real request through an isolated instance.

## Acceptance

- [ ] No non-`ls` line is lost in the `ls` tests or in a replay of the sample.
- [ ] Error results and file reads are byte-identical.
- [ ] RTK adds less than 50 ms to a 1 MB request.
- [ ] `X-9Router-Token-Saver: off` disables all new behavior.
- [ ] No new test failures compared with `HEAD`.
- [ ] Savings re-measured and written here, even if they are lower than expected.

## Security

- No new endpoint, network call, dependency or stored prompt content.
- Tool output is untrusted. Parsing stays under the existing 10 MiB cap and fails open.
- Logs and stats record sizes and filter names only, never tool content.

## Commits

1. `fix(rtk): keep non-ls lines when compacting ls output`
2. `feat(rtk): compress output inside JSON tool results`
3. `feat(rtk): deduplicate identical tool results`

Each can be reverted on its own. Step 1 is undone by switching the `ml` extra back on and restarting the proxy.

## Decisions needed

1. **Use `ls` compaction on JSON output?** It gives 16,364 of the 27,835 characters saved, but hides permissions and owners. Recommendation: **no**, because infrastructure work often needs them. The safe gain then drops to about 0.15%.
2. **Build step 4?** Recommendation: **yes, behind a setting that is off by default**, until answer quality is checked.
3. **Is step 3 worth it at about 0.15%?** Recommendation: **skip it** if decision 1 is "no", and do steps 1, 2 and 4.
