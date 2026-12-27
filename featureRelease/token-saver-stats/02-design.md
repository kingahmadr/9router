# 02 — Design

## 1. Goals / non-goals

**Goals**
- Per-saver stats for RTK, Caveman, Ponytail, Custom Prompt: collected per request, persisted append-only, aggregated server-side, readable on the Token Saver page.
- One unified read surface that also *links* (not rebuilds) Headroom (own dashboard) and PXPIPE (own store/API/page).
- Preserve every existing invariant: fail-open savers, the `⚙` log line, `open-sse` standalone-ness, auth defaults.

**Non-goals**
- No changes to Headroom or PXPIPE stats stacks.
- No new npm dependencies (recharts already used by PxpipeClient; fs/path already used).
- No exact token accounting for Class 2 savers (impossible per-request; phase-3 heuristic only).
- No SQLite migration for events (see §3 rationale; upgrade path documented).

## 2. Event schema (unified envelope, per-saver payload)

One JSONL line per request-per-saver-action, stamped host-side:

```jsonc
{
  "ts": 1735200000000,            // Date.now() at append (store adds)
  "saver": "rtk",                  // "rtk" | "caveman" | "ponytail" | "customPrompt"
  "model": "anthropic/claude-x",   // upstreamModel from chatCore
  "provider": "anthropic",

  // --- rtk payload (exact bytes; hits = compressed blobs) ---
  "bytesBefore": 123456, "bytesAfter": 45678, "savedBytes": 77778,
  "hits": 3, "filters": ["grep", "smart-truncate"],

  // --- caveman / ponytail payload (injection COST; savings are response-side) ---
  "level": "full",                 // injector level (caveman/ponytail only)
  "injected": true,                // false ⇒ deduped/no-op (still counted as a request)
  "promptChars": 812, "promptTokensEst": 203,   // est = round(chars/4), same convention as pxpipe

  // --- customPrompt payload ---
  "pairs": 2                       // custom-prompt example pairs injected (0 if none)
  // promptChars/promptTokensEst/injected shared with injectors
}
```

Rules:
- Units are **per-saver native** (RTK bytes; injectors chars+est. tokens) and always labeled as such in the UI. Never sum bytes and tokens into one "total saved" number.
- `skipped`/deduped injections still emit (`injected:false`) so request counts stay honest.
- Retries: `handleChatCore` runs per attempt → events are **per attempt**. Documented; no dedupe in v1 (matches pxpipe behavior).

## 3. Store: JSONL event file (copy pxpipe pattern)

**Decision:** new module `src/lib/tokenSaver/events.js`, store at `DATA_DIR/token-saver/events.jsonl` (+ `.1` rotation at 5 MB), mirroring `src/lib/pxpipe/events.js` 1:1 in structure (ensureDir → size-check rotate → `fs.appendFile` fire-and-forget; reader skips corrupt lines; aggregation in JS).

**Why not SQLite** (`src/lib/db/repos/`): saver stats are append-only telemetry with a fixed aggregation shape; the pxpipe JSONL pattern is proven, needs no migration (`001-initial.js`), no adapter-chain concerns (sql.js fallback etc.), and keeps parity with the sibling feature. **Upgrade path:** if per-saver ad-hoc queries/joins ever appear (e.g. phase-3 joins), add a `saverEvents` repo + migration; `readSaverEvents()` isolates callers from the store format.

**Module API** (mirrors pxpipe exactly):
```js
appendSaverEvent(event)                       // { saver, model, provider, ...payload } → void, never throws
readSaverEvents({ sinceMs, limit, saver })    // → normalized events, ts-sorted
getSaverStats({ timelineDays = 30, recentLimit = 100 })
// → { windows: {all, today, yesterday, last7d, last30d},   // per-saver totals, emptyTotals per saver
//     timeline: [{ date, bySaver: { rtk: {savedBytes, requests}, caveman: {...}, … } }],
//     recent: [ …last N events, newest first ] }
```
Per-saver `emptyTotals()` (each finalized with its own `savedPct`-style derived field):
- `rtk`: `{ requests, applied, bytesBefore, bytesAfter, savedBytes, savedPct, hits, filters: {name: count} }`
- `caveman`/`ponytail`: `{ requests, injected, deduped, promptChars, promptTokensEst }` (+ `levels: {level: count}`)
- `customPrompt`: `{ requests, injected, deduped, promptChars, promptTokensEst, pairs }`

## 4. Collection wiring (open-sse side)

### 4.1 `systemInject.js` return contract (the only behavior change in savers)
`injectSystemPrompt(body, format, prompt)` starts returning:
```js
{ injected: boolean, promptChars: number, reason?: "deduped" | "noop" | "error" | "empty" }
```
- Each internal `inject*System` helper returns a small status object instead of bare `return;` (dedupe → `{injected:false, reason:"deduped"}`, applied → `{injected:true, promptChars: prompt.length}`, no system field → `{injected:false, reason:"noop"}`).
- Outer `try/catch` fail-open returns `{injected:false, reason:"error", promptChars:0}`.
- `promptChars` = length of the *prompt argument* (the injected segment), not the resulting system field — stable across formats.
- **Compatibility:** return value was `undefined`; every current caller ignores it. `tests/unit/system-inject.test.js` must stay green (assertions on body mutation unaffected; add return-contract cases).

### 4.2 Thin wrappers propagate
`caveman.js` / `ponytail.js`: `export function injectCaveman(…) { return injectSystemPrompt(body, format, CAVEMAN_PROMPTS[level]); }` (same for ponytail).

### 4.3 `customPrompt.js`
Keep boolean-compatible: return `{ injected: applied, promptChars: text?.trim().length || 0 }`. ChatCore's existing `if (injectCustomPrompt(…))` truthiness still works (object is truthy — **audit**: currently `return !!applied` / `return true` / implicit `false`; every `false` path must become `{injected:false,…}` so the `if` doesn't flip). Safest alternative: leave `customPrompt.js` untouched and compute chars in chatCore (it already has `customPrompt?.trim().length` for the `⚙` marker) — **recommended: untouched**, zero risk to the `pairs`/Codex cache-key logic at chatCore ~323–328.

### 4.4 `chatCore.js` emission
New optional param `onSaverEvent` (same style as `onPxpipeEvent`). Emission points, all wrapped in `try { … } catch { /* stats must not break requests */ }` (pxpipe precedent, ~342):
1. **RTK** — after ~282 (`const rtkStats = preTranslateRtk || compressMessages(…)`): if `rtkStats?.hits?.length` → emit `{ saver:"rtk", model: upstreamModel, provider, bytesBefore, bytesAfter, savedBytes: bytesBefore-bytesAfter, hits: hits.length, filters: [...new Set(hits.map(h=>h.filter))] }`.
2. **Caveman** — ~307: `const r = injectCaveman(…)` → emit `{ saver:"caveman", level: cavemanLevel, injected: r.injected, promptChars: r.promptChars, promptTokensEst: Math.round(r.promptChars/4) }` (emit regardless of `injected`; gate on the existing `tokenSaverEnabled && cavemanEnabled && cavemanLevel` condition).
3. **Ponytail** — ~313: same with `ponytailLevel`.
4. **Custom prompt** — ~319: inside the existing `if (injectCustomPrompt(…))` truthy branch → emit `{ saver:"customPrompt", injected:true, promptChars: customPrompt?.trim().length||0, promptTokensEst: round(/4), pairs: pairs?.length||0 }`; in the `else` (not injected) → emit `injected:false` variant. (`customPrompt.js` untouched per §4.3.)

`xf[]` markers and the `⚙` log line: **unchanged**.

### 4.5 Host wiring — `src/sse/handlers/chat.js`
```js
import { appendSaverEvent } from "@/lib/tokenSaver/events.js";
// next to onPxpipeEvent (~344):
onSaverEvent: appendSaverEvent,
```

## 5. API spec

`GET /api/token-saver/stats?timelineDays=30&recentLimit=100` — new file `src/app/api/token-saver/stats/route.js` (`export const dynamic = "force-dynamic"`, GET only). Auth: inherited deny-by-default (`dashboardGuard` ~234) — **no guard changes**.

Response:
```jsonc
{
  "savers": {
    "rtk":          { /* windows-like totals for selected window */ },
    "caveman":      { … }, "ponytail": { … }, "customPrompt": { … },
    "pxpipe":       { "requests": 0, "compressed": 0, "tokensSavedEst": 0, "savedPct": 0,
                      "imagesGenerated": 0, "avgCompressionMs": 0 }   // adapted from getPxpipeStats()
  },
  "windows": { "today": {…per saver…}, "yesterday": {…}, "last7d": {…}, "last30d": {…}, "all": {…} },
  "timeline": [ { "date": "2026-12-26", "bySaver": { "rtk": {…}, "caveman": {…}, …, "pxpipe": {…} } } ],
  "recent": [ …newest-first mixed events, capped… ],
  "links": {
    "headroomDashboard": "/api/headroom/proxy/dashboard",   // LOCAL_ONLY-gated upstream dashboard
    "pxpipePage": "/dashboard/pxpipe"                        // existing PxpipeClient page
  }
}
```
- PXPIPE merge = thin adapter over `getPxpipeStats()` (`src/lib/pxpipe/events.js`): map its `windows/timeline/recent` into the envelope (`tokensSavedEst` ↔ `savedBytes` stay separate fields; no unit mixing).
- Timeline `bySaver.pxpipe` fed from pxpipe timeline (`tokensSavedEst`, `compressed`, `requests`).
- No new event log endpoint needed: `recent` covers the list view (pxpipe keeps its own `/api/pxpipe/logs`).

## 6. UI spec — Stats section in `TokenSaverClient.js`

Placement: new collapsible **"Stats"** card near the top of the page (above saver toggles), rendered by a local `StatsSection` component in the same file (page convention: single client file, hardcoded English strings).

Behavior:
- Fetch `/api/token-saver/stats` on mount + manual **Refresh** button (no polling in v1).
- Window tabs: `Today / 7d / 30d / All` — index into `windows` (PxpipeClient `windowId` pattern, ~93).
- Per-saver cards (RTK, Caveman, Ponytail, Custom Prompt, PXPIPE): requests, applied/injected count, native metric (RTK: `savedBytes` + `savedPct`; injectors: `promptChars`/`promptTokensEst` labeled **"injected (cost)"**; PXPIPE: `tokensSavedEst` labeled **"est."**), phase-3-ready slot for a "baseline estimate" row (Class 2 only, hidden until phase 3).
- Timeline: recharts `AreaChart` per selected saver (saver selector tabs) — import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer } from `"recharts"` exactly as `PxpipeClient.js` ~184–186. Unit label per series (bytes / est. tokens / chars).
- Recent events: last 50, table `time · saver · model · metric`, `recent` newest-first.
- Link cards: **Headroom dashboard** (`links.headroomDashboard`, note it requires local auth) + **PXPIPE page** (`links.pxpipePage`).
- Empty state: "No saver events yet — send a request with savers enabled." (matches PxpipeClient empty-state pattern ~272).

## 7. Caveats (must appear in UI/labels)

1. RTK = **bytes**, not tokens. PXPIPE = **estimated tokens** (existing convention). Injectors = **injection cost**, savings response-side.
2. Class 2 "savings" ≠ measured; phase-3 heuristic must be labeled "baseline estimate".
3. Events are per **attempt** (retries double-count) — same as pxpipe today.
4. Stats are local-only (`DATA_DIR`), not cloud-synced, and reset only via manual file deletion / 5 MB rotation (`.1` keeps one extra generation).
5. `getSaverStats` reads the whole file per call (pxpipe does too) — fine at 5 MB scale; revisit if rotation limit is raised.
