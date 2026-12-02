// lib/checkout/pay-plan.js — DEP1 (owner decision 2026-12-02): pay 50% now and the balance 90 days before arrival.
//
// PURE: no I/O, no clock (the caller passes today's date in the property time zone).
//
// Rules (owner, 2026-12-02):
//   - "full": the whole total is charged at checkout (every booking before DEP1, and every booking that is not eligible).
//   - "deposit": half now (rounded UP to the cent), the rest charged on the balance date, which is 90 days before arrival.
//   - A stay is eligible only when the balance date is still in the future, i.e. arrival is at least 91 days after today
//     (Mexico City). At exactly 90 days the balance would fall due on the booking day itself, so the guest pays in full.
//   - Both parts must be chargeable amounts (Stripe minimum), otherwise the stay is paid in full.
//   - The guest may always choose "full" instead.
// The same arithmetic lives in SQL (0037 booking.plan_charge_minor) and both must agree.

import { PAY_PLANS, planChargeMinor, planOf, chargeNowMinor, balanceDueOn, BALANCE_DAYS_BEFORE_ARRIVAL } from "./intent-state.js";
export { PAY_PLANS, planChargeMinor, planOf, chargeNowMinor, balanceDueOn, BALANCE_DAYS_BEFORE_ARRIVAL };
export const MIN_PART_MINOR = 50;            // Stripe's USD minimum charge

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
function dayNumber(s) {
  const m = typeof s === "string" ? DATE_RE.exec(s) : null;
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(t);
  if (d.toISOString().slice(0, 10) !== s) return null;
  return t / 86400000;
}
const dateOf = (n) => new Date(n * 86400000).toISOString().slice(0, 10);

/** whole days from `today` to `arrival` (both YYYY-MM-DD), or null */
export function daysUntil(today, arrival) {
  const a = dayNumber(today), b = dayNumber(arrival);
  return a === null || b === null ? null : b - a;
}

/** balance left after the checkout charge */
export function planBalanceMinor(totalMinor, plan) {
  const now = planChargeMinor(totalMinor, plan);
  return now === null ? null : totalMinor - now;
}

/** may this stay be paid with a deposit? */
export function depositEligible({ today, arrival, totalMinor }) {
  const d = daysUntil(today, arrival);
  if (d === null || d <= BALANCE_DAYS_BEFORE_ARRIVAL) return false;
  const now = planChargeMinor(totalMinor, "deposit");
  return now !== null && now >= MIN_PART_MINOR && totalMinor - now >= MIN_PART_MINOR;
}

/**
 * The plan offer for a priced stay: what the checkout page shows.
 * -> { depositAvailable, full:{ nowMinor }, deposit: null | { nowMinor, balanceMinor, balanceDueOn } }
 */
export function planOffer({ today, arrival, totalMinor }) {
  const full = Object.freeze({ nowMinor: totalMinor });
  if (!depositEligible({ today, arrival, totalMinor })) return Object.freeze({ depositAvailable: false, full, deposit: null });
  return Object.freeze({ depositAvailable: true, full, deposit: Object.freeze({
    nowMinor: planChargeMinor(totalMinor, "deposit"), balanceMinor: planBalanceMinor(totalMinor, "deposit"), balanceDueOn: balanceDueOn(arrival) }) });
}

