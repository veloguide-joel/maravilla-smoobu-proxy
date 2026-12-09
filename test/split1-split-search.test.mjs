// SPLIT1: split-stay suggestions (lib/split-search.js, api/booking/split.js).
import test from "node:test";
import assert from "node:assert/strict";
import { parseSplitRequest, findSplitPairs, stayAllowed } from "../lib/split-search.js";
import { buildSplitBody } from "../api/booking/split.js";
import { addDays } from "../lib/bookability.js";

function cal(from, to, booked = [], over = {}) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const b = booked.includes(d);
    out.push({ date: d, status: b ? "reserved" : "available", isAvailable: b ? 0 : 1, minimumStay: 2, maximumStay: 90, closedOnArrival: 0, closedOnDeparture: 0, ...(over[d] || {}) });
  }
  return out;
}
const range = (a, b) => { const r = []; for (let d = a; d <= b; d = addDays(d, 1)) r.push(d); return r; };
const TODAY = "2026-12-09";

test("parse: dates, nights 2-30, homes list", () => {
  const p = parseSplitRequest({ from: "2027-01-05", to: "2027-01-15", homes: "1,2,2,3", today: TODAY });
  assert.deepEqual([p.ok, p.nights, p.homes], [true, 10, [1, 2, 3]]);
  assert.equal(parseSplitRequest({ from: "2027-01-05", to: "2027-01-06", homes: "1,2", today: TODAY }).error, "INVALID_NIGHTS");
  assert.equal(parseSplitRequest({ from: "2027-01-05", to: "2027-02-15", homes: "1,2", today: TODAY }).error, "INVALID_NIGHTS");
  assert.equal(parseSplitRequest({ from: "2026-12-09", to: "2026-12-15", homes: "1,2", today: TODAY }).error, "DATES_IN_PAST");
  assert.equal(parseSplitRequest({ from: "2027-01-05", to: "2027-01-15", homes: "1,x", today: TODAY }).error, "INVALID_HOMES");
  assert.equal(parseSplitRequest({ from: "bad", to: "2027-01-15", homes: "1", today: TODAY }).error, "INVALID_DATES");
});

test("Jan 5-15: home A free Jan 5-9 (booked from 10), home B free from Jan 10 -> A Jan 5->10 then B Jan 10->15; same home never paired with itself", () => {
  const A = cal("2027-01-05", "2027-01-15", range("2027-01-10", "2027-01-15"));
  const B = cal("2027-01-05", "2027-01-15", range("2027-01-05", "2027-01-09"));
  const pairs = findSplitPairs({ calendars: new Map([[1, A], [2, B]]), from: "2027-01-05", to: "2027-01-15" });
  assert.deepEqual(pairs, [{ first: { listingId: 1, from: "2027-01-05", to: "2027-01-10", nights: 5 }, second: { listingId: 2, from: "2027-01-10", to: "2027-01-15", nights: 5 } }]);
});

test("each part meets its home's own minimum stay; closed arrival / departure respected", () => {
  const A = cal("2027-01-05", "2027-01-15", range("2027-01-10", "2027-01-15"));
  const B = cal("2027-01-05", "2027-01-15", range("2027-01-05", "2027-01-09"), { "2027-01-10": { minimumStay: 7 } });
  assert.deepEqual(findSplitPairs({ calendars: new Map([[1, A], [2, B]]), from: "2027-01-05", to: "2027-01-15" }), []);   // B's part is 5 < 7
  const B2 = cal("2027-01-05", "2027-01-15", range("2027-01-05", "2027-01-09"), { "2027-01-10": { closedOnArrival: 1 } });
  assert.deepEqual(findSplitPairs({ calendars: new Map([[1, A], [2, B2]]), from: "2027-01-05", to: "2027-01-15" }), []);
  const A2 = cal("2027-01-05", "2027-01-15", range("2027-01-10", "2027-01-15"), { "2027-01-10": { closedOnDeparture: 1 } });
  assert.deepEqual(findSplitPairs({ calendars: new Map([[1, A2], [2, B]]), from: "2027-01-05", to: "2027-01-15" }), []);
  const byDate = new Map(A.map((d) => [d.date, d]));
  assert.equal(stayAllowed(byDate, "2027-01-05", "2027-01-06"), false);   // 1 night < minimum 2
  assert.equal(stayAllowed(byDate, "2027-01-05", "2027-01-07"), true);
});

test("two free homes: several switch days, most even split first, capped", () => {
  const A = cal("2027-01-05", "2027-01-15", range("2027-01-12", "2027-01-15"));   // A free Jan 5-11
  const B = cal("2027-01-05", "2027-01-15", range("2027-01-05", "2027-01-07"));   // B free Jan 8-14
  const pairs = findSplitPairs({ calendars: new Map([[1, A], [2, B]]), from: "2027-01-05", to: "2027-01-15" });
  assert.deepEqual(pairs.map((p) => `${p.first.listingId}:${p.first.to}`), ["1:2027-01-10", "1:2027-01-09", "1:2027-01-11", "1:2027-01-08", "1:2027-01-12"]);
});

test("buildSplitBody: failed calendars are incomplete, never 'no availability'", async () => {
  const req = parseSplitRequest({ from: "2027-01-05", to: "2027-01-15", homes: "1,2,3", today: TODAY });
  const A = cal(req.from, req.to, range("2027-01-10", "2027-01-15"));
  const B = cal(req.from, req.to, range("2027-01-05", "2027-01-09"));
  const fetchDays = async ({ listingId }) => (listingId === 3 ? { ok: false } : { ok: true, days: listingId === 1 ? A : B, fetchedAt: Date.UTC(2026, 11, 9) });
  const body = await buildSplitBody([1, 2, 3], req, { fetchDays });
  assert.deepEqual([body.ok, body.pairs.length, body.incomplete], [true, 1, [3]]);
  assert.deepEqual(Object.keys(body), ["ok", "from", "to", "nights", "checkedAt", "pairs", "incomplete"]);
});
