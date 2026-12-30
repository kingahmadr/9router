# Token Saver Optimization: Progress Report

**Date:** 2026-12-30
**Branch:** `feat/TokenSaverOptimazion`
**State:** Built and tested. Not committed. The live server on port 20127 still runs the old build.

| Step | State |
|---|---|
| 1. Turn Kompress off | Done by the user. Latency comparison still needs more requests. |
| 2. Fix `ls` dropping lines | Done |
| 3. Read `output` inside JSON results | Skipped, about 0.15% gain |
| 4. Point exact repeats to the first copy | Done, **off by default** |

## Main finding: step 4 saves less than planned

The plan estimated up to 4.69%. Replaying recent Hermes history through the finished code saved **0.96%** (73,769 of 7,647,758 characters, 15 pointers).

The plan counted 87 cases where Hermes history stores the *same call* twice. Those are not repeated commands. Only 15 were real, non-error repeats.

Most of the saving came from repeated `read_file` results (50,816 characters). Results vary by session, so one user's history is only a guide.

## What changed

### Step 2: `ls` filter

`open-sse/rtk/filters/ls.js` now compacts only runs of 3 or more real `ls` rows. Every other line stays, in order.

Replay: 49 stored outputs matched the filter, and **0 unrelated lines were lost**. This fix is active whenever RTK is on.

### Step 4: duplicate tool results

- New setting `rtkDedupEnabled`, default `false`. It only works while RTK is on.
- New switch on the Token Saver page: "Deduplicate tool results (experimental)".
- Works for OpenAI, Claude, OpenAI Responses and Kiro request shapes.
- Skips errors, including JSON results with `error` set or a non-zero `exit_code`.
- Appears in the existing RTK stats as `duplicate-result`.

Differences from the plan:

- The pointer also names the tool and quotes the first 80 characters, because some providers do not show call IDs to the model.
- Repeated file reads are included. The first copy stays exact.

### Overlap with Headroom

Headroom already deduplicates repeated **raw** text. In a direct test it did not deduplicate JSON-wrapped results or `read_file` results, which are what Hermes sends. Step 4 covers those.

## Verification

| Check | Result |
|---|---|
| Full test suite against unmodified `HEAD` | 71 failures in both, **no new failures**. Passing tests 5,456 to 5,477. |
| eslint | 3 existing errors in `TokenSaverClient.js`, none new |
| Production build, separate directory | Passed |
| Replay of stored history | 0 wrong pointers, 0 errors replaced |
| Speed on a 1.08 MB request | median 7 ms, max 10 ms |

Requests sent through an isolated instance with a mock provider:

| Case | Result |
|---|---|
| Default settings | Repeat sent in full |
| Setting on | First copy intact, repeat became a pointer |
| `X-9Router-Token-Saver: off` | Nothing changed |
| `ls` output followed by `FAIL` and `HTTP 500` lines | Both lines kept |
| Changing the setting without login | Rejected with 401 |
| Dashboard switch | Renders, and turning it off was saved |

## Step 1: Headroom without ML

| | Before | After |
|---|---|---|
| Requests | 1,971 | 14 |
| Median latency | 1.2 s | 1.8 s |
| p95 latency | 5.3 s | 2.1 s |
| Tokens saved | 1.27% | 1.44% |

14 requests are too few for a conclusion, and request sizes differ. Early signs: the slowest requests improved, but the typical request did not. Compare again after 100 requests.

## Not tested

- Whether real models follow the pointer correctly. **This is why the setting is off.**
- Real upstream providers. Only a mock provider was used.
- The effect on upstream prompt caching. Tests confirm that adding a turn does not change earlier results.

## Security

No new endpoint, dependency, network call or stored content. The setting uses the existing authenticated settings API. The pointer quotes up to 80 characters already present in the same request. The existing `[RTK]` log and stats still record only sizes and filter names.

## Next

1. Review and commit as two commits: the `ls` fix, then deduplication.
2. Rebuild and restart the live server to get the `ls` fix.
3. Try deduplication on real tasks before considering it as a default.
4. After 100 requests, decide whether Headroom is worth keeping.
