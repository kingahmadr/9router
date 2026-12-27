import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// DATA_DIR is read at module load — point it at a temp dir before importing.
// Pin a zone east of UTC so day-label regressions show up on UTC CI too.
process.env.TZ = "Asia/Jakarta";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ts-stats-"));
process.env.DATA_DIR = TMP;

const { appendSaverEvent, readSaverEvents, getSaverStats, SAVERS } =
  await import("../../src/lib/tokenSaver/events.js");

const DIR = path.join(TMP, "token-saver");
const EVENTS_FILE = path.join(DIR, "events.jsonl");
const ROTATED_FILE = path.join(DIR, "events.jsonl.1");
const DAY_MS = 24 * 60 * 60 * 1000;

const startOfToday = () => {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
};

// Write JSONL lines directly (the file format is the contract; appendSaverEvent
// always stamps Date.now(), window tests need controlled ts).
const writeLines = (events) => {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(EVENTS_FILE, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
};

beforeEach(() => {
  fs.rmSync(EVENTS_FILE, { force: true });
  fs.rmSync(ROTATED_FILE, { force: true });
});

describe("appendSaverEvent", () => {
  it("stamps ts and writes one JSONL line", async () => {
    appendSaverEvent({ saver: "rtk", model: "m", bytesBefore: 100, bytesAfter: 40, hits: 1, filters: ["grep"] });
    await new Promise((r) => setTimeout(r, 50)); // appendFile is fire-and-forget
    const events = readSaverEvents();
    expect(events).toHaveLength(1);
    expect(events[0].saver).toBe("rtk");
    expect(events[0].ts).toBeGreaterThan(0);
    expect(events[0].bytesBefore).toBe(100);
  });

  it("never throws on bad input", () => {
    expect(() => appendSaverEvent(null)).not.toThrow();
    expect(() => appendSaverEvent({})).not.toThrow();
    expect(() => appendSaverEvent({ saver: 42 })).not.toThrow(); // saver must be truthy; 42 passes but is harmless
    expect(readSaverEvents().every((e) => e.saver)).toBe(true);
  });
});

describe("readSaverEvents", () => {
  it("skips corrupt lines and filters by saver/limit", () => {
    writeLines([
      { ts: 1, saver: "rtk", hits: 1 },
      { ts: 2, saver: "caveman", injected: true },
    ]);
    fs.appendFileSync(EVENTS_FILE, "not-json\n{broken\n");
    expect(readSaverEvents()).toHaveLength(2);
    expect(readSaverEvents({ saver: "caveman" })).toHaveLength(1);
    expect(readSaverEvents({ limit: 1 })[0].ts).toBe(2); // ascending sort, limit = last N
  });

  it("sinceMs filters older events", () => {
    writeLines([
      { ts: Date.now() - 2 * DAY_MS, saver: "rtk", hits: 1 },
      { ts: Date.now(), saver: "rtk", hits: 1 },
    ]);
    expect(readSaverEvents({ sinceMs: Date.now() - DAY_MS })).toHaveLength(1);
  });
});

describe("getSaverStats windows", () => {
  it("buckets events into all/today/yesterday/last7d/last30d", () => {
    const sot = startOfToday();
    writeLines([
      { ts: Date.now(), saver: "rtk", bytesBefore: 1000, bytesAfter: 400, hits: 2, filters: ["grep", "grep"] },
      { ts: sot - 12 * 60 * 60 * 1000, saver: "rtk", bytesBefore: 500, bytesAfter: 300, hits: 1, filters: ["ls"] }, // yesterday
      { ts: sot - 8 * DAY_MS, saver: "rtk", bytesBefore: 100, bytesAfter: 90, hits: 1, filters: ["tree"] }, // 8d ago
      { ts: sot - 40 * DAY_MS, saver: "caveman", injected: true, level: "lite", promptChars: 800 }, // 40d ago
    ]);
    const { windows } = getSaverStats();
    expect(windows.all.rtk.requests).toBe(3);
    expect(windows.today.rtk.requests).toBe(1);
    expect(windows.yesterday.rtk.requests).toBe(1);
    expect(windows.last7d.rtk.requests).toBe(2); // today + yesterday; 8d ago outside cutoff
    expect(windows.last30d.rtk.requests).toBe(3); // today + yesterday + 8d ago
    expect(windows.all.caveman.requests).toBe(1);
    expect(windows.last30d.caveman.requests).toBe(0);
  });

  it("rtk totals: exact bytes, savedPct, hits, filter counts", () => {
    writeLines([
      { ts: Date.now(), saver: "rtk", bytesBefore: 1000, bytesAfter: 400, hits: 2, filters: ["grep", "ls"] },
      { ts: Date.now(), saver: "rtk", bytesBefore: 500, bytesAfter: 500, hits: 0 }, // no compression → not applied
    ]);
    const t = getSaverStats().windows.all.rtk;
    expect(t.requests).toBe(2);
    expect(t.applied).toBe(1);
    expect(t.bytesBefore).toBe(1000);
    expect(t.bytesAfter).toBe(400);
    expect(t.savedBytes).toBe(600);
    expect(t.savedPct).toBe(60);
    expect(t.hits).toBe(2);
    expect(t.filters).toEqual({ grep: 1, ls: 1 });
  });

  it("injector totals: injected vs deduped, levels, est. tokens", () => {
    writeLines([
      { ts: Date.now(), saver: "caveman", injected: true, level: "lite", promptChars: 800, promptTokensEst: 200 },
      { ts: Date.now(), saver: "caveman", injected: false, level: "lite", promptChars: 800 },
      { ts: Date.now(), saver: "ponytail", injected: true, level: "full", promptChars: 400 }, // est recomputed
    ]);
    const { windows } = getSaverStats();
    const cav = windows.all.caveman;
    expect(cav.requests).toBe(2);
    expect(cav.injected).toBe(1);
    expect(cav.deduped).toBe(1);
    expect(cav.promptChars).toBe(800);
    expect(cav.promptTokensEst).toBe(200);
    expect(cav.levels).toEqual({ lite: 1 });
    const pony = windows.all.ponytail;
    expect(pony.promptTokensEst).toBe(100); // 400/4 recomputed when absent
  });

  it("customPrompt totals count pairs", () => {
    writeLines([
      { ts: Date.now(), saver: "customPrompt", injected: true, promptChars: 100, pairs: 2 },
      { ts: Date.now(), saver: "customPrompt", injected: false, promptChars: 100, pairs: 0 },
    ]);
    const t = getSaverStats().windows.all.customPrompt;
    expect(t.injected).toBe(1);
    expect(t.deduped).toBe(1);
    expect(t.pairs).toBe(2);
  });

  it("never mixes units across savers", () => {
    writeLines([
      { ts: Date.now(), saver: "rtk", bytesBefore: 1000, bytesAfter: 400, hits: 1, filters: ["grep"] },
      { ts: Date.now(), saver: "caveman", injected: true, level: "lite", promptChars: 800 },
    ]);
    const { windows } = getSaverStats();
    expect(windows.all.caveman.savedBytes).toBeUndefined();
    expect(windows.all.rtk.promptChars).toBeUndefined();
    expect(windows.all.rtk.promptTokensEst).toBeUndefined();
  });
});

describe("getSaverStats timeline + recent", () => {
  it("timeline buckets by day with per-saver native units", () => {
    writeLines([
      { ts: Date.now(), saver: "rtk", bytesBefore: 1000, bytesAfter: 400, hits: 1, filters: ["grep"] },
    ]);
    const { timeline } = getSaverStats({ timelineDays: 7 });
    expect(timeline).toHaveLength(7);
    const today = timeline[timeline.length - 1];
    const n = new Date();
    expect(today.date).toBe([n.getFullYear(), n.getMonth() + 1, n.getDate()].map((v) => String(v).padStart(2, "0")).join("-"));
    expect(today.bySaver.rtk.savedBytes).toBe(600);
    expect(today.bySaver.rtk.requests).toBe(1);
    expect(timeline[0].bySaver.rtk.requests).toBe(0);
  });

  it("recent is newest-first and capped", () => {
    const sot = startOfToday();
    writeLines([
      { ts: sot - 4 * 60 * 60 * 1000, saver: "rtk", hits: 1 },
      { ts: sot - 3 * 60 * 60 * 1000, saver: "caveman", injected: true },
      { ts: sot - 2 * 60 * 60 * 1000, saver: "ponytail", injected: true },
      { ts: sot - 1 * 60 * 60 * 1000, saver: "rtk", hits: 1 },
    ]);
    const { recent } = getSaverStats({ recentLimit: 3 });
    expect(recent).toHaveLength(3);
    expect(recent[0].ts).toBe(Math.max(...recent.map((e) => e.ts))); // newest first
  });

  it("empty store yields zeroed windows for every saver", () => {
    const { windows, timeline, recent } = getSaverStats();
    expect(recent).toHaveLength(0);
    expect(timeline.length).toBeGreaterThan(0);
    for (const saver of SAVERS) {
      expect(windows.all[saver].requests).toBe(0);
      expect(windows.today[saver].requests).toBe(0);
    }
  });
});

describe("rotation", () => {
  it("rotates at 5 MB and keeps one previous generation", async () => {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(EVENTS_FILE, JSON.stringify({ ts: 1, saver: "rtk", hits: 1, pad: "x".repeat(5 * 1024 * 1024) }) + "\n");
    appendSaverEvent({ saver: "rtk", hits: 1, bytesBefore: 10, bytesAfter: 5 });
    await new Promise((r) => setTimeout(r, 50)); // appendFile is fire-and-forget
    expect(fs.existsSync(ROTATED_FILE)).toBe(true);
    const fresh = fs.readFileSync(EVENTS_FILE, "utf8").trim().split("\n");
    expect(fresh).toHaveLength(1); // rotated away; only the new event remains
    expect(JSON.parse(fresh[0]).saver).toBe("rtk");
  });
});

describe("GET /api/token-saver/stats", () => {
  it("defaults to 30 days / 100 events and merges pxpipe by local day", async () => {
    const { GET } = await import("../../src/app/api/token-saver/stats/route.js");
    writeLines([1, 2, 3].map((hits) => ({ ts: Date.now(), saver: "rtk", bytesBefore: 10, bytesAfter: 5, hits })));
    const pxDir = path.join(TMP, "pxpipe");
    fs.mkdirSync(pxDir, { recursive: true });
    fs.writeFileSync(path.join(pxDir, "events.jsonl"),
      JSON.stringify({ ts: startOfToday(), applied: true, tokensBeforeEst: 100, tokensSavedEst: 40 }) + "\n");

    const get = async (qs) => (await GET({ nextUrl: new URL(`http://x/api/token-saver/stats${qs}`) })).json();
    const body = await get("");
    expect(body.timeline).toHaveLength(30);
    expect(body.recent).toHaveLength(4);
    expect(body.windows.today.pxpipe.tokensSavedEst).toBe(40);
    expect(body.timeline.at(-1).bySaver.pxpipe).toEqual({ requests: 1, compressed: 1, tokensSavedEst: 40 });

    const limited = await get("?timelineDays=7&recentLimit=2");
    expect(limited.timeline).toHaveLength(7);
    expect(limited.recent).toHaveLength(2);
  });
});
