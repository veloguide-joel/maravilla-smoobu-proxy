// lib/monthly-from-28.js — monthly rate from 28 nights (owner decision 2026-12-14).
//
// Hostaway's own price calculation (POST /listings/{id}/calendar/priceDetails) applies a listing's monthly discount only
// from 30 nights (Stage D, 2026-10-17: "monthly at >=30 nights (not 28); monthly replaces weekly"), while Airbnb applies it
// from 28. The owner wants every stay of 28 nights or more priced at the monthly rate on micasadirect.com too.
//
// applyMonthlyFrom28({ priceDetails, nights, listing }) -> { priceDetails, applied, reason }
//   - Returns a NEW payload (the input is never mutated) only when ALL of these hold:
//       28 <= nights < 30; the payload is a success with components; no monthlyDiscount is present yet;
//       no tax component is present (a tax computed on the old base would be wrong); the listing's
//       monthlyDiscount is a multiplier 0 < m < 1 (0.6 = 40 % off, the Hostaway listing format);
//       and the monthly saving is larger than the length-of-stay discount it replaces.
//   - Then: monthly discount = round(accommodation * (1 - m)) in cents, exactly as Hostaway computes it from 30 nights;
//     any weekly/length-of-stay discount line is removed (monthly REPLACES weekly, as in Hostaway); totalPrice is
//     recomputed in cents so the included components still sum to it.
//   - Otherwise the payload is returned unchanged with applied:false and a reason (never guessed).
// Used by the public quote (api/booking/quote.js) and the checkout pricer (lib/checkout/server-pricer.js), so the shown
// price, the Stripe charge and the Hostaway reservation total all agree.

export const MONTHLY_FROM_NIGHTS = 28;
export const HOSTAWAY_MONTHLY_FROM_NIGHTS = 30;

const REPLACED_DISCOUNTS = new Set(["weeklyDiscount", "lengthOfStayDiscount"]);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const included = (c) => c.isIncludedInTotalPrice === 1 || c.isIncludedInTotalPrice === true;
const toMinor = (n) => Math.round(n * 100);
const name = (c) => (typeof c.name === "string" ? c.name.trim() : "");
const type = (c) => (typeof c.type === "string" ? c.type.trim() : "");

export function applyMonthlyFrom28({ priceDetails, nights, listing } = {}) {
  const same = (reason) => ({ priceDetails, applied: false, reason });
  if (!Number.isInteger(nights) || nights < MONTHLY_FROM_NIGHTS || nights >= HOSTAWAY_MONTHLY_FROM_NIGHTS) return same("NOT_IN_RANGE");
  if (!isObj(priceDetails) || priceDetails.status !== "success" || !isObj(priceDetails.result)) return same("NO_PAYLOAD");
  const comps = priceDetails.result.components;
  if (!Array.isArray(comps) || comps.length === 0 || !comps.every(isObj)) return same("NO_COMPONENTS");
  if (typeof priceDetails.result.totalPrice !== "number" || !Number.isFinite(priceDetails.result.totalPrice)) return same("NO_TOTAL");

  const mRaw = isObj(listing) ? listing.monthlyDiscount : undefined;
  const m = typeof mRaw === "string" && mRaw.trim() !== "" ? Number(mRaw) : mRaw;
  if (typeof m !== "number" || !Number.isFinite(m) || !(m > 0 && m < 1)) return same("NO_MONTHLY_DISCOUNT");

  if (comps.some((c) => type(c) === "discount" && name(c) === "monthlyDiscount")) return same("ALREADY_MONTHLY");
  if (comps.some((c) => type(c) === "tax")) return same("TAX_PRESENT");

  let accommodationMinor = 0;
  let replacedMinor = 0;
  let template = null;
  for (const c of comps) {
    if (!included(c)) continue;
    if (typeof c.total !== "number" || !Number.isFinite(c.total)) return same("BAD_COMPONENT");
    const t = type(c);
    if (t === "accommodation" || t === "price") accommodationMinor += toMinor(c.total);
    else if (t === "discount" && REPLACED_DISCOUNTS.has(name(c))) { replacedMinor += toMinor(c.total); template = template || c; }
  }
  if (accommodationMinor <= 0) return same("NO_ACCOMMODATION");

  const monthlyMinor = -Math.round(accommodationMinor * (1 - m)); // negative, like every Hostaway discount line
  if (!(monthlyMinor < replacedMinor)) return same("NOT_BETTER"); // both negative: monthly must save more

  const monthly = {
    ...(template || { isIncludedInTotalPrice: 1, isMandatory: 1, isDeleted: 0, isOverriddenByUser: 0 }),
    type: "discount", name: "monthlyDiscount", title: "Monthly discount", alias: "monthlyDiscount",
    value: monthlyMinor / 100, total: monthlyMinor / 100
  };
  const next = [];
  let placed = false;
  for (const c of comps) {
    if (included(c) && type(c) === "discount" && REPLACED_DISCOUNTS.has(name(c))) {
      if (!placed) { next.push(monthly); placed = true; }
      continue;
    }
    next.push(c);
  }
  if (!placed) {
    const at = next.findIndex((c) => type(c) === "accommodation" || type(c) === "price");
    next.splice(at + 1, 0, monthly);
  }

  const totalMinor = toMinor(priceDetails.result.totalPrice) - replacedMinor + monthlyMinor;
  if (totalMinor < 0) return same("NEGATIVE_TOTAL");
  return {
    priceDetails: { ...priceDetails, result: { ...priceDetails.result, totalPrice: totalMinor / 100, components: next } },
    applied: true,
    reason: "MONTHLY_FROM_28"
  };
}
