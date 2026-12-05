// lib/checkout/final-price.js — Stage E3 (owner-authorized 2026-10-21).
//
// Authoritative FINAL price for a future direct-booking checkout.
//
// PURE: no I/O, no environment, no clock, no logging, no network, no database.
// Not imported by any route. The caller (a future E6/E7 server pipeline)
// supplies:
//   - the validated stay request (see validateCheckoutRequest),
//   - the result of lib/bookability.js evaluateStay() on a FRESH calendar,
//   - a FRESH Hostaway priceDetails payload,
//   - the LISTING currency (from Hostaway listing data, never from a browser),
//   - the frozen Book Direct policy built server-side (lib/direct-policy.js).
//
// Rules:
//   - The browser may only send listingId, from, to, guests. Any price, amount,
//     currency, discount or rate field is refused outright.
//   - Discount math is delegated to lib/direct-pricing.js in "checkout" mode,
//     which refuses unknown components and unresolved tax policy.
//   - This module adds checkout-only gates: bookability must be true and match
//     the request; currency must be explicitly supported; sub-centavo amounts,
//     ambiguous discounts, deleted/overridden components and out-of-range
//     totals all fail closed.
//   - No tax policy is assumed (owner/accountant decision D2 is open). EVERY
//     Hostaway tax line is refused, whether or not it is included in the quoted
//     total, under every policy value.
//   - Nothing required may be silently left out: a component NOT included in
//     the quoted total is accepted only when it is explicitly optional
//     (isMandatory 0/false) AND of a known optional type (fee). Mandatory
//     excluded charges, unknown excluded charge types and ambiguous inclusion
//     or mandatory flags are refused.
//   - The Hostaway figure is a "standard price" from the property management
//     system. It is never described as an Airbnb (or any channel's) price.

import { createHash } from "node:crypto";
import { computeDirectPricing, LOS_DISCOUNT_NAMES } from "../direct-pricing.js";
import { parseISODate, nightsBetween } from "../bookability.js";
import { computeTax } from "./tax-policy.js";

export const FINAL_PRICE_VERSION = "final-price-v1";
// P1: a price computed WITH a tax policy (owner decision 2026-11-20). finalTotalMinor = standard - discount + taxMinor.
export const FINAL_PRICE_VERSION_TAX = "final-price-v2";
export const QUOTE_BASIS = "hostaway.priceDetails";

// Currency table. Amounts are integer minor units; exponent 2 only (MXN/USD).
// minChargeMinor follows Stripe's documented minimum charge amounts; maxChargeMinor
// is Stripe's 8-digit amount limit. allowed-by-default is MXN only (owner decision D3).
export const CURRENCIES = Object.freeze({
  MXN: Object.freeze({ exponent: 2, minChargeMinor: 1000, maxChargeMinor: 99999999 }),
  USD: Object.freeze({ exponent: 2, minChargeMinor: 50, maxChargeMinor: 99999999 })
});
export const DEFAULT_ALLOWED_CURRENCIES = Object.freeze(["MXN"]);

export const REQUEST_FIELDS = Object.freeze(["listingId", "from", "to", "guests"]);
// Fields a browser must never be able to influence. Presence alone is a refusal.
export const FORBIDDEN_REQUEST_FIELDS = Object.freeze([
  "amount", "amountMinor", "price", "total", "totalPrice", "finalTotal", "finalTotalMinor", "subtotal",
  "currency", "discount", "discountMinor", "rate", "rateBps", "policy", "policyVersion", "tax", "taxes", "fees", "breakdown", "lines"
]);
export const MAX_GUESTS = 50;
export const MAX_NIGHTS = 90;

const LINE_LABELS = Object.freeze({
  baseRate: "Accommodation",
  weeklyDiscount: "Weekly discount",
  monthlyDiscount: "Monthly discount",
  lengthOfStayDiscount: "Length-of-stay discount"
});

// Accepted values for Hostaway's 0/1 flags. Anything else (missing, "1", null, 2) is ambiguous.
const BOOL_FLAGS = Object.freeze([0, 1, true, false]);
// Component types that may legitimately sit outside the quoted total as optional extras.
export const OPTIONAL_EXCLUDED_TYPES = Object.freeze(["fee"]);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const included = (c) => c.isIncludedInTotalPrice === 1 || c.isIncludedInTotalPrice === true;
const truthyFlag = (v) => v === 1 || v === true;

const fail = (error, extra = {}) => Object.freeze({ ok: false, error, ...extra });

/** True when n (major units, finite) is representable in whole minor units of a 2-decimal currency. */
export function isWholeMinor(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return false;
  const scaled = n * 100;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6;
}

/**
 * validateCheckoutRequest(body) -> { ok:true, request:{listingId,from,to,guests,nights} } | { ok:false, error, field? }
 * Strict allowlist. Price-like fields are refused, never ignored.
 */
export function validateCheckoutRequest(body) {
  if (!isPlainObject(body)) return fail("INVALID_REQUEST", { field: "body" });
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_REQUEST_FIELDS.includes(key)) return fail("CLIENT_PRICE_FIELD_REJECTED", { field: key });
    if (!REQUEST_FIELDS.includes(key)) return fail("UNKNOWN_FIELD", { field: key });
  }
  const { listingId, from, to, guests } = body;
  let id = null;
  if (Number.isInteger(listingId) && listingId > 0) id = listingId;
  else if (typeof listingId === "string" && /^[1-9]\d{0,11}$/.test(listingId)) id = Number(listingId);
  if (id === null) return fail("INVALID_LISTING", { field: "listingId" });
  const f = parseISODate(from);
  const t = parseISODate(to);
  if (!f) return fail("INVALID_DATES", { field: "from" });
  if (!t) return fail("INVALID_DATES", { field: "to" });
  const nights = nightsBetween(f, t);
  if (!(nights >= 1)) return fail("INVALID_DATES", { field: "to", detail: "to must be after from" });
  if (nights > MAX_NIGHTS) return fail("STAY_TOO_LONG", { maxNights: MAX_NIGHTS });
  if (!Number.isInteger(guests) || guests < 1 || guests > MAX_GUESTS) return fail("INVALID_GUESTS", { field: "guests" });
  return Object.freeze({ ok: true, request: Object.freeze({ listingId: id, from: f, to: t, guests, nights }) });
}

function stayMatches(request, stay) {
  return !!stay && stay.listingId === request.listingId && stay.from === request.from && stay.to === request.to && stay.guests === request.guests;
}

function humanize(name, type) {
  if (LINE_LABELS[name]) return LINE_LABELS[name];
  if (typeof name === "string" && name) return name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (s) => s.toUpperCase()).slice(0, 60);
  return type || "Item";
}

const KIND = Object.freeze({ accommodation: "accommodation", losDiscount: "los_discount", fee: "fee" });

// direct-v2 prices carry the channel markup; it is part of the fingerprint. Older (direct-v1) prices add nothing,
// so their hashes are unchanged.
const referenceHashFields = (price) => (Number.isInteger(price.markupBps) ? [["reference", price.markupBps, price.markupMinor, price.pmsTotalMinor, price.feesInDiscountMinor]] : []);

/** Deterministic SHA-256 over the canonical, ordered price fields. */
export function quoteHashFor(price) {
  if (price.version === FINAL_PRICE_VERSION_TAX) {
    return createHash("sha256").update(JSON.stringify([
      FINAL_PRICE_VERSION_TAX, price.listingId, price.from, price.to, price.guests, price.nights, price.currency,
      price.standardTotalMinor, price.eligibleMinor, price.discountMinor, price.preTaxTotalMinor, price.taxMinor, price.finalTotalMinor,
      price.policyVersion, price.rateBps, price.taxPolicyVersion, price.taxComponents.map((c) => [c.code, c.rateBps, c.amountMinor]),
      price.lines.map((l) => [l.kind, l.code, l.amountMinor]),
      ...referenceHashFields(price)
    ])).digest("hex");
  }
  const canonical = JSON.stringify([
    FINAL_PRICE_VERSION, price.listingId, price.from, price.to, price.guests, price.nights, price.currency,
    price.standardTotalMinor, price.eligibleMinor, price.discountMinor, price.finalTotalMinor,
    price.policyVersion, price.rateBps, price.lines.map((l) => [l.kind, l.code, l.amountMinor]),
    ...referenceHashFields(price)
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * computeFinalPrice({ request, bookability, priceDetails, currency, policy, allowedCurrencies })
 *
 * Returns { ok:true, price } (deeply frozen) or { ok:false, error, ... }.
 * price = {
 *   version, quoteBasis, listingId, from, to, nights, guests, currency,
 *   standardTotalMinor, eligibleMinor, discountMinor, finalTotalMinor, policyVersion, rateBps,
 *   lines:[{ kind, code, label, amountMinor }],     // sums exactly to finalTotalMinor
 *   charge:{ currency (lowercase ISO), amountMinor, quantity:1, description },
 *   quoteHash
 * }
 */
// GV2: the gift voucher (owner rules 2026-12-04/05): a fixed USD amount off the PRE-TAX direct price, after the Book Direct discount.
export const VOUCHER_CODE_RE = /^HOLA-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
export const VOUCHER_AMOUNT_MINOR = 5000;
export function computeFinalPrice({ request, bookability, priceDetails, currency, policy, allowedCurrencies = DEFAULT_ALLOWED_CURRENCIES, taxPolicy = null, voucher = null } = {}) {
  // 1. request must be a validated one (re-validated here; never trusted).
  const rv = validateCheckoutRequest(request ? { listingId: request.listingId, from: request.from, to: request.to, guests: request.guests } : null);
  if (!rv.ok) return rv;
  const req = rv.request;

  // 2. currency: listing currency, explicitly allowed, known exponent.
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return fail("INVALID_CURRENCY");
  if (!Array.isArray(allowedCurrencies) || !allowedCurrencies.includes(currency) || !CURRENCIES[currency]) return fail("UNSUPPORTED_CURRENCY", { currency });
  const cur = CURRENCIES[currency];

  // 3. bookability: a fresh evaluateStay() result for exactly this stay.
  if (!bookability || typeof bookability !== "object" || typeof bookability.bookable !== "boolean") return fail("BOOKABILITY_REQUIRED");
  if (!bookability.bookable) {
    const reasons = Array.isArray(bookability.reasons) ? bookability.reasons.map((r) => r.code) : [];
    return fail("NOT_BOOKABLE", { reasons });
  }
  if (!stayMatches(req, bookability.stay)) return fail("BOOKABILITY_MISMATCH");

  // 4. structural checks the estimate path tolerates but checkout must not.
  const comps = priceDetails && priceDetails.result && Array.isArray(priceDetails.result.components) ? priceDetails.result.components : null;
  if (!comps) return fail("PRICE_DETAILS_INVALID", { detail: "components" });
  if (!isWholeMinor(priceDetails.result.totalPrice)) return fail("SUBMINOR_AMOUNT", { detail: "totalPrice" });
  let losCount = 0;
  for (const c of comps) {
    if (!c || typeof c !== "object") return fail("PRICE_DETAILS_INVALID", { detail: "component" });
    const type = typeof c.type === "string" ? c.type.trim() : "";
    // Taxes: refused in every form until an explicit tax policy is approved (D2).
    if (type === "tax") return fail("TAX_POLICY_UNRESOLVED", { detail: included(c) ? "included tax line" : "excluded tax line" });
    if (!BOOL_FLAGS.includes(c.isIncludedInTotalPrice)) return fail("AMBIGUOUS_INCLUSION", { detail: "isIncludedInTotalPrice" });
    if (!included(c)) {
      // Excluded from the quoted total: acceptable only if explicitly optional and a known optional type.
      if (!BOOL_FLAGS.includes(c.isMandatory)) return fail("AMBIGUOUS_INCLUSION", { detail: "isMandatory on excluded component" });
      if (truthyFlag(c.isMandatory)) return fail("MANDATORY_CHARGE_EXCLUDED", { detail: type || "unknown" });
      if (!OPTIONAL_EXCLUDED_TYPES.includes(type)) return fail("UNKNOWN_CHARGE", { detail: "excluded component of unknown type" });
      continue;
    }
    if (!isWholeMinor(c.total)) return fail("SUBMINOR_AMOUNT", { detail: "component" });
    if (truthyFlag(c.isDeleted)) return fail("AMBIGUOUS_COMPONENT", { detail: "deleted component included in total" });
    if (truthyFlag(c.isOverriddenByUser)) return fail("AMBIGUOUS_COMPONENT", { detail: "manually overridden component" });
    if (c.type === "discount" && LOS_DISCOUNT_NAMES.includes(typeof c.name === "string" ? c.name.trim() : "")) losCount += 1;
  }
  if (losCount > 1) return fail("AMBIGUOUS_COMPONENT", { detail: "more than one length-of-stay discount" });

  // 5. the approved discount math (checkout mode refuses unknown components / unresolved tax).
  const dp = computeDirectPricing({ priceDetails, currency, policy, mode: "checkout" });
  if (!dp.ok) return fail(dp.error === "POLICY_UNMAPPED" || dp.error === "TAX_POLICY_UNRESOLVED" ? dp.error : "PRICE_DETAILS_INVALID", dp.error === "POLICY_UNMAPPED" || dp.error === "TAX_POLICY_UNRESOLVED" ? {} : { detail: dp.error || dp.detail });
  if (dp.taxPresent) return fail("TAX_POLICY_UNRESOLVED"); // defence in depth; tax lines are refused above

  const accommodationMinor = dp.classified.filter((c) => c.bucket === "accommodation").reduce((s, c) => s + c.minor, 0);
  if (accommodationMinor <= 0 || dp.eligibleMinor <= 0) return fail("NO_ACCOMMODATION");

  // 6. explicit lines; must reconcile exactly with the final total.
  const lines = dp.classified.map((c) => Object.freeze({ kind: KIND[c.bucket], code: c.name || c.type, label: humanize(c.name, c.type), amountMinor: c.minor }));
  if (dp.discountMinor > 0) {
    const pct = (dp.rateBps / 100).toFixed(dp.rateBps % 100 === 0 ? 0 : 2);
    const label = Number.isInteger(dp.markupBps) ? `Book Direct discount (${pct}% off the Airbnb ${dp.feesInDiscountMinor > 0 ? "total" : "price"})` : `Book Direct discount (${pct}%)`;
    lines.push(Object.freeze({ kind: "direct_discount", code: dp.policyVersion, label, amountMinor: -dp.discountMinor }));
  }
  // 6a. GV2 gift voucher: exactly VOUCHER_AMOUNT_MINOR off, USD only, never more than leaves a chargeable pre-tax price.
  let voucherMinor = 0;
  if (voucher !== null && voucher !== undefined) {
    if (!voucher || typeof voucher.code !== "string" || !VOUCHER_CODE_RE.test(voucher.code) || voucher.amountMinor !== VOUCHER_AMOUNT_MINOR) return fail("VOUCHER_INVALID");
    if (currency !== "USD") return fail("VOUCHER_CURRENCY");
    if (dp.directTotalMinor - VOUCHER_AMOUNT_MINOR < cur.minChargeMinor) return fail("VOUCHER_EXCEEDS_PRICE");
    voucherMinor = VOUCHER_AMOUNT_MINOR;
    lines.push(Object.freeze({ kind: "gift_voucher", code: voucher.code, label: "Gift voucher", amountMinor: -voucherMinor }));
  }
  const preTaxMinor = dp.directTotalMinor - voucherMinor;
  // 6b. P1 taxes: OUR policy on the pre-tax direct total (Hostaway tax lines stay refused above). ONE guest line; components kept.
  let tax = null;
  if (taxPolicy !== null && taxPolicy !== undefined) {
    tax = computeTax(taxPolicy, preTaxMinor);
    if (!tax.ok) return fail("TAX_POLICY_INVALID", { detail: tax.error });
    lines.push(Object.freeze({ kind: "tax", code: taxPolicy.version, label: taxPolicy.label, amountMinor: tax.taxMinor }));
  }
  const linesSum = lines.reduce((s, l) => s + l.amountMinor, 0);
  const finalTotalMinor = preTaxMinor + (tax ? tax.taxMinor : 0);
  if (!Number.isInteger(finalTotalMinor) || linesSum !== finalTotalMinor) return fail("INVARIANT", { detail: "lines" });

  // 7. chargeable bounds.
  if (finalTotalMinor < cur.minChargeMinor) return fail("AMOUNT_BELOW_MINIMUM", { minChargeMinor: cur.minChargeMinor });
  if (finalTotalMinor > cur.maxChargeMinor) return fail("AMOUNT_ABOVE_MAXIMUM", { maxChargeMinor: cur.maxChargeMinor });

  const price = {
    version: tax ? FINAL_PRICE_VERSION_TAX : FINAL_PRICE_VERSION,
    quoteBasis: QUOTE_BASIS,
    listingId: req.listingId, from: req.from, to: req.to, nights: req.nights, guests: req.guests,
    currency,
    standardTotalMinor: dp.standardMinor,
    eligibleMinor: dp.eligibleMinor,
    discountMinor: dp.discountMinor,
    finalTotalMinor,
    policyVersion: dp.policyVersion,
    rateBps: dp.rateBps,
    lines: Object.freeze(lines)
  };
  if (Number.isInteger(dp.markupBps)) { price.markupBps = dp.markupBps; price.markupMinor = dp.markupMinor; price.pmsTotalMinor = dp.pmsTotalMinor; price.feesInDiscountMinor = dp.feesInDiscountMinor; price.discountFees = dp.feesInDiscountMinor > 0; }
  if (voucherMinor > 0) { price.voucherMinor = voucherMinor; price.voucherCode = voucher.code; }
  if (tax) { price.preTaxTotalMinor = preTaxMinor; price.taxMinor = tax.taxMinor; price.taxPolicyVersion = taxPolicy.version; price.taxComponents = tax.components; }
  price.charge = Object.freeze({
    currency: currency.toLowerCase(),
    amountMinor: finalTotalMinor,
    quantity: 1,
    description: `Stay · ${req.from} to ${req.to} · ${req.nights} night${req.nights === 1 ? "" : "s"} · ${req.guests} guest${req.guests === 1 ? "" : "s"}`
  });
  price.quoteHash = quoteHashFor(price);
  return Object.freeze({ ok: true, price: Object.freeze(price) });
}

/**
 * compareFinalPrice(stored, fresh) -> { same, changes:[field] }
 * Owner rule D4 (recommended): ANY change between confirmation and reservation is a refusal.
 */
export function compareFinalPrice(stored, fresh) {
  const fields = ["version", "listingId", "from", "to", "guests", "currency", "standardTotalMinor", "eligibleMinor", "discountMinor", "taxMinor", "taxPolicyVersion", "finalTotalMinor", "policyVersion", "rateBps", "markupBps", "markupMinor", "pmsTotalMinor", "feesInDiscountMinor", "voucherMinor", "voucherCode", "quoteHash"];
  if (!stored || !fresh) return Object.freeze({ same: false, changes: Object.freeze(["missing"]) });
  const changes = fields.filter((f) => stored[f] !== fresh[f]);
  return Object.freeze({ same: changes.length === 0, changes: Object.freeze(changes) });
}
