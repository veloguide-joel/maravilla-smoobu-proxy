import { test } from "node:test";
import assert from "node:assert/strict";
import { applyMonthlyFrom28 } from "../lib/monthly-from-28.js";
import { validatePriceDetails } from "../lib/quote-public.js";

const comp = (type, name, total) => ({ type, name, title: name, value: total, total, isIncludedInTotalPrice: 1, isMandatory: 1, isDeleted: 0, isOverriddenByUser: 0 });
const pd = (totalPrice, ...components) => ({ status: "success", result: { totalPrice, components } });
// Live shapes, Vista Victoria #201 2BR (628396), $140/night, weekly 0.91, monthly 0.6, cleaning $55 — 2026-12-14.
const N28 = pd(3622.2, comp("accommodation", "baseRate", 3920), comp("discount", "weeklyDiscount", -352.8), comp("fee", "cleaningFee", 55));
const N29 = pd(3749.6, comp("accommodation", "baseRate", 4060), comp("discount", "weeklyDiscount", -365.4), comp("fee", "cleaningFee", 55));
const N30 = pd(2575, comp("accommodation", "baseRate", 4200), comp("discount", "monthlyDiscount", -1680), comp("fee", "cleaningFee", 55));
const L = { monthlyDiscount: 0.6 };

test("28 nights: weekly line replaced by the monthly discount, total recomputed", () => {
  const r = applyMonthlyFrom28({ priceDetails: N28, nights: 28, listing: L });
  assert.equal(r.applied, true);
  assert.equal(r.priceDetails.result.totalPrice, 2407); // 3920 - 1568 + 55
  const names = r.priceDetails.result.components.map((c) => c.name);
  assert.deepEqual(names, ["baseRate", "monthlyDiscount", "cleaningFee"]);
  assert.equal(r.priceDetails.result.components[1].total, -1568);
  const v = validatePriceDetails(r.priceDetails);
  assert.equal(v.ok, true); assert.equal(v.total, 2407);
  assert.equal(N28.result.totalPrice, 3622.2, "input not mutated");
});

test("29 nights: monthly too", () => {
  const r = applyMonthlyFrom28({ priceDetails: N29, nights: 29, listing: L });
  assert.equal(r.applied, true);
  assert.equal(r.priceDetails.result.totalPrice, 2491); // 4060 * 0.6 + 55
});

test("27 and 30+ nights are left exactly as Hostaway priced them", () => {
  assert.equal(applyMonthlyFrom28({ priceDetails: N28, nights: 27, listing: L }).applied, false);
  const r30 = applyMonthlyFrom28({ priceDetails: N30, nights: 30, listing: L });
  assert.equal(r30.applied, false); assert.equal(r30.priceDetails, N30);
});

test("no monthly discount on the listing, or a tax line, or a string multiplier", () => {
  assert.equal(applyMonthlyFrom28({ priceDetails: N28, nights: 28, listing: { monthlyDiscount: null } }).reason, "NO_MONTHLY_DISCOUNT");
  assert.equal(applyMonthlyFrom28({ priceDetails: N28, nights: 28, listing: { monthlyDiscount: 1 } }).reason, "NO_MONTHLY_DISCOUNT");
  const taxed = pd(3722.2, ...N28.result.components, comp("tax", "vat", 100));
  assert.equal(applyMonthlyFrom28({ priceDetails: taxed, nights: 28, listing: L }).reason, "TAX_PRESENT");
  assert.equal(applyMonthlyFrom28({ priceDetails: N28, nights: 28, listing: { monthlyDiscount: "0.6" } }).applied, true);
});

test("no weekly line: monthly line is added after accommodation", () => {
  const plain = pd(3975, comp("accommodation", "baseRate", 3920), comp("fee", "cleaningFee", 55));
  const r = applyMonthlyFrom28({ priceDetails: plain, nights: 28, listing: L });
  assert.deepEqual(r.priceDetails.result.components.map((c) => c.name), ["baseRate", "monthlyDiscount", "cleaningFee"]);
  assert.equal(r.priceDetails.result.totalPrice, 2407);
});

test("monthly smaller than weekly: unchanged", () => {
  assert.equal(applyMonthlyFrom28({ priceDetails: N28, nights: 28, listing: { monthlyDiscount: 0.95 } }).reason, "NOT_BETTER");
});
