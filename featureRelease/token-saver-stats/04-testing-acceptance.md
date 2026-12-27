# 04 — Testing & Acceptance

## 1. Test strategy

Anchored on **existing** test files (suite is not all-green on a plain checkout — ~938 pass / ~64 fail per `CLAUDE.md`; judge regressions per-file, `tests/__baseline__/known-fails.txt` is the reference). Run vitest from `tests/` with `npx vitest run <file>` — **never** the committed `npm test` script (hardcoded Unix `NODE_PATH` workaround).

### 1.1 New — `tests/unit/token-saver-events.test.js` (~120 LOC)

Store module (`src/lib/tokenSaver/events.js`), tmp `DATA_DIR` (point `DATA_DIR`/`dataDir` at a temp dir the way existing tests isolate state — follow `pxpipe.test.js` isolation pattern):

- `appendSaverEvent` stamps `ts`, writes one JSONL line, never throws on bad input (`null`, missing `saver`).
- Rotation: file > `MAX_FILE_BYTES` → renamed to `.1`, fresh file continues.
- `readSaverEvents`: skips corrupt lines; `saver` filter; `sinceMs` filter; ts-sorted; `limit` = last N.
- `getSaverStats` windows: seed events with controlled `ts` (today / yesterday / 8d ago / 40d ago) → assert `all/today/yesterday/last7d/last30d` buckets; timeline day-bucketing (`bySaver.rtk.savedBytes`); `recent` newest-first + cap.
- Per-saver accumulation: rtk `savedBytes/savedPct/hits/filters`; caveman/ponytail `injected` vs `deduped`, `promptChars`, `promptTokensEst`, `levels`; customPrompt `pairs`.
- Unit honesty: rtk totals never mix into token fields (assert field separation).

### 1.2 Extend — `tests/unit/system-inject.test.js` (~40 LOC)

Existing body-mutation cases must pass **unchanged** (return value is additive). New cases:

- Applied path → `{ injected: true, promptChars: <prompt.length> }` for each format branch: OpenAI `instructions` string, Chat `messages[]`, Responses `input[]`, Claude `system` string + array (incl. the `CLAUDE_SYSTEM_PROMPT` identity-first splice), Gemini `parts`, Kiro `conversationState`.
- Dedupe path (prompt already present as SEP segment / whole string / block) → `{ injected: false, reason: "deduped" }` and body untouched.
- No-target path (string `input`, empty body) → `reason: "noop"`.
- Fail-open: frozen body (`Object.freeze`) → no throw, `injected: false`.
- `injectCaveman`/`injectPonytail` propagate the status object.

### 1.3 New — chatCore emission test (~30 LOC, pattern: `tests/unit/headroom-chat-core.test.js`)

Mock `onSaverEvent` + `onPxpipeEvent`, drive `handleChatCore` with a tool-result-heavy body:

- RTK enabled + hits → one `saver:"rtk"` event with `bytesBefore > bytesAfter`, `filters` array.
- RTK disabled / no hits → no rtk event.
- Caveman/ponytail enabled → event with `level`, `injected:true`, `promptChars > 0`; second call on already-injected body (dedupe) → `injected:false`.
- Custom prompt enabled → event with `promptChars`/`pairs`; `tokenSaverEnabled=false` (header `off`) → **no events at all** (opt-out respected).
- `onSaverEvent` throwing → request flow unaffected (fail-open assertion).
- Regression: `xf`/`⚙` marker behavior unchanged (existing assertions if the harness covers them).

### 1.4 Regression set (run, expect no new red)

```bash
cd tests
npx vitest run unit/system-inject.test.js unit/token-saver-events.test.js \
  unit/rtk.test.js unit/rtk-cursor-pretranslate.test.js unit/pxpipe.test.js \
  unit/headroom-chat-core.test.js
```
Plus repo gates:
```bash
npx eslint <every changed file>          # from repo root
npm run build                            # project verify command (CLAUDE.md)
```

### 1.5 Manual verification (phase 2 done)

1. `npm run build && PORT=20127 npm run start` (or dev).
2. Dashboard → Token Saver → enable RTK + Caveman.
3. `curl` one `/v1/chat/completions` with a large `tool_result` (any configured provider).
4. `tail -1 ~/.9router/token-saver/events.jsonl` → rtk + caveman lines with sane numbers.
5. Token Saver page → Stats section: requests=1, saved bytes > 0, timeline shows today's bucket, recent lists both events.
6. `curl -b <auth cookie> localhost:20127/api/token-saver/stats` → 200 JSON; **without** cookie → 401 (deny-by-default intact).
7. `⚙` log line in server log still prints (`RTK:N · CAVEMAN:level`).
8. Headroom + PXPIPE link cards navigate correctly.

## 2. Acceptance criteria

**Phase 1 (collect + persist)**
- [x] AC1: Every request with RTK hits emits exactly one rtk event with exact byte deltas.
- [x] AC2: Caveman/ponytail/custom injections emit per attempt with `injected` true/false and `promptChars`.
- [x] AC3: `tokenSaverEnabled=false` (header `off`) emits nothing. **Holds for RTK, Caveman and Ponytail. Custom Prompt is not gated by this header (existing behaviour), so it still emits.**
- [x] AC4: A throwing/misbehaving `onSaverEvent` or store never affects the request (fail-open proven by test).
- [x] AC5: `tests/unit/system-inject.test.js` existing cases green; new return-contract cases green.
- [x] AC6: `⚙` log line and all `xf` markers byte-identical to before.
- [x] AC7: Events land in `DATA_DIR/token-saver/events.jsonl`, rotate at 5 MB, corrupt lines tolerated.

**Phase 2 (API + UI)**
- [x] AC8: `GET /api/token-saver/stats` returns the §5 envelope; unauthenticated → 401.
- [x] AC9: PXPIPE numbers in the response match `/api/pxpipe/stats` (adapter correctness). **Window totals only; daily buckets are local here and UTC there.**
- [x] AC10: Stats section renders per-saver cards + window tabs + timeline + recent; units labeled (bytes / est. tokens / cost).
- [x] AC11: No unit mixing in any displayed total (rtk bytes never summed with est. tokens).
- [ ] AC12: Headroom/PXPIPE link cards work; Headroom link respects its LOCAL_ONLY gate. **Link targets checked and the PXPIPE page returns 200. Opening the Headroom dashboard through the link was not tested.**
- [x] AC13: `npx eslint` clean on all changed files; `npm run build` succeeds; regression set (§1.4) shows no new failures vs baseline. **Build passes and no new test failures. `TokenSaverClient.js` keeps 3 lint errors that predate this work.**

**Phase 3 (optional, only if approved)**
- [ ] AC14: Class-2 baseline row labeled "baseline estimate", computed from `usageHistory.completionTokens` joined against enabled-windows from events; never presented as exact.

## 3. Risks & mitigations

| Risk | Mitigation |
|---|---|
| `injectSystemPrompt` return change breaks a caller that relied on `undefined` | All current callers ignore the return (verified: chatCore ~307/313 call bare; `system-prompt-strip` path unaffected); existing test file green = proof. |
| `customPrompt.js` boolean→object flip would invert `if (…)` truthiness | **Decision: do not touch `customPrompt.js`** (design §4.3); chars computed in chatCore where they already exist for the `⚙` marker. |
| Retry double-counting inflates request counts | Documented (design §2 rule); matches pxpipe behavior; dedupe by `connectionId+ts` deferred until it hurts. |
| JSONL growth / read cost at scale | 5 MB rotation + one `.1` generation (pxpipe-proven); `getSaverStats` full-read acceptable at that scale (design §7.5); SQLite repo = documented upgrade path. |
| Stats path throws into request flow | Every emission wrapped `try/catch` (pxpipe precedent ~342); store append is fire-and-forget `appendFile` with empty callback; AC4 test proves it. |
| UI misleads with mixed units | Per-saver native units + honesty labels (AC10/AC11); no cross-saver "total saved" number anywhere. |
| New API route accidentally public | `dashboardGuard` deny-by-default covers `/api/*` (~234); AC8 test asserts 401 without cookie. |
| Windows path issues | `path.join(DATA_DIR, …)` only; `DATA_DIR` resolution already cross-platform (`src/lib/db/paths.js` pattern). |

## 4. Rollback

Feature is purely additive: new module + new route + additive return values + one UI section. Revert the three commits → savers behave exactly as before (return values ignored by any old caller); `events.jsonl` becomes inert (delete manually if desired). No migration, no schema change, no config surface to clean up.

## 5. Verification results (2026-12-27)

- **Full suite vs unmodified HEAD:** 71 failures before and after, same tests. Passing went from 5425 to 5455; one route test was added after that run and passes.
- **Production build:** passes.
- **End to end** (isolated instance, temp `DATA_DIR`, mock upstream, one request with a 6 KB build log):
  - Four events written: RTK 6205 to 47 bytes, Caveman 1834 chars, Ponytail 1566 chars, Custom Prompt 8 chars.
  - Log line intact: `⚙ RTK:1 · CAVEMAN:full · PONYTAIL:full · CUSTOMPROMPT:8c`.
  - API returned 401 without login, 200 with login.
  - Browser showed the cards, chart and recent events with those numbers.
- **Bugs found and fixed while verifying:**
  - Timeline days were labelled one day early in timezones east of UTC.
  - Without query params the API returned 1 day and 1 event instead of 30 and 100.
  - A failed stats request was treated as data; the page now shows an error.
- **Not tested:** real provider traffic, and PXPIPE events from a real PXPIPE run (covered with a fixture only).
