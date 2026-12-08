// FLEX1: flexible-date search (lib/flexible-search.js, api/booking/flexible.js).
import test from "node:test";
import assert from "node:assert/strict";
import { parseFlexRequest, findStretches, monthRange } from "../lib/flexible-search.js";
import { buildFlexBody } from "../api/booking/flexible.js";
import { addDays } from "../lib/bookability.js";

// A calendar for from..to where `booked` nights are closed; extra per-day overrides allowed.
function cal(from, to, booked = [], over = {}) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const b = booked.includes(d);
    out.push({ date: d, status: b ? "reserved" : "available", isAvailable: b ? 0 : 1, minimumStay: 2, maximumStay: 90, closedOnArrival: 0, closedOnDeparture: 0, ...(over[d] || {}) });
  }
  return out;
}
const range = (a, b) => { const r = []; for (let d = a; d <= b; d = addDays(d, 1)) r.push(d); return r; };
const TODAY = "2026-12-08";

test("parse: months, nights, window, limits", () => {
  const p = parseFlexRequest({ months: "2027-02,2027-01", nights: "4", today: TODAY });
  assert.equal(p.ok, true);
  assert.deepEqual(p.months, ["2027-01", "2027-02"]);
  assert.equal(p.from, "2027-01-01");
  assert.equal(p.to, "2027-03-01");
  assert.equal(parseFlexRequest({ months: "2026-12", nights: "4", today: TODAY }).from, "2026-12-09"); // no same-day arrival
  assert.equal(parseFlexRequest({ months: "2027-01,2027-02,2027-03,2027-04", nights: "4", today: TODAY }).error, "INVALID_MONTHS");
  assert.equal(parseFlexRequest({ months: "2027-13", nights: "4", today: TODAY }).error, "INVALID_MONTHS");
  assert.equal(parseFlexRequest({ months: "2027-01", nights: "1", today: TODAY }).error, "INVALID_NIGHTS");
  assert.equal(parseFlexRequest({ months: "2027-01", nights: "31", today: TODAY }).error, "INVALID_NIGHTS");
  assert.equal(parseFlexRequest({ months: "2026-11", nights: "4", today: TODAY }).error, "MONTHS_IN_PAST");
  assert.equal(parseFlexRequest({ months: "2029-01", nights: "4", today: TODAY }).error, "MONTHS_TOO_FAR");
  assert.deepEqual(monthRange("2028-02"), { first: "2028-02-01", last: "2028-02-29" });
});

test("Villa D case: free Jan 5-12, booked from Jan 13 -> stretch Jan 5 -> 13 (check-out on the booked day)", () => {
  const booked = [...range("2027-01-01", "2027-01-04"), ...range("2027-01-13", "2027-01-31"), "2027-02-01"];
  const days = cal("2027-01-01", "2027-02-01", booked);
  assert.deepEqual(findStretches({ days, months: ["2027-01"], nights: 4, earliest: "2026-12-09" }), [{ from: "2027-01-05", to: "2027-01-13", nights: 8 }]);
  assert.deepEqual(findStretches({ days, months: ["2027-01"], nights: 8, earliest: "2026-12-09" }), [{ from: "2027-01-05", to: "2027-01-13", nights: 8 }]);
  assert.deepEqual(findStretches({ days, months: ["2027-01"], nights: 9, earliest: "2026-12-09" }), []); // "at least" N
});

test("several stretches; too-short gaps are left out; runs join across chosen months", () => {
  const booked = ["2027-01-04", "2027-01-07", "2027-01-20"];
  const days = cal("2027-01-01", "2027-03-01", booked);
  const s = findStretches({ days, months: ["2027-01", "2027-02"], nights: 4, earliest: "2026-12-09" });
  assert.deepEqual(s, [
    { from: "2027-01-08", to: "2027-01-20", nights: 12 },
    { from: "2027-01-21", to: "2027-03-01", nights: 39 }   // Jan 21 .. Feb 28, check-out Mar 1
  ]);
  // Jan 1-3 (3 nights) and Jan 5-6 (2 nights) are too short for 4
});

test("non-adjacent months do not join; nights outside the chosen months are ignored", () => {
  const days = cal("2027-01-01", "2027-03-31", []);
  const s = findStretches({ days, months: ["2027-01", "2027-03"], nights: 4, earliest: "2026-12-09" });
  assert.deepEqual(s, [{ from: "2027-01-01", to: "2027-02-01", nights: 31 }, { from: "2027-03-01", to: "2027-04-01", nights: 31 }]);
});

test("minimum stay of the arrival night and closed arrival/departure days are respected", () => {
  // free Jan 10-14 (5 nights); Jan 10 needs 7 nights, Jan 11 is closed to arrival, Jan 12 needs 2 -> stay Jan 12 -> 15 (3 nights)
  const booked = [...range("2027-01-01", "2027-01-09"), ...range("2027-01-15", "2027-01-31")];
  const days = cal("2027-01-01", "2027-02-01", booked, { "2027-01-10": { minimumStay: 7 }, "2027-01-11": { closedOnArrival: 1 } });
  assert.deepEqual(findStretches({ days, months: ["2027-01"], nights: 3, earliest: "2026-12-09" }), [{ from: "2027-01-12", to: "2027-01-15", nights: 3 }]);
  assert.deepEqual(findStretches({ days, months: ["2027-01"], nights: 4, earliest: "2026-12-09" }), []);
  // check-out day closed to departure steps back one day
  const days2 = cal("2027-01-01", "2027-02-01", booked, { "2027-01-15": { closedOnDeparture: 1 } });
  assert.deepEqual(findStretches({ days: days2, months: ["2027-01"], nights: 3, earliest: "2026-12-09" }), [{ from: "2027-01-10", to: "2027-01-14", nights: 4 }]);
});

test("missing or unreadable days count as not free; no arrival before the earliest day", () => {
  const days = cal("2026-12-01", "2027-01-01", []).filter((d) => d.date !== "2026-12-20");
  const s = findStretches({ days, months: ["2026-12"], nights: 4, earliest: "2026-12-09" });
  assert.deepEqual(s, [{ from: "2026-12-09", to: "2026-12-20", nights: 11 }, { from: "2026-12-21", to: "2027-01-01", nights: 11 }]);
  assert.deepEqual(findStretches({ days: [], months: ["2027-01"], nights: 2, earliest: "2026-12-09" }), []);
});

test("buildFlexBody: only homes with stretches, failed calendars reported as incomplete, catalog order kept", async () => {
  const req = parseFlexRequest({ months: "2027-01", nights: "4", today: TODAY });
  const free = cal(req.from, req.to, []);
  const full = cal(req.from, req.to, range("2027-01-01", "2027-01-31"));
  const fetchDays = async ({ listingId }) => {
    if (listingId === 3) return { ok: false, error: "UPSTREAM_STATUS" };
    if (listingId === 4) throw new Error("boom");
    return { ok: true, days: listingId === 2 ? full : free, fetchedAt: Date.UTC(2026, 11, 8) };
  };
  const body = await buildFlexBody([5, 1, 2, 3, 4], req, { fetchDays, concurrency: 3 });
  assert.equal(body.ok, true);
  assert.deepEqual(body.homes.map((h) => h.listingId), [5, 1]);
  assert.deepEqual(body.homes[0].stretches, [{ from: "2027-01-01", to: "2027-02-01", nights: 31 }]);
  assert.deepEqual(body.incomplete, [3, 4]);
  assert.deepEqual(Object.keys(body), ["ok", "months", "nights", "checkedAt", "homes", "incomplete"]);
});
