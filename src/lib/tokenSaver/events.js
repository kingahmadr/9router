import fs from "fs";
import path from "path";
import { DATA_DIR } from "@/lib/dataDir.js";

// Token-saver stats events: one JSONL line per request per saver action.
// Mirrors src/lib/pxpipe/events.js (append-only, rotation, fire-and-forget,
// corrupt-line tolerance). Units are per-saver native: RTK = exact bytes,
// injectors = injection cost (chars + est. tokens). Never mix units.

const SAVER_DIR = path.join(DATA_DIR, "token-saver");
const EVENTS_FILE = path.join(SAVER_DIR, "events.jsonl");
const ROTATED_FILE = path.join(SAVER_DIR, "events.jsonl.1");
const MAX_FILE_BYTES = 5 * 1024 * 1024; // rotate, keep one previous generation
const DAY_MS = 24 * 60 * 60 * 1000;
const EST_CHARS_PER_TOKEN = 4; // same convention as rtk/pxpipe.js

export const SAVERS = ["rtk", "caveman", "ponytail", "customPrompt"];

export function appendSaverEvent(event) {
  try {
    if (!event || typeof event !== "object" || !event.saver) return;
    fs.mkdirSync(SAVER_DIR, { recursive: true });
    try {
      if (fs.existsSync(EVENTS_FILE) && fs.statSync(EVENTS_FILE).size > MAX_FILE_BYTES) {
        fs.renameSync(EVENTS_FILE, ROTATED_FILE); // best-effort; drop if rename fails
      }
    } catch (_) {}
    const line = JSON.stringify({ ts: Date.now(), ...event });
    fs.appendFile(EVENTS_FILE, line + "\n", () => {}); // fire-and-forget; stats must not break requests
  } catch (_) {}
}

export function readSaverEvents({ sinceMs = null, limit = null, saver = null } = {}) {
  const events = [];
  for (const file of [ROTATED_FILE, EVENTS_FILE]) {
    try {
      if (!fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (!ev || typeof ev !== "object" || !ev.saver) continue;
          if (saver && ev.saver !== saver) continue;
          if (sinceMs && (ev.ts || 0) < sinceMs) continue;
          events.push(ev);
        } catch (_) { /* corrupt line — skip */ }
      }
    } catch (_) {}
  }
  events.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return limit ? events.slice(-limit) : events;
}

function emptyTotals(saver) {
  if (saver === "rtk") {
    return { requests: 0, applied: 0, bytesBefore: 0, bytesAfter: 0, savedBytes: 0, savedPct: 0, hits: 0, filters: {} };
  }
  if (saver === "customPrompt") {
    return { requests: 0, injected: 0, deduped: 0, promptChars: 0, promptTokensEst: 0, pairs: 0 };
  }
  // caveman / ponytail
  return { requests: 0, injected: 0, deduped: 0, promptChars: 0, promptTokensEst: 0, levels: {} };
}

function accumulate(totals, ev) {
  totals.requests += 1;
  if (ev.saver === "rtk") {
    const before = Number(ev.bytesBefore) || 0;
    const after = Number(ev.bytesAfter) || 0;
    const hits = Number(ev.hits) || 0;
    if (!hits) return; // no compression → not an applied event
    totals.applied += 1;
    totals.bytesBefore += before;
    totals.bytesAfter += after;
    totals.hits += hits;
    for (const f of Array.isArray(ev.filters) ? ev.filters : []) {
      if (typeof f === "string" && f) totals.filters[f] = (totals.filters[f] || 0) + 1;
    }
    return;
  }
  if (ev.injected) {
    totals.injected += 1;
    const chars = Number(ev.promptChars) || 0;
    totals.promptChars += chars;
    totals.promptTokensEst += Number(ev.promptTokensEst) || Math.round(chars / EST_CHARS_PER_TOKEN);
    if (ev.saver === "customPrompt") {
      totals.pairs += Number(ev.pairs) || 0;
    } else {
      const level = typeof ev.level === "string" && ev.level ? ev.level : "unknown";
      totals.levels[level] = (totals.levels[level] || 0) + 1;
    }
  } else {
    totals.deduped += 1;
  }
}

function finalize(totals, saver) {
  if (saver === "rtk" && totals.bytesBefore > 0) {
    totals.savedBytes = Math.max(0, totals.bytesBefore - totals.bytesAfter);
    totals.savedPct = Math.round((totals.savedBytes / totals.bytesBefore) * 1000) / 10;
  }
  return totals;
}

function windowsFor(events) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const windows = {
    all: {}, today: {}, yesterday: {}, last7d: {}, last30d: {},
  };
  for (const saver of SAVERS) {
    windows.all[saver] = emptyTotals(saver);
    windows.today[saver] = emptyTotals(saver);
    windows.yesterday[saver] = emptyTotals(saver);
    windows.last7d[saver] = emptyTotals(saver);
    windows.last30d[saver] = emptyTotals(saver);
  }
  const cutoff7 = startOfToday - 6 * DAY_MS;
  const cutoff30 = startOfToday - 29 * DAY_MS;
  for (const ev of events) {
    const saver = SAVERS.includes(ev.saver) ? ev.saver : null;
    if (!saver) continue;
    const ts = ev.ts || 0;
    accumulate(windows.all[saver], ev);
    if (ts >= startOfToday) accumulate(windows.today[saver], ev);
    else if (ts >= startOfToday - DAY_MS) accumulate(windows.yesterday[saver], ev);
    if (ts >= cutoff7) accumulate(windows.last7d[saver], ev);
    if (ts >= cutoff30) accumulate(windows.last30d[saver], ev);
  }
  for (const key of Object.keys(windows)) {
    for (const saver of SAVERS) finalize(windows[key][saver], saver);
  }
  return windows;
}

// Local calendar day, matching the local-midnight windows above. toISOString()
// would label local midnight as the previous day anywhere east of UTC.
export function localDay(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function lastLocalDays(days) {
  const now = new Date();
  return Array.from({ length: days }, (_, i) =>
    localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1 - i))));
}

export function getSaverStats({ timelineDays = 30, recentLimit = 100 } = {}) {
  const days = Math.max(1, Math.min(365, Number(timelineDays) || 30));
  const events = readSaverEvents();
  const windows = windowsFor(events);

  // Daily timeline, per-saver native units (same accumulate/finalize as windows).
  const byDay = new Map(lastLocalDays(days).map((date) => [
    date, Object.fromEntries(SAVERS.map((saver) => [saver, emptyTotals(saver)])),
  ]));
  for (const ev of events) {
    const totals = byDay.get(localDay(ev.ts))?.[ev.saver];
    if (totals) accumulate(totals, ev);
  }
  const timeline = [...byDay].map(([date, bySaver]) => {
    for (const saver of SAVERS) finalize(bySaver[saver], saver);
    return { date, bySaver };
  });

  return { windows, timeline, recent: events.slice(-recentLimit).reverse() };
}
