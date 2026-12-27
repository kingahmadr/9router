# Token Saver Stats — Feature Plan

**Status:** Phases 1 and 2 IMPLEMENTED and verified (2026-12-27). Phase 3 (optional) not started. See [Progress](#progress).
**Branch:** `branch/ahmad`
**Scope:** Add stats reading for the token savers that lack it: **RTK, Caveman, Ponytail, Custom Prompt**.
**Excluded:** **Headroom** (has its own dashboard, proxied at `/api/headroom/proxy/dashboard`) and **PXPIPE** (already has a complete stats stack: event store + `/api/pxpipe/stats` + dedicated dashboard page). Both are *linked/surfaced* from the new UI, not rebuilt.
**Out of scope (optional phase 3):** REA-allow (`reaAllowEnabled`) — not managed on the Token Saver page.

## Progress

| Step (see `03`) | State |
|---|---|
| 1–2. Injector return status | Done |
| 3. Event store `src/lib/tokenSaver/events.js` | Done |
| 4–5. `chatCore` emission + `chat.js` wiring | Done |
| 6. `GET /api/token-saver/stats` | Done |
| 7. Stats section on the Token Saver page | Done |
| 8. Verification | Done, results in `04` §5 |
| Phase 3: baseline estimate, REA events | Not started, needs approval |

### Differences from the plan

- **Days are local, not UTC.** PXPIPE's own page uses UTC day keys, so its daily chart can differ from this one near midnight. Window totals match.
- **RTK `requests` counts only requests RTK compressed.** No event is emitted without a hit, so `requests` always equals `applied`.
- **Custom Prompt ignores the opt-out header.** `TOKEN_SAVER_HEADER: off` never disabled its injection, so its events still fire. RTK, Caveman and Ponytail emit nothing.
- **Custom Prompt does not report dedupes.** `injectCustomPrompt` returns `true` even when the text was already present, so it counts as injected.
- **"Not injected" in the UI** covers both deduped and no-op injections (`deduped` in the API).

### PXPIPE: not released

Decision (2026-12-27): PXPIPE stays off (`pxpipeEnabled: false`) and its toggle stays hidden. The stats card and PXPIPE page remain visible with a "not released" note.

- **Accuracy:** large text is sent as images, so models can misread exact IDs, hashes and paths. PXPIPE's README reports 3/15 on exact hex for `claude-opus-5-5`.
- **Limited support:** only large Claude-format requests, and only models on its list. `claude-opus-5-6` is not on the default list (checked with `pxpipe-proxy` 0.18.4).
- **Opt-out gap:** `X-9Router-Token-Saver: off` does not disable PXPIPE.
- **Security gap:** `/api/pxpipe/*` is not local-only. With dashboard login disabled, anyone who can reach the port can trigger its npm install.

Fix the last two before showing the toggle.

## Why this is possible

Every saver already runs inside one function — `handleChatCore` (`open-sse/handlers/chatCore.js`) — and per-request numbers are *already computed* there:

| Saver | Per-request data today | Persisted? | Surfaced? |
|---|---|---|---|
| RTK | `{bytesBefore, bytesAfter, hits[]}` | ❌ (console log + `RTK:N` marker only) | ❌ |
| Caveman | injection happens, returns nothing | ❌ | ❌ |
| Ponytail | injection happens, returns nothing | ❌ | ❌ |
| Custom Prompt | `injectCustomPrompt()` returns boolean | ❌ | ❌ |
| PXPIPE | rich summary | ✅ JSONL events | ✅ `/api/pxpipe/stats` + page |
| Headroom | `tokens_before/after/saved` | ✅ (external, in headroom) | ✅ own dashboard |

So the work is: **collect** (small return-value changes) → **persist** (copy the proven pxpipe JSONL event pattern) → **surface** (one API route + one Stats section on the Token Saver page). No new dependencies.

## Honest caveat (read before building)

Savers split into two classes that cannot be measured the same way:

- **Class 1 — request-side** (RTK, PXPIPE, Headroom): shrink the request. Exact/estimated byte or token deltas exist per request. Numbers are real.
- **Class 2 — response-side** (Caveman, Ponytail, Custom Prompt): *append* instructions to the system prompt (request grows slightly); savings materialize as *shorter model responses*. Per-request attribution is impossible without A/B. What we can honestly show: **injection cost** (chars / est. tokens added) plus, in optional phase 3, a **baseline heuristic** (mean completion tokens while enabled vs. a disabled window, from `usageHistory`) — always labeled "baseline estimate", never exact.

## Document map

| File | Content |
|---|---|
| `01-current-state.md` | Exact inventory: measurement points, stat shapes, existing stores/APIs/UI, auth + persistence constraints |
| `02-design.md` | Event schema, store choice + rationale, collection wiring, API spec, UI spec, caveats |
| `03-implementation.md` | Per-file changes with signatures and code sketches, ordered steps, LOC estimates |
| `04-testing-acceptance.md` | Test plan (anchored on existing test files), acceptance criteria, manual verification, risks, rollback |

## Phases

1. **Phase 1 — Collect + persist** (~190 LOC + tests): `systemInject` return contract, `chatCore` emission via new `onSaverEvent` callback, `src/lib/tokenSaver/events.js` store, wiring in `src/sse/handlers/chat.js`. Stats start accumulating in `~/.9router/token-saver/events.jsonl` immediately.
2. **Phase 2 — API + UI** (~265 LOC): `GET /api/token-saver/stats` (merges new store + pxpipe adapter) + "Stats" section in `TokenSaverClient.js` (per-saver cards, window tabs, recharts timeline, recent events, links to Headroom dashboard + PXPIPE page).
3. **Phase 3 (optional) — baseline heuristic** for Class 2 savers + REA extension if desired.

Phase 1 alone is already useful: aggregates can be read from the events file or a tiny node one-liner. Phase 2 is where the dashboard reads it.
