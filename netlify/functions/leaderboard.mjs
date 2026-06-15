import { getStore } from "@netlify/blobs";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });

// Day key as YYYYMMDD. Daily scores are keyed by the player's local day so the
// board matches the date-seeded block sequence; we accept ±1 day around UTC to
// cover every timezone without letting clients write to arbitrary keys.
function utcDayKey(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}
function validDay(day) {
  return [utcDayKey(-1), utcDayKey(0), utcDayKey(1)].includes(day);
}

const MAX_SCORE = 1000;
const BOARD_SIZE = 100;
const RETURN_SIZE = 50;

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const store = getStore("leaderboard");

  if (req.method === "GET") {
    const url = new URL(req.url);
    const mode = url.searchParams.get("mode") === "daily" ? "daily" : "endless";
    let key = "alltime";
    if (mode === "daily") {
      const day = Math.floor(Number(url.searchParams.get("day")));
      if (!validDay(day)) return json({ error: "bad day" }, 400);
      key = `daily-${day}`;
    }
    const list = (await store.get(key, { type: "json" })) || [];
    return json({ scores: list.slice(0, RETURN_SIZE) });
  }

  if (req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }

    const name = String(body.name || "")
      .toUpperCase()
      .replace(/[^A-Z0-9 \-']/g, "")
      .trim()
      .slice(0, 12);
    const score = Math.floor(Number(body.score));
    const mode = body.mode === "daily" ? "daily" : "endless";
    if (!name) return json({ error: "bad name" }, 400);
    if (!Number.isFinite(score) || score < 1 || score > MAX_SCORE) return json({ error: "bad score" }, 400);

    let key = "alltime";
    if (mode === "daily") {
      const day = Math.floor(Number(body.day));
      if (!validDay(day)) return json({ error: "bad day" }, 400);
      key = `daily-${day}`;
    }

    // Read-modify-write with optimistic concurrency: only commit if the stored
    // version hasn't changed since we read it, otherwise re-read and retry.
    // Without this, simultaneous players clobber each other's scores.
    let trimmed, rank;
    for (let attempt = 0; attempt < 6; attempt++) {
      const { data, etag } = await store.getWithMetadata(key, { type: "json" });
      const list = data || [];
      const existing = list.find((e) => e.name === name);
      if (existing) {
        if (score > existing.score) { existing.score = score; existing.ts = Date.now(); }
      } else {
        list.push({ name, score, ts: Date.now() });
      }
      list.sort((a, b) => b.score - a.score || a.ts - b.ts);
      trimmed = list.slice(0, BOARD_SIZE);

      // etag is null when the key doesn't exist yet — guard that case too
      const opts = etag ? { onlyIfMatch: etag } : { onlyIfNew: true };
      const res = await store.setJSON(key, trimmed, opts);
      if (res.modified) {
        rank = trimmed.findIndex((e) => e.name === name) + 1;
        return json({ rank: rank || null, scores: trimmed.slice(0, RETURN_SIZE) });
      }
      // Conflict: someone wrote between our read and write — loop and retry
    }
    return json({ error: "busy, try again" }, 503);
  }

  return json({ error: "method not allowed" }, 405);
};

export const config = { path: "/api/leaderboard" };
