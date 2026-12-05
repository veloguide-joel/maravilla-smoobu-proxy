// GV2: redeeming the $50 gift voucher at checkout (owner rules 2026-12-04/05). Offline: no network, DB or provider.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeFinalPrice, compareFinalPrice, quoteHashFor, VOUCHER_AMOUNT_MINOR, VOUCHER_CODE_RE } from "../lib/checkout/final-price.js";
import { TAX_POLICIES } from "../lib/checkout/tax-policy.js";
import { evaluateStay, addDays } from "../lib/bookability.js";
import { DEFAULT_DIRECT_POLICY } from "../lib/direct-pricing.js";
import { voucherForRequest, VOUCHER_RULES } from "../lib/checkout/intent-api-core.js";
import { voucherOfPrice } from "../lib/booking-db/reservation-worker.js";

const MX = TAX_POLICIES["mx-iva16-ish5-v1"];
const comp = (over = {}) => ({ id: 1, type: "accommodation", name: "baseRate", title: "Base rate", quantity: 1, value: 100, total: 100,
  isIncludedInTotalPrice: 1, isMandatory: 1, isOverriddenByUser: 0, isDeleted: 0, units: 1, ...over });
const payload = (components, totalPrice) => ({ status: "success", result: { totalPrice, originalTotalPrice: 0, components } });
const TODAY = "2026-12-05"; const NOW = Date.UTC(2026, 11, 5, 18, 0, 0);
const REQ = Object.freeze({ listingId: 606998, from: "2026-12-22", to: "2026-12-24", guests: 1 });
function days(from, to) { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push({ date: d, status: "available", isAvailable: 1, minimumStay: 1, maximumStay: 90, closedOnArrival: 0, closedOnDeparture: 0 }); return out; }
const bookability = () => evaluateStay({ listingId: REQ.listingId, listing: { id: REQ.listingId, personCapacity: 2, minNights: 1, maxNights: 90 }, days: days(REQ.from, REQ.to),
  from: REQ.from, to: REQ.to, guests: REQ.guests, today: TODAY, now: NOW, calendarFetchedAt: NOW - 1000 });
// 2 nights at 100.00 + 50.00 cleaning, USD
const PD = payload([comp({ quantity: 2, total: 200 }), comp({ id: 2, type: "fee", name: "cleaningFee", title: "Cleaning fee", value: 50, total: 50 })], 250);
const V = Object.freeze({ code: "HOLA-ABCD-EF23", amountMinor: 5000 });
const run = (over = {}) => computeFinalPrice({ request: REQ, bookability: bookability(), priceDetails: PD, currency: "USD", policy: DEFAULT_DIRECT_POLICY, allowedCurrencies: ["USD"], ...over });

test("V1 the voucher is one more line, after the Book Direct discount and BEFORE tax; lines reconcile; the hash changes", () => {
  const plain = run({ taxPolicy: MX }); const withV = run({ taxPolicy: MX, voucher: V });
  assert.equal(plain.ok, true); assert.equal(withV.ok, true);
  const p = plain.price, q = withV.price;
  assert.equal(q.preTaxTotalMinor, p.preTaxTotalMinor - 5000);
  assert.equal(q.taxMinor, MX.components.reduce((s, c) => s + Math.floor((q.preTaxTotalMinor * c.rateBps + 5000) / 10000), 0));
  assert.equal(q.finalTotalMinor, q.preTaxTotalMinor + q.taxMinor);
  assert.ok(p.finalTotalMinor - q.finalTotalMinor > 5000, "the guest saves the $50 plus the tax on it");
  const line = q.lines.find((l) => l.kind === "gift_voucher");
  assert.deepEqual({ ...line }, { kind: "gift_voucher", code: "HOLA-ABCD-EF23", label: "Gift voucher", amountMinor: -5000 });
  assert.equal(q.lines.reduce((s, l) => s + l.amountMinor, 0), q.finalTotalMinor);
  assert.deepEqual([q.voucherMinor, q.voucherCode, q.charge.amountMinor], [5000, "HOLA-ABCD-EF23", q.finalTotalMinor]);
  assert.notEqual(q.quoteHash, p.quoteHash);
  assert.equal(quoteHashFor(q), q.quoteHash);
  assert.equal(p.voucherMinor, undefined, "no voucher: the price is exactly as before");
});

test("V2 the reservation re-check: same voucher = same price; a different or missing voucher = a different price", () => {
  const a = run({ taxPolicy: MX, voucher: V }).price;
  assert.equal(compareFinalPrice(a, run({ taxPolicy: MX, voucher: voucherOfPrice(a) }).price).same, true);
  assert.equal(compareFinalPrice(a, run({ taxPolicy: MX }).price).same, false);
  assert.equal(compareFinalPrice(a, run({ taxPolicy: MX, voucher: { ...V, code: "HOLA-ZZZZ-ZZZZ" } }).price).same, false);
  assert.equal(voucherOfPrice(run({ taxPolicy: MX }).price), null);
  assert.deepEqual(voucherOfPrice(a), { code: "HOLA-ABCD-EF23", amountMinor: 5000 });
});

test("V3 refusals: malformed voucher, other amounts, non-USD listings, a voucher that would leave less than Stripe's minimum", () => {
  for (const bad of [{ code: "hola-abcd-ef23", amountMinor: 5000 }, { code: "HOLA-ABCD-EF2O", amountMinor: 5000 }, { ...V, amountMinor: 4999 }, { ...V, amountMinor: "5000" }, "HOLA-ABCD-EF23"])
    assert.equal(run({ voucher: bad }).error, "VOUCHER_INVALID", JSON.stringify(bad));
  const small = payload([comp({ quantity: 2, value: 25, total: 50 })], 50);
  assert.equal(run({ voucher: V, priceDetails: small }).error, "VOUCHER_EXCEEDS_PRICE");
  assert.equal(VOUCHER_AMOUNT_MINOR, 5000);
  assert.match("HOLA-7KQM-X3PD", VOUCHER_CODE_RE);
});

test("V4 the stay rules: 2 nights minimum; check-in by 2027-12-31; feature switch; code normalised", () => {
  const ON = { env: { MV_GIFT_REDEEM: "enabled" }, now: NOW };
  const req = (from, nights) => ({ listingId: 1, from, to: addDays(from, nights), guests: 2, nights });
  assert.deepEqual(VOUCHER_RULES, { firstBookingDay: "2026-12-05", lastCheckIn: "2027-12-31", minNights: 2 });
  assert.deepEqual(voucherForRequest(ON, undefined, req("2027-03-01", 1)), { ok: true, voucher: null }, "no code: nothing to check");
  assert.deepEqual(voucherForRequest(ON, " hola-abcd-ef23 ", req("2027-03-01", 2)), { ok: true, voucher: { code: "HOLA-ABCD-EF23", amountMinor: 5000 } });
  assert.deepEqual(voucherForRequest(ON, "HOLA-ABCD-EF23", req("2027-12-31", 3)).ok, true, "check-in ON the last day is fine");
  assert.equal(voucherForRequest(ON, "HOLA-ABCD-EF23", req("2027-03-01", 1)).code, "VOUCHER_MIN_NIGHTS");
  assert.equal(voucherForRequest(ON, "HOLA-ABCD-EF23", req("2028-01-01", 3)).code, "VOUCHER_STAY_TOO_LATE");
  assert.equal(voucherForRequest(ON, "NOPE", req("2027-03-01", 3)).code, "VOUCHER_NOT_FOUND");
  assert.equal(voucherForRequest({ env: {}, now: NOW }, "HOLA-ABCD-EF23", req("2027-03-01", 3)).code, "VOUCHER_NOT_ACCEPTED");
  assert.equal(voucherForRequest({ ...ON, now: Date.UTC(2026, 11, 4, 18) }, "HOLA-ABCD-EF23", req("2027-03-01", 3)).code, "VOUCHER_NOT_YET_VALID");
});

test("V5 migration 0040: functions only; runtime gets hold + lock; holder-dead covers ended-unpaid states only (a used voucher is non-refundable)", () => {
  const up = readFileSync(new URL("../db/migrations/0040_gift_voucher_redemption.up.sql", import.meta.url), "utf8");
  const down = readFileSync(new URL("../db/migrations/0040_gift_voucher_redemption.down.sql", import.meta.url), "utf8");
  assert.doesNotMatch(up, /CREATE TABLE|ALTER TABLE|DROP /);
  assert.match(up, /GRANT EXECUTE ON FUNCTION booking\.gift_voucher_hold\(text, uuid\), booking\.gift_voucher_lock\(uuid\) TO mv_booking_app;/);
  for (const s of ["'validation_failed'", "'expired'", "'payment_failed'", "'payment_expired'", "'authorization_released'", "'cancelled'", "FOR UPDATE"])
    assert.ok(up.includes(s), s);
  assert.match(up, /state IN \('created', 'price_confirmed', 'details_collected'\)/);
  assert.ok(!/refund_status|external_refund_attestations/.test(up), "a refunded cancellation must not free a used voucher");
  for (const f of ["gift_voucher_lock(uuid)", "gift_voucher_hold(text, uuid)", "gift_voucher_holder_dead(uuid)"]) assert.ok(down.includes(`DROP FUNCTION booking.${f};`), f);
});

test("V6 migration 0041: the stored price learns the voucher (generated column + arithmetic + tax pre-total + voucher shape); down refuses once used", () => {
  const up = readFileSync(new URL("../db/migrations/0041_gift_voucher_price.up.sql", import.meta.url), "utf8");
  const down = readFileSync(new URL("../db/migrations/0041_gift_voucher_price.down.sql", import.meta.url), "utf8");
  assert.match(up, /ADD COLUMN voucher_minor bigint GENERATED ALWAYS AS \(COALESCE\(\(price_snapshot ->> 'voucherMinor'\)::bigint, 0\)\) STORED/);
  assert.ok(up.includes("standard_total_minor - discount_minor - voucher_minor + tax_minor = final_total_minor"));
  assert.ok(up.includes("(price_snapshot ->> 'preTaxTotalMinor')::bigint = standard_total_minor - discount_minor - voucher_minor"));
  assert.match(up, /voucher_minor = 0\s+OR \(voucher_minor = 5000 AND currency = 'USD'/);
  assert.doesNotMatch(up, /UPDATE |DELETE |INSERT /);
  assert.match(down, /MIGRATION_0041_DOWN_REFUSED/);
  assert.match(down, /DROP COLUMN voucher_minor;/);
  // the price module and the database agree: final = standard - discount - voucher + tax; preTax = standard - discount - voucher
  const q = run({ taxPolicy: MX, voucher: V }).price;
  assert.equal(q.standardTotalMinor - q.discountMinor - q.voucherMinor + q.taxMinor, q.finalTotalMinor);
  assert.equal(q.preTaxTotalMinor, q.standardTotalMinor - q.discountMinor - q.voucherMinor);
});
