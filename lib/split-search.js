// SPLIT1 (owner request 2026-12-09): "split your stay" — when no single home is free for the guest's dates, suggest two homes back to
// back: home A from the arrival day to the switch day, home B from the switch day to departure. Pure helpers; api/booking/split.js
// fetches the calendars. Owner rules: each part must meet that home's own minimum stay (and the other calendar rules); each part is its
// own booking (own cleaning fee, own checkout); any two homes in Bucerías; shown only when no single home fits (the page decides that).
// Semantics as lib/bookability.js: a stay F..T occupies nights F..T-1; a missing / unreadable day is not free (fail closed).

import { addDays, nightsBetween, nightIsOpen, parseISODate } from "./bookability.js";

export const SPLIT_LIMITS = Object.freeze({ minNights: 2, maxNights: 30, maxHomes: 40, maxPairs: 40, daysAhead: 550 });
const ID_RE = /^[1-9][0-9]{0,15}$/;
const flag = (v) => v === 1 || v === true;
const posOrNull = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

/** parseSplitRequest({ from, to, homes, today }) -> { ok:true, from, to, nights, homes:[id...] } | { ok:false, error } */
export function parseSplitRequest({ from, to, homes, today }) {
  const t = parseISODate(today), f = parseISODate(from), e = parseISODate(to);
  if (!t || !f || !e) return { ok: false, error: "INVALID_DATES" };
  const n = nightsBetween(f, e);
  if (!(n >= SPLIT_LIMITS.minNights && n <= SPLIT_LIMITS.maxNights)) return { ok: false, error: "INVALID_NIGHTS", min: SPLIT_LIMITS.minNights, max: SPLIT_LIMITS.maxNights };
  if (f < addDays(t, 1)) return { ok: false, error: "DATES_IN_PAST" };
  if (f > addDays(t, SPLIT_LIMITS.daysAhead)) return { ok: false, error: "DATES_TOO_FAR" };
  const list = typeof homes === "string" ? [...new Set(homes.split(",").map((s) => s.trim()).filter(Boolean))] : [];
  if (!list.length || list.length > SPLIT_LIMITS.maxHomes || !list.every((x) => ID_RE.test(x))) return { ok: false, error: "INVALID_HOMES", max: SPLIT_LIMITS.maxHomes };
  return { ok: true, from: f, to: e, nights: n, homes: list.map(Number) };
}

/** Does the calendar allow a stay F..T at this home? (free nights, arrival / departure flags, the arrival night's min / max stay) */
export function stayAllowed(byDate, F, T) {
  const len = nightsBetween(F, T);
  if (!(len >= 1)) return false;
  for (let d = F; d < T; d = addDays(d, 1)) if (!nightIsOpen(byDate.get(d))) return false;
  const arr = byDate.get(F);
  if (!arr || flag(arr.closedOnArrival)) return false;
  const out = byDate.get(T);
  if (out && flag(out.closedOnDeparture)) return false;
  const min = posOrNull(arr.minimumStay) ?? 1, max = posOrNull(arr.maximumStay);
  return len >= min && (max === null || len <= max);
}

const indexDays = (days) => {
  const m = new Map();
  for (const d of Array.isArray(days) ? days : []) { const date = d && parseISODate(d.date); if (date && !m.has(date)) m.set(date, d); }
  return m;
};

/**
 * findSplitPairs({ calendars: Map(listingId -> days[]), from, to }) -> [{ first:{listingId,from,to,nights}, second:{...} }]
 * Every (home A, switch day, home B) with A != B where A allows from..switch and B allows switch..to. Most even splits first, then
 * catalog order; at most SPLIT_LIMITS.maxPairs.
 */
export function findSplitPairs({ calendars, from, to }) {
  const ids = [...calendars.keys()];
  const idx = new Map(ids.map((id) => [id, indexDays(calendars.get(id))]));
  const total = nightsBetween(from, to);
  const pairs = [];
  for (let s = addDays(from, 1); s < to; s = addDays(s, 1)) {
    const firsts = ids.filter((id) => stayAllowed(idx.get(id), from, s));
    if (!firsts.length) continue;
    const seconds = ids.filter((id) => stayAllowed(idx.get(id), s, to));
    for (const a of firsts) for (const b of seconds) {
      if (a === b) continue;
      const n1 = nightsBetween(from, s);
      pairs.push({ first: { listingId: a, from, to: s, nights: n1 }, second: { listingId: b, from: s, to, nights: total - n1 }, _r: [Math.abs(2 * n1 - total), ids.indexOf(a), ids.indexOf(b)] });
    }
  }
  pairs.sort((x, y) => x._r[0] - y._r[0] || x._r[1] - y._r[1] || x._r[2] - y._r[2]);
  return pairs.slice(0, SPLIT_LIMITS.maxPairs).map(({ first, second }) => ({ first, second }));
}
