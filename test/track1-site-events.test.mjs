// TRACK1: anonymous "split your stay" events (lib/site-events.js, api/site/event.js, migration 0043).
import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { validateEvent, siteEventsGate, createSiteEventHandler } from "../lib/site-events.js";

const ENV = { BOOKING_DATABASE_URL: "postgres://x", BOOKING_DATABASE_CA_PEM: "pem", MV_RATE_LIMIT_SALT: "s".repeat(40) };
const shown = { event: "split_shown", from: "2027-01-01", to: "2027-01-15", guests: 2, pairs: 4 };
const click = { event: "split_click", from: "2027-01-01", to: "2027-01-15", guests: 2, part: 1, listingId: 628398 };

test("validateEvent: exact shapes only, no personal fields", () => {
  assert.equal(validateEvent(shown).ok, true);
  assert.equal(validateEvent(click).ok, true);
  assert.equal(validateEvent({ ...shown, email: "a@b.co" }).ok, false);
  assert.equal(validateEvent({ ...click, part: 3 }).ok, false);
  assert.equal(validateEvent({ ...shown, to: "2027-01-01" }).ok, false);
  assert.equal(validateEvent({ ...shown, to: "2027-04-01" }).ok, false);
  assert.equal(validateEvent({ ...shown, from: "2027-02-30" }).ok, false);
  assert.equal(validateEvent({ ...shown, event: "other" }).ok, false);
  assert.equal(validateEvent([]).ok, false);
});

test("gate: needs database settings and salt; MV_SITE_EVENTS=off turns it off", () => {
  assert.equal(siteEventsGate(ENV).ok, true);
  assert.equal(siteEventsGate({ ...ENV, MV_SITE_EVENTS: "off" }).ok, false);
  assert.equal(siteEventsGate({ ...ENV, MV_RATE_LIMIT_SALT: "short" }).ok, false);
});

function req(body, headers = {}) {
  const r = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(r, { method: "POST", url: "/api/site/event", headers: { origin: "https://www.micasadirect.com", "content-type": "application/json", ...headers } });
  return r;
}
function res() { const r = { statusCode: 0, headers: {}, body: "", setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } }; return r; }

process.env.BOOKING_UI_ORIGINS = "https://www.micasadirect.com";
test("handler: records ONE event through booking.site_event_record after the rate limits; bad origin / fields refused", async () => {
  const calls = [];
  const pool = { query: async (sql, p) => { calls.push([sql, p]); return { rows: [{ ok: true }] }; } };
  const h = createSiteEventHandler({ env: ENV, deps: { createPool: () => pool, loadPoolLib: async () => ({}) } });
  const r1 = res(); await h(req(click), r1);
  assert.equal(r1.statusCode, 204);
  const rec = calls.find(([s]) => /site_event_record/.test(s));
  assert.deepEqual(rec[1], ["split_click", "2027-01-01", "2027-01-15", 2, null, 1, 628398]);
  const r2 = res(); await h(req(click, { origin: "https://evil.example" }), r2); assert.equal(r2.statusCode, 403);
  const r3 = res(); await h(req({ ...shown, name: "x" }), r3); assert.equal(r3.statusCode, 400);
  const limited = createSiteEventHandler({ env: ENV, deps: { createPool: () => ({ query: async () => ({ rows: [{ ok: false }] }) }), loadPoolLib: async () => ({}) } });
  const r4 = res(); await limited(req(shown), r4); assert.equal(r4.statusCode, 429);
});
