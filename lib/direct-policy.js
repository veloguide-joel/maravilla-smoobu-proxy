// lib/direct-policy.js — builds the Book Direct policy from server configuration (D1).
//
// The ONLY place the discount rate is read. Takes an env object as an
// argument (the route layer passes the server environment) so it stays
// testable and the pure pricing module never touches the environment.
//
// Owner rule (2026-10-18): a MISSING DIRECT_DISCOUNT_BPS defaults to 1000;
// a PRESENT but invalid/out-of-range value is a configuration error and
// fails closed — it is never silently replaced by the default.

import { DEFAULT_DIRECT_POLICY, DEFAULT_RATE_BPS, MAX_RATE_BPS, MAX_MARKUP_BPS, DIRECT_POLICY_VERSION_REFERENCE } from "./direct-pricing.js";

export const DIRECT_RATE_ENV = "DIRECT_DISCOUNT_BPS";
// direct-v2: the reference (channel) markup. Absent or "0" keeps direct-v1. Like the rate, a present-but-invalid value fails closed.
export const DIRECT_MARKUP_ENV = "DIRECT_REFERENCE_MARKUP_BPS";

const withMarkup = (policy, markupBps, discountFees = false) => (markupBps > 0
  ? Object.freeze({ ...policy, version: DIRECT_POLICY_VERSION_REFERENCE, markupBps, discountFees: discountFees === true })
  : policy);
// direct-v2: "1" when the stored price discounted mandatory fees too. Anything but absent / "0" / "1" fails closed.
export const DIRECT_FEES_ENV = "DIRECT_DISCOUNT_FEES";

function readMarkup(env) {
  const raw = env && typeof env === "object" ? env[DIRECT_MARKUP_ENV] : undefined;
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return { ok: true, markupBps: 0 };
  if (typeof raw !== "string" || !/^\d{1,5}$/.test(raw.trim())) return { ok: false, detail: `${DIRECT_MARKUP_ENV} must be an integer number of basis points` };
  const markupBps = Number(raw.trim());
  if (markupBps > MAX_MARKUP_BPS) return { ok: false, detail: `${DIRECT_MARKUP_ENV} out of range (0..${MAX_MARKUP_BPS})` };
  return { ok: true, markupBps };
}

/**
 * readDirectPolicyForListing(env, listingId) — the policy a NEW quote or checkout uses.
 * A home with its own setting (lib/direct-listing-settings.js) uses it; any other listing falls back to the
 * environment/default policy. Workers that must REPRODUCE a stored price keep using readDirectPolicyFromEnv
 * with the stored rate and markup, so a later change of settings never alters a paid booking.
 */
export function readDirectPolicyForListing(env, listingId) {
  const setting = listingDirectSetting(listingId);
  if (!setting) return readDirectPolicyFromEnv(env);
  const { rateBps, markupBps, discountFees } = setting;
  if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > MAX_RATE_BPS || !Number.isInteger(markupBps) || markupBps < 0 || markupBps > MAX_MARKUP_BPS) {
    return { ok: false, error: "DIRECT_POLICY_CONFIG", detail: "listing setting out of range" };
  }
  return { ok: true, policy: withMarkup(Object.freeze({ ...DEFAULT_DIRECT_POLICY, rateBps }), markupBps, discountFees === true), source: "listing" };
}

/**
 * readDirectPolicyFromEnv(env) ->
 *   { ok:true, policy, source:"default"|"env" } | { ok:false, error:"DIRECT_POLICY_CONFIG", detail }
 */
export function readDirectPolicyFromEnv(env) {
  const base = readRatePolicyFromEnv(env);
  if (!base.ok) return base;
  const m = readMarkup(env);
  if (!m.ok) return { ok: false, error: "DIRECT_POLICY_CONFIG", detail: m.detail };
  const rawFees = env && typeof env === "object" ? env[DIRECT_FEES_ENV] : undefined;
  const feesAbsent = rawFees === undefined || rawFees === null || (typeof rawFees === "string" && rawFees.trim() === "");
  if (!feesAbsent && rawFees !== "0" && rawFees !== "1") return { ok: false, error: "DIRECT_POLICY_CONFIG", detail: `${DIRECT_FEES_ENV} must be 0 or 1` };
  if (rawFees === "1" && !(m.markupBps > 0)) return { ok: false, error: "DIRECT_POLICY_CONFIG", detail: `${DIRECT_FEES_ENV} needs ${DIRECT_MARKUP_ENV}` };
  return { ...base, policy: withMarkup(base.policy, m.markupBps, rawFees === "1") };
}

function readRatePolicyFromEnv(env) {
  const raw = env && typeof env === "object" ? env[DIRECT_RATE_ENV] : undefined;
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return { ok: true, policy: Object.freeze({ ...DEFAULT_DIRECT_POLICY, rateBps: DEFAULT_RATE_BPS }), source: "default" };
  }
  if (typeof raw !== "string" || !/^\d{1,5}$/.test(raw.trim())) {
    return { ok: false, error: "DIRECT_POLICY_CONFIG", detail: `${DIRECT_RATE_ENV} must be an integer number of basis points` };
  }
  const rateBps = Number(raw.trim());
  if (rateBps > MAX_RATE_BPS) {
    return { ok: false, error: "DIRECT_POLICY_CONFIG", detail: `${DIRECT_RATE_ENV} out of range (0..${MAX_RATE_BPS})` };
  }
  return { ok: true, policy: Object.freeze({ ...DEFAULT_DIRECT_POLICY, rateBps }), source: "env" };
}

// ---------------------------------------------------------------------------------------------
// Per-home Book Direct settings (owner decisions 2026-11-30). Kept in THIS file so no import closure changes.
//
// markupBps  the markup the home carries on the listing channel in the PMS (20 % for every home today).
//            It MUST match the PMS channel markup, or the "save N % vs the channel price" claim is false.
// rateBps    the Book Direct discount taken from that channel price: 15 % by default, 20 % on the homes the
//            owner chose. The public headline "Save up to 20 %" depends on at least one home being at 20 %.
// discountFees  true: the discount is taken from the whole channel total (accommodation + cleaning fee), so the
//            crossed-out and direct totals differ by exactly rateBps (owner 2026-11-30, later the same day).
//
// Plain settings for now. When hosts get a dashboard (planned 2027) these two numbers move to a per-host
// table; nothing else in the pricing path needs to change. A listing that is not named here keeps the
// environment/default policy (direct-v1), which is what the TEST listing and every older test use.

const CHANNEL_MARKUP_BPS = 2000;
const STANDARD_RATE_BPS = 1500;
const HIGHER_RATE_BPS = 2000;

const HOMES = Object.freeze([
  628346, 628372, 628373, 628374, 628375, 628376, 628377, 628378, 628379, 628380, 628382, 628383, 628384, 628385,
  628386, 628388, 628389, 628390, 628391, 628392, 628393, 628394, 628395, 628396, 628397, 628398, 628399, 628400
]);
// Owner 2026-11-30: the harder-to-fill homes get the higher discount.
const HIGHER_RATE_HOMES = Object.freeze([628374, 628383, 628384, 628385, 628388, 628389]);

// The pilot TEST listing follows the standard-rate rule so a TEST booking exercises the same price path as a real home.
// It is never in the public catalogue and is not on any listing channel.
const PILOT_TEST_LISTING = 606998;

export const LISTING_DIRECT_SETTINGS = Object.freeze(new Map([...HOMES, PILOT_TEST_LISTING].map((id) => [id, Object.freeze({
  markupBps: CHANNEL_MARKUP_BPS,
  discountFees: true,
  rateBps: HIGHER_RATE_HOMES.includes(id) ? HIGHER_RATE_BPS : STANDARD_RATE_BPS
})])));

/** listingDirectSetting(listingId) -> { markupBps, rateBps } | null */
export function listingDirectSetting(listingId) {
  return Number.isInteger(listingId) ? LISTING_DIRECT_SETTINGS.get(listingId) || null : null;
}
