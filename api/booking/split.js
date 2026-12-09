// GET /api/booking/split?from=YYYY-MM-DD&to=YYYY-MM-DD&homes=<id>,<id>...
// SPLIT1 (owner request 2026-12-09): "split your stay" suggestions (lib/split-search.js) among the listed homes (the page sends the
// homes that fit the party). Read-only; no prices (the page quotes each part), no reservations, no notes. Always no-store.
// Output: { ok, from, to, nights, checkedAt, pairs:[{ first:{listingId,from,to,nights}, second:{...} }], incomplete:[listingId...] }

import { getHostawayEnvStatus } from "../../lib/hostaway.js";
import { resolvePublicCatalog, isPublicCatalogId } from "../../lib/public-catalog.js";
import { fetchCalendarDays } from "../../lib/hostaway-calendar.js";
import { applyPublicCors, withDeadline, todayInTimeZone } from "../../lib/public-api.js";
import { parseSplitRequest, findSplitPairs } from "../../lib/split-search.js";

const CONCURRENCY = 6;
const OVERALL_DEADLINE_MS = 25000;
function q(v) { return Array.isArray(v) ? v[0] : v; }

export async function buildSplitBody(ids, req, { fetchDays = fetchCalendarDays, concurrency = CONCURRENCY } = {}) {
  const calendars = new Map();
  const incomplete = [];
  let next = 0, checkedAt = 0;
  async function worker() {
    while (next < ids.length) {
      const id = ids[next++];
      try {
        const got = await fetchDays({ listingId: id, from: req.from, to: req.to });
        if (!got || !got.ok) { incomplete.push(id); continue; }
        checkedAt = Math.max(checkedAt, got.fetchedAt || 0);
        calendars.set(id, got.days);
      } catch { incomplete.push(id); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  const ordered = new Map(ids.filter((id) => calendars.has(id)).map((id) => [id, calendars.get(id)]));
  const order = new Map(ids.map((id, i) => [id, i]));
  incomplete.sort((a, b) => order.get(a) - order.get(b));
  return { ok: true, from: req.from, to: req.to, nights: req.nights, checkedAt: new Date(checkedAt || Date.now()).toISOString(),
    pairs: findSplitPairs({ calendars: ordered, from: req.from, to: req.to }), incomplete };
}

export default async function handler(req, res) {
  const corsAllowed = applyPublicCors(req, res);
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.status(corsAllowed ? 204 : 403).end(); return; }
  if (req.method !== "GET") { res.setHeader("Allow", "GET, OPTIONS"); res.status(405).json({ ok: false, error: "METHOD_NOT_ALLOWED" }); return; }
  const parsed = parseSplitRequest({ from: q(req.query?.from), to: q(req.query?.to), homes: q(req.query?.homes), today: todayInTimeZone() });
  if (!parsed.ok) { res.status(400).json(parsed); return; }
  const env = getHostawayEnvStatus();
  if (!env.ok) { console.error("[booking/split] hostaway env missing", { missing: env.missing }); res.status(503).json({ ok: false, error: "SPLIT_UNAVAILABLE" }); return; }
  const catalog = resolvePublicCatalog();
  const ids = parsed.homes.filter((id) => isPublicCatalogId(id, catalog));
  if (ids.length < 2) { res.status(200).json({ ok: true, from: parsed.from, to: parsed.to, nights: parsed.nights, checkedAt: new Date().toISOString(), pairs: [], incomplete: [] }); return; }
  try {
    const body = await withDeadline(buildSplitBody(ids, parsed), OVERALL_DEADLINE_MS, "split");
    if (body.incomplete.length === ids.length) { res.status(502).json({ ok: false, error: "SPLIT_UNAVAILABLE" }); return; }
    res.status(200).json(body);
  } catch (err) {
    console.error("[booking/split] failed", { code: err?.code || err?.name || "UNKNOWN" });
    res.status(502).json({ ok: false, error: "SPLIT_UNAVAILABLE" });
  }
}
