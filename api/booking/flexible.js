// GET /api/booking/flexible?months=YYYY-MM[,YYYY-MM...]&nights=N[&cdn=1]
// FLEX1 (owner request 2026-12-08): flexible-date search. For every home in the public catalog, the stretches of at least N free
// nights in a row inside the chosen months (lib/flexible-search.js). Read-only; no prices, no reservations, no notes.
//
// Output: { ok, months, nights, checkedAt, homes:[{ listingId, stretches:[{ from, to, nights }] }], incomplete:[listingId...] }
// Only homes with at least one stretch are listed. A home whose calendar could not be read is listed in `incomplete`
// (never as "no availability"). Up to 3 months, 2-30 nights.
// Caching: no-store, except `?cdn=1` from an allowlisted origin with a complete answer: 2 minutes in Vercel's CDN (browsing
// only; the guest's dates are re-checked live by the calendar, quote and checkout).

import { getHostawayEnvStatus } from "../../lib/hostaway.js";
import { resolvePublicCatalog, isPublicCatalogId } from "../../lib/public-catalog.js";
import { fetchCalendarDays } from "../../lib/hostaway-calendar.js";
import { applyPublicCors, withDeadline, todayInTimeZone } from "../../lib/public-api.js";
import { parseFlexRequest, findStretches } from "../../lib/flexible-search.js";

export const FLEX_CONCURRENCY = 6;
const OVERALL_DEADLINE_MS = 25000;
export const FLEX_CDN_CACHE_CONTROL = "s-maxage=120, stale-while-revalidate=600";

function q(v) { return Array.isArray(v) ? v[0] : v; }

export async function buildFlexBody(ids, req, { fetchDays = fetchCalendarDays, concurrency = FLEX_CONCURRENCY } = {}) {
  const homes = [];
  const incomplete = [];
  let next = 0;
  let checkedAt = 0;
  async function worker() {
    while (next < ids.length) {
      const id = ids[next++];
      try {
        const got = await fetchDays({ listingId: id, from: req.from, to: req.to });
        if (!got || !got.ok) { incomplete.push(id); continue; }
        checkedAt = Math.max(checkedAt, got.fetchedAt || 0);
        const stretches = findStretches({ days: got.days, months: req.months, nights: req.nights, earliest: req.earliest });
        if (stretches.length) homes.push({ listingId: id, stretches });
      } catch {
        incomplete.push(id);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  const order = new Map(ids.map((id, i) => [id, i]));
  homes.sort((a, b) => order.get(a.listingId) - order.get(b.listingId));
  incomplete.sort((a, b) => order.get(a) - order.get(b));
  return { ok: true, months: req.months, nights: req.nights, checkedAt: new Date(checkedAt || Date.now()).toISOString(), homes, incomplete };
}

export default async function handler(req, res) {
  const corsAllowed = applyPublicCors(req, res);
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.status(corsAllowed ? 204 : 403).end(); return; }
  if (req.method !== "GET") { res.setHeader("Allow", "GET, OPTIONS"); res.status(405).json({ ok: false, error: "METHOD_NOT_ALLOWED" }); return; }

  const parsed = parseFlexRequest({ months: q(req.query?.months), nights: q(req.query?.nights), today: todayInTimeZone() });
  if (!parsed.ok) { res.status(400).json(parsed); return; }

  const env = getHostawayEnvStatus();
  if (!env.ok) { console.error("[booking/flexible] hostaway env missing", { missing: env.missing }); res.status(503).json({ ok: false, error: "FLEX_UNAVAILABLE" }); return; }

  const catalog = resolvePublicCatalog();
  const ids = catalog.ids.filter((id) => isPublicCatalogId(id, catalog));
  try {
    const body = await withDeadline(buildFlexBody(ids, parsed), OVERALL_DEADLINE_MS, "flexible");
    if (body.incomplete.length === ids.length) { res.status(502).json({ ok: false, error: "FLEX_UNAVAILABLE" }); return; }
    if (body.incomplete.length) console.warn("[booking/flexible] incomplete", { incomplete: body.incomplete.length });
    const cdn = corsAllowed === true && q(req.query?.cdn) === "1";
    if (cdn && !body.incomplete.length) {
      res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
      res.setHeader("Vercel-CDN-Cache-Control", FLEX_CDN_CACHE_CONTROL);
    }
    res.status(200).json(body);
  } catch (err) {
    console.error("[booking/flexible] failed", { code: err?.code || err?.name || "UNKNOWN" });
    res.status(502).json({ ok: false, error: "FLEX_UNAVAILABLE" });
  }
}
