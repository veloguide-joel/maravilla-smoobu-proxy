// FLEX1 (owner request 2026-12-08): flexible-date search. "Which homes have at least N free nights in a row in January
// (and/or February, March)?" Pure helpers; api/booking/flexible.js fetches the calendars.
//
// Semantics match lib/bookability.js: a stay F..T occupies nights F..T-1 (departure-exclusive). A night is free only when
// nightIsOpen() says so. A stretch is a maximal run of free nights that lie inside the chosen months (and after the earliest
// allowed arrival). The check-out day may fall on a booked night or in the next month ("check-out only" days).
// A stretch is reported only when a real stay of at least N nights fits in it: some arrival night that is not closed to
// arrival, with enough nights left to meet both N and that night's minimum stay, and a check-out day not closed to departure.
// Nothing here is a price or a booking promise: the guest still picks dates and the normal quote/checkout rules decide.

import { addDays, nightsBetween, nightIsOpen, parseISODate } from "./bookability.js";

export const FLEX_LIMITS = Object.freeze({ maxMonths: 3, minNights: 2, maxNights: 30, monthsAhead: 18 });
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const flag = (v) => v === 1 || v === true;
const posOrNull = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

/** "2027-01" -> { first:"2027-01-01", last:"2027-01-31" } or null */
export function monthRange(ym) {
  const m = typeof ym === "string" ? MONTH_RE.exec(ym) : null;
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]);
  const first = `${m[1]}-${m[2]}-01`;
  const last = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
  return { first, last };
}

/**
 * parseFlexRequest({ months, nights, today }) -> { ok:true, months:[...sorted unique], nights, from, to, earliest }
 *   | { ok:false, error }
 * months: "2027-01,2027-02" (string) ; nights: "4" ; today: "YYYY-MM-DD" (property time zone).
 * from..to is the calendar window to fetch (inclusive), to = day after the last chosen night (for its departure flag).
 */
export function parseFlexRequest({ months, nights, today }) {
  const t = parseISODate(today);
  if (!t) return { ok: false, error: "INVALID_INPUT" };
  const list = typeof months === "string" ? [...new Set(months.split(",").map((s) => s.trim()).filter(Boolean))].sort() : [];
  if (!list.length || list.length > FLEX_LIMITS.maxMonths) return { ok: false, error: "INVALID_MONTHS", maxMonths: FLEX_LIMITS.maxMonths };
  const ranges = list.map(monthRange);
  if (ranges.some((r) => !r)) return { ok: false, error: "INVALID_MONTHS", expected: "YYYY-MM" };
  const n = typeof nights === "string" && /^\d{1,2}$/.test(nights) ? Number(nights) : NaN;
  if (!(n >= FLEX_LIMITS.minNights && n <= FLEX_LIMITS.maxNights)) return { ok: false, error: "INVALID_NIGHTS", min: FLEX_LIMITS.minNights, max: FLEX_LIMITS.maxNights };
  const earliest = addDays(t, 1); // DEFAULT_POLICY.minLeadDays: no same-day arrival
  if (ranges[ranges.length - 1].last < earliest) return { ok: false, error: "MONTHS_IN_PAST" };
  const horizon = monthRange(t.slice(0, 7)).first;
  const limit = addDays(horizon, 31 * FLEX_LIMITS.monthsAhead);
  if (ranges[ranges.length - 1].first > limit) return { ok: false, error: "MONTHS_TOO_FAR", monthsAhead: FLEX_LIMITS.monthsAhead };
  const from = ranges[0].first < earliest ? earliest : ranges[0].first;
  const to = addDays(ranges[ranges.length - 1].last, 1);
  return { ok: true, months: list, nights: n, from, to, earliest };
}

/**
 * findStretches({ days, months, nights, earliest }) -> [{ from, to, nights }]
 * days: sanitized Hostaway calendar days covering the window (plus the day after the last chosen night).
 * Missing or unreadable days count as not free (fail closed).
 */
export function findStretches({ days, months, nights, earliest }) {
  const byDate = new Map();
  for (const d of Array.isArray(days) ? days : []) {
    const date = d && parseISODate(d.date);
    if (date && !byDate.has(date)) byDate.set(date, d);
  }
  const chosen = [];
  for (const ym of months) {
    const r = monthRange(ym);
    if (!r) continue;
    for (let d = r.first; d <= r.last; d = addDays(d, 1)) if (d >= earliest) chosen.push(d);
  }
  chosen.sort();
  // maximal runs of free nights over consecutive chosen dates
  const runs = [];
  let cur = null;
  for (const d of chosen) {
    const free = nightIsOpen(byDate.get(d));
    if (free && cur && addDays(cur.last, 1) === d) cur.last = d;
    else if (free) { cur = { first: d, last: d }; runs.push(cur); }
    else cur = null;
  }
  const out = [];
  for (const run of runs) {
    const stay = bestStay(run, byDate, nights);
    if (stay) out.push(stay);
  }
  return out;
}

// The widest stay of >= nights inside a run that the calendar rules allow, or null.
function bestStay(run, byDate, nights) {
  // latest allowed check-out: the day after the run, stepping back past days closed to departure
  for (let out = addDays(run.last, 1); out > run.first; out = addDays(out, -1)) {
    const outDay = byDate.get(out);
    if (outDay && flag(outDay.closedOnDeparture)) continue;
    if (!outDay && out !== addDays(run.last, 1)) continue; // the day after a run may be missing only at the window edge
    for (let a = run.first; a < out; a = addDays(a, 1)) {
      const day = byDate.get(a);
      if (!day || flag(day.closedOnArrival)) continue;
      const len = nightsBetween(a, out);
      const max = posOrNull(day.maximumStay);
      if (len >= Math.max(nights, posOrNull(day.minimumStay) ?? 1) && (max === null || nights <= max)) {
        return { from: a, to: out, nights: len };
      }
    }
    return null; // a shorter check-out only shrinks the stay further
  }
  return null;
}
