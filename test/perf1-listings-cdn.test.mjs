// PERF1: /api/booking/listings?cdn=1 opts a complete answer for an allowlisted origin into the CDN cache; everything else stays no-store.
import { test } from "node:test";
import assert from "node:assert/strict";

const UI_DEV = "https://maravilla-booking-ui-git-dev-joel-goralskis-projects.vercel.app";
process.env.HOSTAWAY_ACCOUNT_ID = "fake"; process.env.HOSTAWAY_CLIENT_SECRET = "fake";
let scenario = "ok";
globalThis.fetch = async (url) => {
  const u = String(url), j = (s, b) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
  if (u.endsWith("/accessTokens")) return j(200, { token_type: "Bearer", expires_in: 3600, access_token: "fake-token" });
  const id = Number(u.match(/\/listings\/(\d+)\?/)[1]);
  if (scenario === "all-500") return j(500, { status: "fail" });
  if (scenario === "one-500" && id === 603566) return j(500, { status: "fail" });
  return j(200, { status: "success", result: { id, name: `L${id}`, personCapacity: 2, bedroomsNumber: 1, bathroomsNumber: 1, city: "Bucerías", currencyCode: "MXN", minNights: 1, maxNights: 365, listingImages: [] } });
};
const mk = () => { const r = { headers: {}, statusCode: null, body: undefined }; r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.end = () => r; return r; };
let n = 0;
const fresh = async () => await import(`../api/booking/listings.js?perf1=${++n}`);
const call = async (handler, { origin, query = {}, method = "GET" } = {}) => { const res = mk(); await handler({ method, headers: origin ? { origin } : {}, query }, res); return res; };

test("PERF1 allowlisted origin + cdn=1: CDN-cacheable on miss and hit, own ACAO, Vary: Origin, never browser-fresh", async () => {
  scenario = "ok"; const m = await fresh();
  for (const expected of ["miss", "hit"]) {
    const r = await call(m.default, { origin: UI_DEV, query: { cdn: "1" } });
    assert.equal(r.statusCode, 200); assert.equal(r.headers["x-listings-cache"], expected);
    assert.equal(r.headers["cache-control"], "public, max-age=0, must-revalidate");
    assert.equal(r.headers["vercel-cdn-cache-control"], m.CDN_CACHE_CONTROL);
    assert.match(m.CDN_CACHE_CONTROL, /^s-maxage=300, stale-while-revalidate=\d+$/);
    assert.equal(r.headers["access-control-allow-origin"], UI_DEV); assert.equal(r.headers.vary, "Origin");
  }
});

test("PERF1 without the parameter, other values, other origins, no origin: unchanged no-store", async () => {
  scenario = "ok"; const m = await fresh();
  for (const req of [{ origin: UI_DEV }, { origin: UI_DEV, query: { cdn: "0" } }, { origin: UI_DEV, query: { cdn: ["1"] } }, { origin: "https://evil.example", query: { cdn: "1" } }, { query: { cdn: "1" } }]) {
    const r = await call(m.default, req);
    assert.equal(r.statusCode, 200); assert.equal(r.headers["cache-control"], "no-store"); assert.equal(r.headers["vercel-cdn-cache-control"], undefined);
  }
});

test("PERF1 partial and failed answers are never CDN-cached", async () => {
  for (const sc of ["one-500", "all-500"]) {
    scenario = sc; const m = await fresh();
    const r = await call(m.default, { origin: UI_DEV, query: { cdn: "1" } });
    assert.equal(r.headers["cache-control"], "no-store", sc); assert.equal(r.headers["vercel-cdn-cache-control"], undefined, sc);
  }
  scenario = "ok";
});
