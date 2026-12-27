import { NextResponse } from "next/server";
import { getSaverStats, localDay } from "@/lib/tokenSaver/events.js";
import { getPxpipeStats, readPxpipeEvents } from "@/lib/pxpipe/events.js";

export const dynamic = "force-dynamic";

// Unified token-saver stats: RTK/Caveman/Ponytail/CustomPrompt events + a
// PXPIPE adapter over its own store. Headroom is linked, not merged (it has
// its own dashboard behind the local-only proxy). Units stay per-saver:
// RTK = exact bytes, injectors = injection cost (chars/est. tokens),
// PXPIPE = estimated tokens. Never summed across savers.

const clampInt = (v, fallback, min, max) => {
  const n = v ? Number(v) : NaN; // absent param is null, and Number(null) is 0
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
};

const pxpipeWindow = (w) => ({
  requests: w?.requests || 0,
  compressed: w?.compressed || 0,
  tokensSavedEst: w?.tokensSavedEst || 0,
  savedPct: w?.savedPct || 0,
  imagesGenerated: w?.imagesGenerated || 0,
  avgCompressionMs: w?.avgCompressionMs || 0,
});

export async function GET(request) {
  const sp = request.nextUrl.searchParams;
  const timelineDays = clampInt(sp.get("timelineDays"), 30, 1, 365);
  const recentLimit = clampInt(sp.get("recentLimit"), 100, 1, 500);

  const saver = getSaverStats({ timelineDays, recentLimit });
  const px = getPxpipeStats({ timelineDays, recentLimit });

  const windows = {};
  for (const key of Object.keys(saver.windows)) {
    windows[key] = { ...saver.windows[key], pxpipe: pxpipeWindow(px.windows?.[key]) };
  }

  // Bucketed here by local day: getPxpipeStats' own timeline uses UTC day keys.
  const timeline = saver.timeline.map((d) => ({
    date: d.date,
    bySaver: { ...d.bySaver, pxpipe: { requests: 0, compressed: 0, tokensSavedEst: 0 } },
  }));
  const byDate = new Map(timeline.map((d) => [d.date, d.bySaver.pxpipe]));
  for (const ev of readPxpipeEvents()) {
    const bucket = byDate.get(localDay(ev.ts));
    if (!bucket) continue;
    bucket.requests += 1;
    if (ev.applied) {
      bucket.compressed += 1;
      bucket.tokensSavedEst += ev.tokensSavedEst || 0;
    }
  }

  const recent = [
    ...saver.recent,
    ...(px.recent || []).map((e) => ({ ...e, saver: "pxpipe" })),
  ].sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, recentLimit);

  return NextResponse.json({
    savers: windows.all,
    windows,
    timeline,
    recent,
    links: {
      headroomDashboard: "/api/headroom/proxy/dashboard",
      pxpipePage: "/dashboard/pxpipe",
    },
  });
}
