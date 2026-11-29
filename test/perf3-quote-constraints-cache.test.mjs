// PERF3: listing constraints are reused for a few minutes; the calendar is read fresh on every quote.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePublicCatalog } from "../lib/public-catalog.js";

process.env.HOSTAWAY_ACCOUNT_ID = "fake"; process.env.HOSTAWAY_CLIENT_SECRET = "fake";
let listingGets = 0, calendarGets = 0, listingStatus = 200;
globalThis.fetch = async (url) => {
  const u = String(url), j = (s, b) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
  if (u.endsWith("/accessTokens")) return j(200, { token_type: "Bearer", expires_in: 3600, access_token: "fake-token" });
  if (/\/calendar/.test(u)) { calendarGets += 1; return j(500, { status: "fail" }); }
  const m = u.match(/\/listings\/(\d+)/);
  if (m) { listingGets += 1; return listingStatus === 200 ? j(200, { status: "success", result: { id: Number(m[1]), personCapacity: 4, minNights: 1, maxNights: 365, currencyCode: "USD" } }) : j(listingStatus, { status: "fail" }); }
  return j(404, {});
};
const mk = () => { const r = { headers: {}, statusCode: null, body: undefined }; r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.end = () => r; return r; };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
let n = 0;
const fresh = async () => (await import(`../api/booking/quote.js?perf3=${++n}`)).default;
const call = async (h, id) => { const res = mk(); await h({ method: "GET", headers: {}, query: { id: String(id), from: day(40), to: day(43), guests: "2" } }, res); return res; };

test("PERF3 a good constraints answer is fetched once; the calendar is read on every quote", async () => {
  const id = resolvePublicCatalog().ids[0]; const h = await fresh();
  listingGets = 0; calendarGets = 0; listingStatus = 200;
  for (let i = 0; i < 3; i++) { const r = await call(h, id); assert.equal(r.statusCode, 502); assert.equal(r.body.error, "AVAILABILITY_UNAVAILABLE"); assert.equal(r.headers["cache-control"], "no-store"); }
  assert.equal(listingGets, 1); assert.ok(calendarGets >= 3);
});

test("PERF3 a failed constraints answer is never kept", async () => {
  const id = resolvePublicCatalog().ids[0]; const h = await fresh();
  listingGets = 0; listingStatus = 500;
  for (let i = 0; i < 2; i++) { const r = await call(h, id); assert.equal(r.statusCode, 502); assert.equal(r.body.error, "LISTING_UNAVAILABLE"); }
  assert.ok(listingGets >= 2);
  listingStatus = 200;
});
