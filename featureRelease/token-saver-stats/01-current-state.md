# 01 — Current State (exact inventory)

All paths relative to repo root. Line numbers are a snapshot of `branch/ahmad` @ `9d796700` — anchors (function names) are authoritative; lines drift.

## 1. Where savers run — `open-sse/handlers/chatCore.js` → `handleChatCore`

Single pipeline, one place per request. Order of operations:

| # | Saver | Anchor (approx. line) | Call | Per-request result today |
|---|---|---|---|---|
| 1 | RTK (cursor, pre-translate) | `handleChatCore` ~131 | `compressMessages(body, tokenSaverEnabled && rtkEnabled)` when `provider === "cursor"` | `rtkStats` object |
| 2 | RTK (all others, post-translate) | ~282 | `const rtkStats = preTranslateRtk \|\| compressMessages(translatedBody, …)` | `rtkStats` object |
| 3 | Headroom | ~286 | `compressWithHeadroom(translatedBody, {…})` | `headroomStats` (tokens) — **excluded**, external store |
| 4 | REA-allow | ~301 | `applyReaAllow(translatedBody, finalFormat)` | boolean — **out of scope** |
| 5 | Caveman | ~307 | `injectCaveman(translatedBody, finalFormat, cavemanLevel)` | **returns `undefined`** |
| 6 | Ponytail | ~313 | `injectPonytail(translatedBody, finalFormat, ponytailLevel)` | **returns `undefined`** |
| 7 | Custom prompt | ~319 | `injectCustomPrompt(translatedBody, finalFormat, customPrompt, pairs)` | returns **boolean** |
| 8 | PXPIPE | ~333 | `compressWithPxpipe(translatedBody, {…})` | rich `summary` — **already persisted** |

Also in scope of the same block: per-request opt-out header `TOKEN_SAVER_HEADER` (`tokenSaverEnabled`, ~124) and the `xf[]` accumulator that produces the single `⚙` log line (`RTK:N · CAVEMAN:level · PONYTAIL:level · CUSTOMPROMPT:Nc · PXPIPE:Nimg`) via `log.line(reqTag, "⚙", …)` (~347). **The new stats path must not disturb this line.**

Host-side callback precedent: `onPxpipeEvent` is passed into `handleChatCore` from `src/sse/handlers/chat.js:344` (`onPxpipeEvent: appendPxpipeEvent`). `open-sse` stays free of filesystem/install concerns by design (see comment in `open-sse/rtk/pxpipe.js` header) — **new persistence must follow the same callback pattern, not import `src/lib` from `open-sse`.**

## 2. Stat shapes that already exist

### RTK — `open-sse/rtk/index.js`
- `compressMessages(body, enabled)` (~63) returns `stats | null`:
  ```js
  { bytesBefore: Number, bytesAfter: Number, hits: [{ filter: String, … }] }
  ```
  Accumulated per compressed blob (~195–222). `null` when disabled/failed (fail-open).
- `formatRtkLog(stats)` (~231): `"[RTK] saved ${saved}B / ${bytesBefore}B (${pct}%) via [${filters}] hits=${n}"` — console-only today.
- Note: **bytes, not tokens.** No token conversion anywhere in RTK.

### PXPIPE — `open-sse/rtk/pxpipe.js` (reference implementation, do not modify)
- `compressWithPxpipe(body, opts)` returns `{ body, summary }`; `summary` (~78–95):
  ```js
  { applied, reason, originalChars, compressedBodyChars, imagedChars, imageCount,
    imageBytes, tokensBeforeEst, tokensAfterEst, tokensSavedEst, savedPct,
    durationMs, cacheOwnsControl }
  ```
  Token numbers are **estimates** (4 chars/token for text; image tokens from `info.imageTokens` / `pixels/750` / `4761×count` fallback). `skipped(reason, extra)` returns `{ body: null, summary: { applied: false, reason, …extra } }`.

### Class 2 injectors
- `open-sse/rtk/systemInject.js` → `injectSystemPrompt(body, format, prompt)` (~12): returns **`undefined`** on every path. Dispatches by format: Kiro (`conversationState`), Claude (`system`), Gemini/Vertex/Antigravity (`system_instruction`/`parts`), OpenAI-shaped (`instructions` string | `messages[]` | `input[]`). Idempotent via exact SEP-delimited segment match (`hasPrompt`, ~76). All internal helpers swallow errors (fail-open).
- `open-sse/rtk/caveman.js` → `injectCaveman(body, format, level)` = thin wrapper around `injectSystemPrompt` with `CAVEMAN_PROMPTS[level]`.
- `open-sse/rtk/ponytail.js` → same with `PONYTAIL_PROMPTS[level]`.
- `open-sse/rtk/customPrompt.js` → `injectCustomPrompt(body, format, text, pairs)` (~6): returns **boolean** (`!!applied` / `true`). ChatCore already computes injected size for its log marker: `customPrompt?.trim().length` chars + `pairs?.length` (~322).

## 3. Existing persistence + stats infrastructure

### PXPIPE (the pattern to copy) — `src/lib/pxpipe/events.js`
- Store: `DATA_DIR/pxpipe/events.jsonl` (`PXPIPE_DIR` from `src/lib/pxpipe/install.js:6`; `DATA_DIR` from `src/lib/dataDir.js`), rotate to `events.jsonl.1` at 5 MB (`MAX_FILE_BYTES`).
- `appendPxpipeEvent(event)` — fire-and-forget `fs.appendFile`, stamps `ts: Date.now()`, never throws.
- `readPxpipeEvents({ sinceMs, limit })` — parses both files, skips corrupt lines, sorts by ts.
- `getPxpipeStats({ timelineDays = 30, recentLimit = 100 })` — returns:
  ```js
  { windows: { all, today, yesterday, last7d, last30d },   // emptyTotals shape below
    timeline: [{ date: "YYYY-MM-DD", tokensSavedEst, compressed, requests }],
    recent: [ …events, newest last ] }
  ```
  `emptyTotals()`: `{ requests, compressed, bypassed, errors, tokensBeforeEst, tokensAfterEst, tokensSavedEst, savedPct, imagesGenerated, compressionTimeMs, avgCompressionMs }`; `finalize()` computes `savedPct` + `avgCompressionMs`.
- API: `src/app/api/pxpipe/stats/route.js` (`getPxpipeStats({ recentLimit })`), `src/app/api/pxpipe/logs/route.js` (`readPxpipeEvents({ limit }).reverse()`).
- UI: `src/app/(dashboard)/dashboard/pxpipe/PxpipeClient.js` — fetches status+stats+logs (~73–75), window selector (`stats?.windows?.[windowId]`, ~93), **recharts `AreaChart`** timeline (~184–186), recent-events list (~235–272). Recharts is already a working dependency.

### SQLite layer (context; NOT the chosen store — see 02)
- `src/lib/db/` (adapters → `driver.js` fallback chain; `repos/`; `migrations/001-initial.js`). `src/lib/usageDb.js` is a 6-line re-export shim.
- `src/lib/db/repos/usageRepo.js`: `saveRequestUsage(entry)` (~281) writes `usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta)` in one transaction; `meta` is currently written as `{}`. `getUsageHistory/getUsageStats/getChartData` exist (phase-3 baseline heuristic would read `completionTokens` from here).
- **`appendRequestLog()` (~829) is an empty stub** — do not build on it.

## 4. Auth + routing constraints

- `src/dashboardGuard.js`: `/api/*` is **deny-by-default** (~234): anything not in `PUBLIC_API_PATHS`/LLM prefixes requires CLI token or dashboard auth. A new `/api/token-saver/stats` route is therefore **protected automatically** — no guard changes needed.
- `/api/headroom/proxy` is `LOCAL_ONLY` (loopback/CLI-token gated, ~91–93) — the Headroom dashboard link in the new UI inherits that gate.
- Dashboard pages under `/dashboard/*` require login (JWT cookie or `requireLogin=false`).

## 5. UI state today

- `src/app/(dashboard)/dashboard/token-saver/TokenSaverClient.js` (~51 KB): manages toggles for headroom/rtk/caveman/ponytail/customPrompt/pxpipe, headroom proxy lifecycle (start/stop/restart, extras install, install log), custom-prompt presets. **Zero stats code** (grep `stats|saved` = 0 hits). Labels are hardcoded English — **no i18n work needed** (34 locale files exist but this page does not use them).
- Sibling precedent for a stats page: `dashboard/pxpipe/PxpipeClient.js` (cards + window tabs + AreaChart + recent list).

## 6. Test anchors (existing files to extend / not break)

- `tests/unit/system-inject.test.js` — covers `injectSystemPrompt` (return-contract changes must keep these green).
- `tests/unit/rtk.test.js`, `rtk.multi-provider.e2e.test.js`, `rtk-cursor-pretranslate.test.js` — RTK behavior.
- `tests/unit/pxpipe.test.js` — pxpipe summary/store behavior (untouched, run as regression).
- `tests/unit/headroom-chat-core.test.js` — pattern for chatCore-level tests with mocked callbacks.
- Suite is **not** all-green on a plain checkout (~938 pass / ~64 fail; `tests/__baseline__/known-fails.txt`) — judge regressions per-file, per `CLAUDE.md`.
