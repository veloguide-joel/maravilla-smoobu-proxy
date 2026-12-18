// CARE1: the CasaSure property-care request endpoint (lib/care-request.js) and migration 0046.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateCare, noticeMessage, confirmationMessage, createCareRequestHandler, CASASURE_TO } from "../lib/care-request.js";

const good = { kind: "care", name: "Ana Owner", email: "owner@example.com", consent: true, lang: "en", phone: "+52 322 000 0000",
  address: "Cuatro Estaciones, Bucerías", type: "condo", bedrooms: "2", rented: "airbnb", presence: "rarely", services: ["response", "bills"], notes: "Line one\nLine two" };

test("validateCare: accepts a full request and keeps exactly the known values", () => {
  const v = validateCare(good);
  assert.equal(v.ok, true); assert.equal(v.trap, false);
  assert.deepEqual(v.value.services, ["response", "bills"]);
  assert.equal(v.value.notes, "Line one\nLine two");
});
test("validateCare: refuses missing consent, unknown fields or values, bad e-mail, duplicate services", () => {
  for (const b of [{ ...good, consent: false }, { ...good, extra: 1 }, { ...good, kind: "sell" }, { ...good, email: "no" }, { ...good, type: "boat" },
    { ...good, services: ["bills", "bills"] }, { ...good, services: ["spa"] }, { ...good, lang: "fr" }, { ...good, notes: "x".repeat(1501) }]) assert.equal(validateCare(b).ok, false);
});
test("validateCare: the hidden website field marks a trap", () => assert.equal(validateCare({ ...good, website: "spam" }).trap, true));
test("notice: TEST goes to the owners only, LIVE also to CasaSure; reply-to is the visitor", () => {
  const v = validateCare(good).value, cfg = { from: "hola@mail.micasadirect.com", to: "info@micasadirect.com" };
  assert.deepEqual(noticeMessage(v, cfg, false).to, ["info@micasadirect.com"]);
  assert.match(noticeMessage(v, cfg, false).subject, /^\[TEST\]/);
  assert.deepEqual(noticeMessage(v, cfg, true).to, [CASASURE_TO, "info@micasadirect.com"]);
  assert.equal(noticeMessage(v, cfg, true).reply_to, "owner@example.com");
});
test("confirmation: fixed text in the visitor's language; nothing they typed is in it", () => {
  const cfg = { from: "hola@mail.micasadirect.com", to: "info@micasadirect.com" };
  const es = confirmationMessage("owner@example.com", "es", cfg), en = confirmationMessage("owner@example.com", "en", cfg, true);
  assert.match(es.subject, /Recibimos/); assert.match(en.subject, /received/);
  assert.equal(en.bcc[0], "info@maravillanayarit.com"); assert.equal(es.bcc, undefined);
  assert.doesNotMatch(es.text + en.text, /Ana Owner|Cuatro/);
});
test("handler: 404 without settings; 403 from an unknown origin", async () => {
  const res = () => { const r = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } }; return r; };
  let r = res(); await createCareRequestHandler({ env: {} })({ headers: {}, method: "POST" }, r); assert.equal(r.statusCode, 404);
  const env = { BOOKING_DATABASE_URL: "postgres://x", BOOKING_DATABASE_CA_PEM: "pem", MV_RATE_LIMIT_SALT: "s".repeat(40) };
  r = res(); await createCareRequestHandler({ env })({ headers: { origin: "https://evil.example" }, method: "POST" }, r); assert.equal(r.statusCode, 403);
});
test("migration 0046 grants the runtime only the two functions", () => {
  const up = readFileSync(new URL("../db/migrations/0046_care_request.up.sql", import.meta.url), "utf8");
  assert.match(up, /GRANT EXECUTE ON FUNCTION booking\.care_request_add/); assert.match(up, /GRANT EXECUTE ON FUNCTION booking\.care_request_notified/);
  assert.doesNotMatch(up, /GRANT (SELECT|INSERT|UPDATE|DELETE)[^;]*mv_booking_app/);
});
