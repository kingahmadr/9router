# 03 — Implementation (exact changes, ordered)

Conventions: plain ESM JavaScript, no TypeScript; `@/*` → `src/*`; config-driven (no hardcoded tunables outside `open-sse/config/` where the repo demands it); fail-open everywhere on the request path; Conventional Commits.

**Commit plan** (one per step group, on `branch/ahmad`):
1. `feat(rtk): return injection status from system prompt savers` — steps 1–2
2. `feat(token-saver): collect per-request saver stats events` — steps 3–5
3. `feat(token-saver): stats store, API and dashboard section` — steps 6–8

---

## Step 1 — `open-sse/rtk/systemInject.js` (return contract) · ~25 LOC

`injectSystemPrompt(body, format, prompt)` (~12): replace bare `return;` paths with status objects; keep the outer `try/catch` fail-open shape.

```js
export function injectSystemPrompt(body, format, prompt) {
  try {
    if (!body || !prompt) return { injected: false, promptChars: 0, reason: "empty" };
    if (typeof body !== "object") return { injected: false, promptChars: 0, reason: "noop" };
    // …existing format dispatch, each branch now RETURNS a status:
    //   applied  → { injected: true,  promptChars: prompt.length }
    //   deduped  → { injected: false, promptChars: prompt.length, reason: "deduped" }
    //   no target→ { injected: false, promptChars: prompt.length, reason: "noop" }
  } catch (_) {
    return { injected: false, promptChars: 0, reason: "error" };   // fail-open, unchanged behavior
  }
}
```

Per-helper edits (all internal, same file):
- `injectInstructionsSystem` (~89), `injectChatSystem` (~100), `injectResponsesInputSystem` (~157), `injectClaudeSystem` (~214), `injectGeminiSystem` (~250), `injectKiroSystem` (~280): each early `return;` becomes `return { injected:false, …reason };` and the success path `return { injected:true, promptChars: prompt.length };`. Inner `try { body.x = next } catch {}` frozen-object guards keep their current swallow-and-report-noop behavior (`reason:"noop"`).
- `appendToChatMessage` / `appendToResponsesMessage` / `dedupStringAppend` callers adapt to the helper return values.
- **No behavior change to body mutation** — only the return value. `tests/unit/system-inject.test.js` must pass untouched (add cases in step 9).

## Step 2 — `open-sse/rtk/caveman.js` + `open-sse/rtk/ponytail.js` · ~2 LOC each

```js
export function injectCaveman(body, format, level) {
  return injectSystemPrompt(body, format, CAVEMAN_PROMPTS[level]);
}
```
(same for `injectPonytail`). `customPrompt.js`: **untouched** (design §4.3 — boolean stays; chars computed in chatCore).

## Step 3 — `src/lib/tokenSaver/events.js` (new) · ~140 LOC

Mirror `src/lib/pxpipe/events.js` structure 1:1 (design §3). Skeleton:

```js
import fs from "fs";
import path from "path";
import { DATA_DIR } from "@/lib/dataDir.js";

const SAVER_DIR = path.join(DATA_DIR, "token-saver");
const EVENTS_FILE = path.join(SAVER_DIR, "events.jsonl");
const ROTATED_FILE = path.join(SAVER_DIR, "events.jsonl.1");
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const EST_CHARS_PER_TOKEN = 4;   // same convention as rtk/pxpipe.js

export const SAVERS = ["rtk", "caveman", "ponytail", "customPrompt"];

export function appendSaverEvent(event) { /* ensureDir → rotate at MAX → appendFile(JSON.stringify({ts:Date.now(), ...event})) fire-and-forget, never throws */ }
export function readSaverEvents({ sinceMs = null, limit = null, saver = null } = {}) { /* parse both files, skip corrupt lines, filter by saver, sort ts asc */ }

function emptyTotals(saver) { /* per-saver zero shapes, design §3 */ }
function accumulate(totals, ev) { /* per-saver branch; rtk: bytesBefore/After/savedBytes/hits/filters; injectors: injected vs deduped, promptChars, promptTokensEst (recompute if absent), levels/pairs counters */ }
function finalize(totals, saver) { /* savedPct for rtk; no-op others */ }

export function getSaverStats({ timelineDays = 30, recentLimit = 100 } = {}) {
  /* windows all/today/yesterday/last7d/last30d per saver;
     timeline: [{ date, bySaver: { rtk:{savedBytes,requests}, caveman:{injected,requests}, … } }];
     recent: readSaverEvents({ limit: recentLimit }).reverse() */
}
```

Constraints: fire-and-forget append (stats never break requests); corrupt-line tolerance; `path.join` only (Windows-safe); no new deps.

## Step 4 — `open-sse/handlers/chatCore.js` (emission) · ~30 LOC

1. Signature (~56): add `onSaverEvent` to the destructured params (after `onPxpipeEvent`).
2. Helper near the saver block:
```js
const emitSaverEvent = (ev) => { try { onSaverEvent?.(ev); } catch { /* stats must not break requests */ } };
```
3. **RTK** — after ~282 (`const rtkStats = preTranslateRtk || compressMessages(…)`):
```js
if (rtkStats?.hits?.length) emitSaverEvent({
  saver: "rtk", model: upstreamModel, provider,
  bytesBefore: rtkStats.bytesBefore, bytesAfter: rtkStats.bytesAfter,
  savedBytes: rtkStats.bytesBefore - rtkStats.bytesAfter,
  hits: rtkStats.hits.length,
  filters: [...new Set(rtkStats.hits.map((h) => h.filter))],
});
```
4. **Caveman** (~307) / **Ponytail** (~313) — capture + emit inside the existing gates:
```js
const r = injectCaveman(translatedBody, finalFormat, cavemanLevel);
emitSaverEvent({ saver: "caveman", model: upstreamModel, provider, level: cavemanLevel,
  injected: !!r?.injected, promptChars: r?.promptChars || 0,
  promptTokensEst: Math.round((r?.promptChars || 0) / 4) });
xf.push(`CAVEMAN:${cavemanLevel}`);   // unchanged
```
5. **Custom prompt** (~319) — inside existing branches:
```js
if (injectCustomPrompt(translatedBody, finalFormat, customPrompt, pairs)) {
  emitSaverEvent({ saver: "customPrompt", model: upstreamModel, provider, injected: true,
    promptChars: customPrompt?.trim().length || 0,
    promptTokensEst: Math.round((customPrompt?.trim().length || 0) / 4),
    pairs: pairs?.length || 0 });
  // …existing xf.push + codex cache-key logic unchanged
} else {
  emitSaverEvent({ saver: "customPrompt", model: upstreamModel, provider, injected: false,
    promptChars: customPrompt?.trim().length || 0, promptTokensEst: 0, pairs: pairs?.length || 0 });
}
```
**Do not touch:** `xf[]` markers, `⚙` log line, headroom block, pxpipe block, REA block, `tokenSaverEnabled` opt-out semantics (events only fire inside the same gates the markers use).

## Step 5 — `src/sse/handlers/chat.js` (wiring) · ~3 LOC

```js
import { appendSaverEvent } from "@/lib/tokenSaver/events.js";
// in the handleChatCore call, next to onPxpipeEvent (~344):
onSaverEvent: appendSaverEvent,
```

## Step 6 — `src/app/api/token-saver/stats/route.js` (new) · ~45 LOC

```js
import { NextResponse } from "next/server";
import { getSaverStats } from "@/lib/tokenSaver/events.js";
import { getPxpipeStats } from "@/lib/pxpipe/events.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  const sp = request.nextUrl.searchParams;
  const timelineDays = clampInt(sp.get("timelineDays"), 30, 1, 365);
  const recentLimit = clampInt(sp.get("recentLimit"), 100, 1, 500);
  const saver = getSaverStats({ timelineDays, recentLimit });
  const px = getPxpipeStats({ timelineDays, recentLimit });
  return NextResponse.json({
    savers: { …saver per-saver totals (selected window handled client-side from `windows`) },
    windows: mergeWindows(saver.windows, px.windows),   // add pxpipe adapter shape per window
    timeline: mergeTimeline(saver.timeline, px.timeline), // bySaver.pxpipe = {tokensSavedEst, compressed, requests}
    recent: [...saver.recent, ...px.recent.map((e) => ({ …e, saver: "pxpipe" }))].sort((a, b) => b.ts - a.ts).slice(0, recentLimit),
    links: { headroomDashboard: "/api/headroom/proxy/dashboard", pxpipePage: "/dashboard/pxpipe" },
  });
}
```
- `clampInt` local helper (no config knob needed — query params with safe defaults; matches `getPxpipeStats` default style).
- PXPIPE adapter: map `emptyTotals` shape (`tokensSavedEst` etc.) — **pxpipe module untouched**.
- Auth: inherited deny-by-default (`dashboardGuard` ~234). No `LOCAL_ONLY` entry (stats are dashboard-readable, not host-spawning).

## Step 7 — `src/app/(dashboard)/dashboard/token-saver/TokenSaverClient.js` (Stats section) · ~220 LOC

- Local `StatsSection` component in the same file (page convention: one client file, hardcoded English).
- State: `stats`, `windowId` (`"today"|"last7d"|"last30d"|"all"`), `timelineSaver` (`"rtk"|"caveman"|"ponytail"|"customPrompt"|"pxpipe"`), `loading`, `error`.
- `load()` → `fetch("/api/token-saver/stats", { headers: { "Cache-Control": "no-store" } })` on mount + Refresh button (PxpipeClient ~73–80 fetch pattern).
- Cards per saver from `stats.windows[windowId]`; labels carry units + honesty markers: RTK `saved bytes (exact)`, injectors `prompt injected (cost)`, PXPIPE `tokens saved (est.)`.
- Timeline: recharts `AreaChart` exactly as `PxpipeClient.js` ~184–186 (same imports/margins; `data={stats.timeline}` mapped to `{date, value}` for `stats.timelineSaver`; y-axis label = unit).
- Recent: `stats.recent.slice(0, 50)` table (time · saver · model · metric).
- Link cards → `stats.links.headroomDashboard` (note: local-auth gated) + `stats.links.pxpipePage`.
- Empty state copy per PxpipeClient ~272 pattern.
- No i18n keys (page is English-hardcoded), no new deps.

## Step 8 — Verification gate (after each step group)

```bash
npx eslint <changed files>                      # repo lint config
cd tests && npx vitest run unit/system-inject.test.js unit/rtk.test.js unit/pxpipe.test.js   # targeted (NOT the hardcoded npm test script)
npm run build                                    # from repo root — project verify command
```
Manual smoke (phase 1+2 complete): start server → enable RTK+caveman → one `/v1/chat/completions` call with a tool_result-heavy body → `tail ~/.9router/token-saver/events.jsonl` → open Token Saver page → Stats section renders numbers → `⚙` log line still prints as before.

---

## LOC summary

| Step | File | LOC |
|---|---|---|
| 1 | `open-sse/rtk/systemInject.js` | ~25 |
| 2 | `open-sse/rtk/caveman.js` + `ponytail.js` | ~4 |
| 3 | `src/lib/tokenSaver/events.js` (new) | ~140 |
| 4 | `open-sse/handlers/chatCore.js` | ~30 |
| 5 | `src/sse/handlers/chat.js` | ~3 |
| 6 | `src/app/api/token-saver/stats/route.js` (new) | ~45 |
| 7 | `TokenSaverClient.js` StatsSection | ~220 |
| 9 | tests (see 04) | ~180 |
| **Total (prod code)** | | **~470** |

Phase 1 = steps 1–5 (+8 partial) · Phase 2 = steps 6–8 · Phase 3 (optional, not estimated here): baseline-heuristic query in stats route + "baseline estimate" row in UI + optional REA saver events.
