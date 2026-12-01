// direct-v2 (owner decision 2026-11-30): the Book Direct discount is taken from the listing-channel price
// (PMS price + channel markup), per home. direct-v1 behaviour must be untouched.
import test from "node:test";
import assert from "node:assert/strict";
import { computeDirectPricing, validatePolicy, DEFAULT_DIRECT_POLICY, DIRECT_POLICY_VERSION_REFERENCE } from "../lib/direct-pricing.js";
import { readDirectPolicyFromEnv, readDirectPolicyForListing, LISTING_DIRECT_SETTINGS, listingDirectSetting } from "../lib/direct-policy.js";
import { buildDirectEstimate, DIRECT_PUBLIC_KEYS, DIRECT_PUBLIC_KEYS_REFERENCE } from "../lib/direct-public.js";
import { computeFinalPrice, compareFinalPrice } from "../lib/checkout/final-price.js";
import { TAX_POLICIES, taxMinorFor } from "../lib/checkout/tax-policy.js";

const comp = (type, name, total) => ({ type, name, total, isIncludedInTotalPrice: 1 });
const pd = (total, ...components) => ({ status: "success", result: { totalPrice: total, components } });
const TWO_NIGHTS = pd(550, comp("accommodation", "baseRate", 500), comp("fee", "cleaningFee", 50));
const WEEK = pd(1292.5, comp("accommodation", "baseRate", 1750), comp("discount", "weeklyDiscount", -507.5), comp("fee", "cleaningFee", 50));
const v2 = (rateBps, markupBps = 2000) => Object.freeze({ ...DEFAULT_DIRECT_POLICY, version: DIRECT_POLICY_VERSION_REFERENCE, rateBps, markupBps });
const TAX = TAX_POLICIES["mx-iva16-ish5-v1"];   // 16% + 5%, each rounded on the pre-tax direct total

test("V2-1 the owner's example: 250/night home, 20% channel markup, 15% off the channel price", () => {
  const r = computeDirectPricing({ priceDetails: TWO_NIGHTS, currency: "USD", policy: v2(1500), mode: "checkout" });
  assert.equal(r.ok, true);
  assert.equal(r.pmsTotalMinor, 55000);
  assert.equal(r.markupMinor, 10000);            // 500 -> 600
  assert.equal(r.eligibleMinor, 60000);          // channel accommodation
  assert.equal(r.standardMinor, 65000);          // channel price incl. the fee
  assert.equal(r.discountMinor, 9000);           // 15% of 600; the fee is never discounted
  assert.equal(r.directTotalMinor, 56000);       // 510 + 50
  assert.equal(r.classified.reduce((s, c) => s + c.minor, 0), r.standardMinor);
});

test("V2-2 weekly discount first, then markup, then the direct discount; 20% homes", () => {
  const r = computeDirectPricing({ priceDetails: WEEK, currency: "USD", policy: v2(2000), mode: "checkout" });
  assert.equal(r.markupMinor, 24850);            // 20% of 1242.50
  assert.equal(r.eligibleMinor, 149100);
  assert.equal(r.discountMinor, 29820);          // 20% of 1491.00
  assert.equal(r.directTotalMinor, 129250 + 24850 - 29820);
});

test("V2-3 stored arithmetic still holds: discount <= eligible <= standard and direct = standard - discount", () => {
  for (const rate of [0, 1, 1500, 2000, 5000]) for (const markup of [1, 2000, 10000]) for (const p of [TWO_NIGHTS, WEEK]) {
    const r = computeDirectPricing({ priceDetails: p, currency: "USD", policy: v2(rate, markup), mode: "checkout" });
    assert.equal(r.ok, true);
    assert.ok(r.discountMinor <= r.eligibleMinor && r.eligibleMinor <= r.standardMinor);
    assert.equal(r.directTotalMinor, r.standardMinor - r.discountMinor);
    assert.equal(r.standardMinor, r.pmsTotalMinor + r.markupMinor);
  }
});

test("V2-4 policy validation: v1 refuses a markup, v2 requires one in range", () => {
  assert.equal(validatePolicy({ ...DEFAULT_DIRECT_POLICY, markupBps: 2000 }).ok, false);
  assert.equal(validatePolicy({ ...DEFAULT_DIRECT_POLICY, markupBps: 0 }).ok, true);
  assert.equal(validatePolicy(v2(1500)).ok, true);
  for (const bad of [0, -1, 10001, 1.5, "2000", undefined]) assert.equal(validatePolicy({ ...v2(1500), markupBps: bad }).ok, false);
  assert.equal(validatePolicy({ ...v2(1500), version: "direct-v3" }).ok, false);
});

test("V2-5 direct-v1 is byte-for-byte what it was: no new keys, same numbers", () => {
  const r = computeDirectPricing({ priceDetails: TWO_NIGHTS, currency: "USD", policy: DEFAULT_DIRECT_POLICY, mode: "checkout" });
  assert.deepEqual([r.standardMinor, r.eligibleMinor, r.discountMinor, r.directTotalMinor], [55000, 50000, 5000, 50000]);
  for (const k of ["markupBps", "markupMinor", "pmsTotalMinor"]) assert.equal(k in r, false);
});

test("V2-6 environment: the markup variable switches to v2; absent or 0 stays v1; invalid fails closed", () => {
  assert.equal(readDirectPolicyFromEnv({}).policy.version, "direct-v1");
  assert.equal(readDirectPolicyFromEnv({ DIRECT_REFERENCE_MARKUP_BPS: "0" }).policy.version, "direct-v1");
  const p = readDirectPolicyFromEnv({ DIRECT_DISCOUNT_BPS: "1500", DIRECT_REFERENCE_MARKUP_BPS: "2000" });
  assert.deepEqual([p.ok, p.policy.version, p.policy.rateBps, p.policy.markupBps], [true, "direct-v2", 1500, 2000]);
  for (const bad of ["x", "-1", "10001", "20.5"]) assert.equal(readDirectPolicyFromEnv({ DIRECT_REFERENCE_MARKUP_BPS: bad }).ok, false);
});

test("V2-7 per-home settings: 28 homes, 20% markup, six at 20% and the rest at 15%; other listings keep the default", () => {
  assert.equal(LISTING_DIRECT_SETTINGS.size, 29);                                                    // 28 homes + the pilot TEST listing
  assert.equal(listingDirectSetting(606998).rateBps, 1500);
  const higher = [...LISTING_DIRECT_SETTINGS].filter(([, s]) => s.rateBps === 2000).map(([id]) => id).sort();
  assert.deepEqual(higher, [628374, 628383, 628384, 628385, 628388, 628389]);
  for (const [, s] of LISTING_DIRECT_SETTINGS) { assert.equal(s.markupBps, 2000); assert.equal(s.discountFees, true); assert.ok(s.rateBps === 1500 || s.rateBps === 2000); }
  const home = readDirectPolicyForListing({ DIRECT_DISCOUNT_BPS: "1000" }, 628372);
  assert.deepEqual([home.source, home.policy.version, home.policy.rateBps, home.policy.markupBps, home.policy.discountFees], ["listing", "direct-v2", 1500, 2000, true]);
  const other = readDirectPolicyForListing({}, 603564);
  assert.deepEqual([other.source, other.policy.version, other.policy.rateBps], ["default", "direct-v1", 1000]);
  assert.equal(listingDirectSetting("628372"), null);
  assert.equal(readDirectPolicyForListing({ DIRECT_DISCOUNT_BPS: "bad" }, 603564).ok, false);
});

test("V2-8 public estimate: channel total, saving on the whole of it (fee included) for a home; unchanged shape for other listings", () => {
  const d = buildDirectEstimate({ priceDetails: TWO_NIGHTS, currency: "USD", standardTotal: 550, env: {}, listingId: 628372 });
  assert.deepEqual(Object.keys(d).sort(), [...DIRECT_PUBLIC_KEYS_REFERENCE].filter((k) => k !== "reason").sort());
  assert.deepEqual([d.status, d.referenceChannel, d.markupBps, d.rateBps, d.standardTotal, d.eligibleAccommodation, d.discount, d.fees, d.feesInDiscount, d.estimatedTotal],
    ["estimated", "airbnb", 2000, 1500, 650, 650, 97.5, 0, 50, 552.5]);
  assert.equal(d.estimatedTotal, d.standardTotal * 0.85);                                       // exactly 15% off the channel total
  const o = buildDirectEstimate({ priceDetails: TWO_NIGHTS, currency: "USD", standardTotal: 550, env: {}, listingId: 603564 });
  assert.deepEqual(Object.keys(o).sort(), [...DIRECT_PUBLIC_KEYS].filter((k) => k !== "reason").sort());
  assert.deepEqual([o.standardTotal, o.discount, o.estimatedTotal], [550, 50, 500]);
  // the route's PMS total must still agree with the module's
  assert.equal(buildDirectEstimate({ priceDetails: TWO_NIGHTS, currency: "USD", standardTotal: 650, env: {}, listingId: 628372 }).status, "estimate_unavailable");
});

test("V2-9 final price: lines reconcile, tax on the direct total, and a worker reproduces it from the stored rate and markup", () => {
  const request = { listingId: 628372, from: "2027-09-06", to: "2027-09-13", guests: 2 };
  const args = { request, bookability: { bookable: true, stay: request }, priceDetails: WEEK, currency: "USD", allowedCurrencies: ["USD"], taxPolicy: TAX };
  const a = computeFinalPrice({ ...args, policy: readDirectPolicyForListing({}, 628372).policy });
  assert.equal(a.ok, true);
  const p = a.price;
  assert.deepEqual([p.policyVersion, p.rateBps, p.markupBps, p.markupMinor, p.pmsTotalMinor], ["direct-v2", 1500, 2000, 24850, 129250]);
  assert.equal(p.standardTotalMinor, 154100);
  assert.deepEqual([p.eligibleMinor, p.feesInDiscountMinor, p.discountFees], [154100, 5000, true]);   // the fee is inside the discounted base
  assert.equal(p.discountMinor, 23115);                                                              // 15% of 1,541.00
  assert.equal(p.preTaxTotalMinor, 130985);
  assert.equal(p.taxMinor, taxMinorFor(130985, 1600) + taxMinorFor(130985, 500));
  assert.equal(p.finalTotalMinor, p.standardTotalMinor - p.discountMinor + p.taxMinor);          // the database's price_arithmetic rule
  assert.equal(p.lines.reduce((s, l) => s + l.amountMinor, 0), p.finalTotalMinor);
  assert.ok(p.lines.some((l) => l.kind === "direct_discount" && l.label === "Book Direct discount (15% off the Airbnb total)" && l.amountMinor === -23115));
  assert.ok(p.lines.some((l) => l.kind === "fee" && l.amountMinor === 5000));
  const worker = computeFinalPrice({ ...args, policy: readDirectPolicyFromEnv({ DIRECT_DISCOUNT_BPS: String(p.rateBps), DIRECT_REFERENCE_MARKUP_BPS: String(p.markupBps), DIRECT_DISCOUNT_FEES: p.discountFees ? "1" : "0" }).policy });
  assert.deepEqual(compareFinalPrice(p, worker.price), { same: true, changes: [] });
  // forgetting that fees were discounted is a different price
  const noFees = computeFinalPrice({ ...args, policy: readDirectPolicyFromEnv({ DIRECT_DISCOUNT_BPS: "1500", DIRECT_REFERENCE_MARKUP_BPS: "2000" }).policy });
  assert.equal(compareFinalPrice(p, noFees.price).same, false);
  // a different markup or rate is a different price, and the comparison says so
  const drift = computeFinalPrice({ ...args, policy: readDirectPolicyFromEnv({ DIRECT_DISCOUNT_BPS: "1500", DIRECT_REFERENCE_MARKUP_BPS: "1800", DIRECT_DISCOUNT_FEES: "1" }).policy });
  assert.equal(compareFinalPrice(p, drift.price).same, false);
  const old = computeFinalPrice({ ...args, policy: readDirectPolicyFromEnv({ DIRECT_DISCOUNT_BPS: "1500" }).policy });
  assert.ok(compareFinalPrice(p, old.price).changes.includes("markupBps"));
});

test("V2-10 fees inside the discount: only direct-v2 may, the flag is strict, and the saving is exactly the rate on the whole total", () => {
  assert.equal(validatePolicy({ ...DEFAULT_DIRECT_POLICY, discountFees: true }).ok, false);              // direct-v1 never
  assert.equal(validatePolicy({ ...v2(1500), discountFees: true }).ok, true);
  assert.equal(validatePolicy({ ...v2(1500), discountFees: "yes" }).ok, false);
  assert.equal(validatePolicy({ ...v2(1500), discountFees: true, discountTaxes: true }).ok, false);
  const fee55 = pd(555, comp("accommodation", "baseRate", 500), comp("fee", "cleaningFee", 55));
  for (const rate of [1500, 2000]) {
    const r = computeDirectPricing({ priceDetails: fee55, currency: "USD", policy: { ...v2(rate), discountFees: true }, mode: "checkout" });
    assert.deepEqual([r.standardMinor, r.eligibleMinor, r.feesInDiscountMinor, r.markupMinor], [65500, 65500, 5500, 10000]);   // markup on accommodation only
    assert.equal(r.discountMinor, 65500 * rate / 10000);
    assert.equal(r.directTotalMinor, 65500 - 65500 * rate / 10000);
  }
  for (const bad of ["2", "true", "yes"]) assert.equal(readDirectPolicyFromEnv({ DIRECT_REFERENCE_MARKUP_BPS: "2000", DIRECT_DISCOUNT_FEES: bad }).ok, false);
  assert.equal(readDirectPolicyFromEnv({ DIRECT_DISCOUNT_FEES: "1" }).ok, false);                        // needs a markup (v2)
  assert.equal(readDirectPolicyFromEnv({ DIRECT_REFERENCE_MARKUP_BPS: "2000", DIRECT_DISCOUNT_FEES: "0" }).policy.discountFees, false);
});
