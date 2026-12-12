// lib/checkout/intent-api-core.js — Stage E6 (offline; Stripe TEST mode only). The four intent API operations.
//
// Loaded LAZILY by lib/checkout/intent-api-http.js only after its gate, origin, method, body and bearer checks passed.
// Response bodies carry codes, statuses and the server price only: no guest data; the intent bearer token only in the
// one-time create reply (never in a URL or log). Exception: the pay reply's checkoutUrl is Stripe's hosted Checkout URL,
// which necessarily carries Stripe session access material; no other provider identifier is returned.
// Prices are server-owned (fresh Hostaway reads -> final-price), never browser input.
// The only provider WRITE reachable is the E5a TEST Checkout Session create (startTestCheckout: test-DB, test-account and
// manual-capture guards, one create per attempt, no retry on uncertainty). No capture, void, refund or Hostaway write.
// E7 TEST release (step "release", own flag): RECORDS a release request only (one queued void row, no provider call); the
// accepted compensation worker performs and proves the void later. The reply never claims the hold is already released.
import { randomBytes } from "node:crypto";
import { createIntentRecord, applyEvent, collectGuestDetails, loadIntent, requestTestRelease } from "../booking-db/repo.js";
import { findAttemptBySession } from "../booking-db/webhooks.js";
import { startTestCheckout } from "./stripe-test-webhook.js";
import { validateCheckoutRequest, VOUCHER_CODE_RE, VOUCHER_AMOUNT_MINOR } from "./final-price.js";
import { publicStatus, STATES as S } from "./intent-state.js";
import { readDirectPolicyForListing } from "../direct-policy.js";
import { readTaxPolicyFromEnv } from "./tax-policy.js";
import { todayInTimeZone } from "../public-api.js";
import { priceStay } from "./server-pricer.js";
import { isSessionIdForMode } from "./stripe-test-mode.js";
import { planOffer, planOf, chargeNowMinor, planBalanceMinor, balanceDueOn, depositEligible } from "./pay-plan.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const reply = (http, body) => ({ http, body });
const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const newToken = () => randomBytes(32).toString("base64url");                   // 256-bit, returned once
export function newRef() {
  const b = randomBytes(8);
  return `MV-${[...b].map((x) => REF_ALPHABET[x % REF_ALPHABET.length]).join("")}`;
}

/** Public price summary: server-made labels and integer minor units only. */
export function priceSummary(price) {
  if (!price) return null;
  return { currency: price.currency, totalMinor: price.finalTotalMinor,
    lines: (price.lines || []).map((l) => ({ label: String(l.label), amountMinor: l.amountMinor })) };
}
/** DEP1: the deposit option is offered only when the gate turns it on (MV_CHECKOUT_DEPOSIT=on) */
const depositOn = (ctx) => !!(ctx && ctx.env && ctx.env.MV_CHECKOUT_DEPOSIT === "on");
const todayOf = (ctx) => todayInTimeZone(undefined, new Date(ctx.now));
/** DEP1: the offer for a priced intent (what the page shows before the guest chooses) */
export function payOptions(ctx, intent) {
  if (!intent || !intent.price) return null;
  const o = planOffer({ today: todayOf(ctx), arrival: intent.from, totalMinor: intent.price.finalTotalMinor });
  return depositOn(ctx) ? o : { depositAvailable: false, full: o.full, deposit: null };
}
/** DEP1: the chosen plan of an intent, for the status reply (null for a full payment, so earlier replies are unchanged) */
export function planSummary(intent) {
  if (planOf(intent) !== "deposit" || !intent.price) return null;
  return { plan: "deposit", paidNowMinor: chargeNowMinor(intent), balanceMinor: planBalanceMinor(intent.price.finalTotalMinor, "deposit"), balanceDueOn: balanceDueOn(intent.from) };
}
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

/** P2a: the checkout mode comes only from the gate's config ("test" unless the LIVE contract is activated). The database refuses an intent
 *  whose environment differs from its own instance marker (0001), so a LIVE API can never write into a TEST database or the reverse. */
const modeOf = (ctx) => (ctx && ctx.config && ctx.config.mode === "live" ? "live" : "test");

// GV2: the gift voucher at checkout (owner rules 2026-12-04/05). Accepted only when MV_GIFT_REDEEM=enabled.
export const VOUCHER_RULES = Object.freeze({ firstBookingDay: "2026-12-05", lastCheckIn: "2027-12-31", minNights: 2 });
const VOUCHER_DB_REPLY = Object.freeze({ not_found: "VOUCHER_NOT_FOUND", in_use: "VOUCHER_IN_USE" });
/** GV2: checks the guest's voucher code against the stay. -> { ok:true, voucher|null } | { ok:false, http, code } */
export function voucherForRequest(ctx, raw, req) {
  if (raw === undefined) return { ok: true, voucher: null };
  if (!(ctx && ctx.env && ctx.env.MV_GIFT_REDEEM === "enabled")) return { ok: false, http: 400, code: "VOUCHER_NOT_ACCEPTED" };
  const code = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (!VOUCHER_CODE_RE.test(code)) return { ok: false, http: 409, code: "VOUCHER_NOT_FOUND" };
  if (req.nights < VOUCHER_RULES.minNights) return { ok: false, http: 409, code: "VOUCHER_MIN_NIGHTS" };
  if (req.from > VOUCHER_RULES.lastCheckIn) return { ok: false, http: 409, code: "VOUCHER_STAY_TOO_LATE" };
  if (todayOf(ctx) < VOUCHER_RULES.firstBookingDay) return { ok: false, http: 409, code: "VOUCHER_NOT_YET_VALID" };
  return { ok: true, voucher: { code, amountMinor: VOUCHER_AMOUNT_MINOR } };
}

/** POST /api/checkout/intents */
export async function createCheckoutIntent(ctx, body) {
  const { voucherCode, ...stay } = isObj(body) ? body : {};
  const v = validateCheckoutRequest(isObj(body) ? stay : body);
  if (!v.ok) return reply(400, { code: v.error });
  const req = v.request;
  const vc = voucherForRequest(ctx, voucherCode, req);
  if (!vc.ok) return reply(vc.http, { code: vc.code });
  const listingConfig = ctx.config.listings.get(req.listingId);
  if (!listingConfig) return reply(404, { code: "LISTING_NOT_AVAILABLE" });
  if (!(await ctx.limitCreate())) return reply(429, { code: "RATE_LIMITED" });
  const pol = readDirectPolicyForListing(ctx.env, req.listingId);
  if (!pol.ok) return reply(503, { code: "PRICING_NOT_CONFIGURED" });
  const tax = readTaxPolicyFromEnv(ctx.env);
  if (!tax.ok) return reply(503, { code: "PRICING_NOT_CONFIGURED" });
  const priced = await priceStay({ request: req, listingConfig, client: await ctx.hostaway(), policy: pol.policy,
    today: todayInTimeZone(undefined, new Date(ctx.now)), now: ctx.now, taxPolicy: tax.taxPolicy, voucher: vc.voucher });
  if (!priced.ok) {
    if (priced.error === "NOT_BOOKABLE") return reply(409, { code: "NOT_AVAILABLE" });
    if (/^VOUCHER_/.test(String(priced.error))) return reply(409, { code: priced.error });
    if (priced.error === "CURRENCY_NOT_CONFIGURED") return reply(503, { code: "LISTING_NOT_CONFIGURED" });
    return reply(502, { code: priced.error === "PRICE_REFUSED" ? "PRICE_REFUSED" : "PRICE_UNAVAILABLE" });
  }
  const token = newToken();
  let intent = null;
  for (let i = 0; i < 2 && !intent; i++) {
    try {
      intent = await createIntentRecord(ctx.pool, { ref: newRef(), accessTokenHash: ctx.hashToken(token), listingId: req.listingId, from: req.from,
        to: req.to, guests: req.guests, environment: modeOf(ctx), now: ctx.now });
    } catch (e) { if (e.code !== "23505" || i === 1) throw e; }            // a (vanishingly rare) ref collision: once more
  }
  if (vc.voucher) {                                   // GV2: hold the voucher for this checkout before the price is confirmed
    let held = null;
    try { held = (await ctx.pool.query("SELECT booking.gift_voucher_hold($1, $2) AS r", [vc.voucher.code, intent.id])).rows[0].r; } catch { held = null; }
    if (held !== "held") return held && Object.hasOwn(VOUCHER_DB_REPLY, held) ? reply(409, { code: VOUCHER_DB_REPLY[held] }) : reply(503, { code: "VOUCHER_UNAVAILABLE" });
  }
  const r = await applyEvent(ctx.pool, intent.id, { type: "PRICE_CONFIRMED", id: `price:${intent.id}`, price: priced.price }, { now: ctx.now, actor: "guest" });
  if (!r.ok) return reply(503, { code: "INTENT_NOT_PRICED" });
  return reply(201, { token, status: publicStatus(r.intent), quoteExpiresAt: iso(r.intent.quoteExpiresAt), price: priceSummary(r.intent.price),
    payOptions: payOptions(ctx, r.intent) });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// C98: additive READ-ONLY booking progress projection for the GET status reply. publicStatus (unchanged) reports "confirmed" for BOTH
// payment_captured and confirmed; this projection lets a page tell "payment received, finalizing" from "booking complete". It is computed
// from the already token-bound, already loaded intent ONLY (no extra query, no worker / lease / provider access). Completion requires the
// accepted persisted facts: state confirmed + a bound reservation id + capturedMinor == the final total + a linked offline charge id;
// anything missing, malformed or conflicting is "needs_review", never "complete". The ONLY identifier exposed is the guest's own booking
// ref, and only at "complete" (no raw state, PaymentIntent, charge, operation, reservation, guest, contact or token).
export const BOOKING_STAGES = Object.freeze(["not_paid", "processing", "payment_received_finalizing", "complete", "needs_review", "ended", "cancelled"]);
/** C118 (0027 draft): refund labels the host can attest after a MANUAL cancellation; a label, never an amount or a promise */
export const REFUND_STATUSES = Object.freeze(["pending", "none", "partial", "full"]);
const PROVIDER_ID_RE = /^[1-9][0-9]{0,15}$/;
const BOOKING_REF_RE = /^MV-[A-Z0-9]{6,10}$/;
const providerId = (v) => ((typeof v === "string" || Number.isSafeInteger(v)) && PROVIDER_ID_RE.test(String(v)) ? String(v) : null);
const STAGE_OF = Object.freeze({
  [S.CREATED]: "not_paid", [S.PRICE_CONFIRMED]: "not_paid", [S.DETAILS_COLLECTED]: "not_paid", [S.PAYMENT_PENDING]: "not_paid",
  [S.PAYMENT_AUTHORIZED]: "processing", [S.RESERVATION_PENDING]: "processing", [S.RESERVATION_CONFIRMED]: "processing",
  // uncertain / queued-release states stay "processing" (never success, never "ended" until a worker proves the outcome)
  [S.RESERVATION_UNKNOWN]: "processing", [S.CAPTURE_UNKNOWN]: "processing", [S.RESERVATION_FAILED]: "processing", [S.CAPTURE_FAILED]: "processing",
  [S.TEST_CLEANUP_PENDING]: "processing",
  [S.AUTHORIZATION_RELEASED]: "ended", [S.CANCELLED]: "ended", [S.PAYMENT_FAILED]: "ended", [S.PAYMENT_EXPIRED]: "ended", [S.EXPIRED]: "ended",
  [S.VALIDATION_FAILED]: "ended", [S.RECONCILIATION_REQUIRED]: "needs_review"
});
/** bookingProgress(intent) → frozen { stage: BOOKING_STAGES member, bookingRef: string | null }. Pure; never throws. */
export function bookingProgress(intent) {
  const out = (stage, bookingRef = null) => Object.freeze({ stage, bookingRef });
  if (!isObj(intent) || typeof intent.status !== "string") return out("needs_review");
  // DEP1: "paid" means the plan's checkout charge (the full total, or the deposit)
  const total = isObj(intent.price) && Number.isSafeInteger(intent.price.finalTotalMinor) && intent.price.finalTotalMinor > 0 ? chargeNowMinor(intent) : null;
  const captured = isObj(intent.payment) && Number.isSafeInteger(intent.payment.capturedMinor) ? intent.payment.capturedMinor : null;
  if (intent.status === S.PAYMENT_CAPTURED) return total !== null && captured === total ? out("payment_received_finalizing") : out("needs_review");
  if (intent.status === S.CONFIRMED) {
    const rid = isObj(intent.reservation) ? providerId(intent.reservation.reservationId) : null;
    const och = providerId(intent.offlineChargeId);
    const ref = typeof intent.ref === "string" && BOOKING_REF_RE.test(intent.ref) ? intent.ref : null;
    return rid !== null && och !== null && ref !== null && total !== null && captured === total ? out("complete", ref) : out("needs_review");
  }
  return Object.hasOwn(STAGE_OF, intent.status) ? out(STAGE_OF[intent.status]) : out("needs_review");
}

/**
 * C118 (0027 draft): the guest projection of an owner-recorded MANUAL cancellation, read through booking.external_cancellation_public
 * (runtime role, EXECUTE only; no attestation / evidence / admin field ever reaches here). THREE explicit outcomes:
 *   { kind: "none" }                          a valid single row whose value is SQL null (no record), or a VERIFIED pre-0027 schema
 *   { kind: "cancelled", refundStatus }       a valid object: exactly { cancelled: true, refundStatus: <allowed label> }
 *   { kind: "unreadable" }                    anything else: missing / extra row, missing alias, malformed value, or any query error
 * 42883 (undefined_function) is "pre-0027" ONLY when a second read proves the projection function itself does not exist; an undefined
 * function raised INSIDE an existing projection is unreadable. Never throws; diagnostics stay internal.
 */
const PROJECTION_KEYS = ["cancelled", "refundStatus"];
export async function externalCancellationOf(pool, intentId) {
  const UNREADABLE = Object.freeze({ kind: "unreadable" });
  let res;
  try {
    res = await pool.query("SELECT booking.external_cancellation_public($1) AS x", [intentId]);
  } catch (e) {
    if (e && e.code === "42883") {
      try {
        const r = await pool.query("SELECT to_regprocedure('booking.external_cancellation_public(uuid)') IS NULL AS absent");
        if (Array.isArray(r?.rows) && r.rows.length === 1 && r.rows[0]?.absent === true) return Object.freeze({ kind: "none" });   // genuinely pre-0027
      } catch { /* the capability could not be verified */ }
    }
    return UNREADABLE;
  }
  if (!res || !Array.isArray(res.rows) || res.rows.length !== 1 || !isObj(res.rows[0]) || !Object.hasOwn(res.rows[0], "x")) return UNREADABLE;
  const x = res.rows[0].x;
  if (x === null) return Object.freeze({ kind: "none" });
  if (!isObj(x) || Array.isArray(x)) return UNREADABLE;
  const keys = Object.keys(x).sort();
  if (keys.length !== 2 || keys[0] !== PROJECTION_KEYS[0] || keys[1] !== PROJECTION_KEYS[1]) return UNREADABLE;
  if (x.cancelled !== true || typeof x.refundStatus !== "string" || !REFUND_STATUSES.includes(x.refundStatus)) return UNREADABLE;
  return Object.freeze({ kind: "cancelled", refundStatus: x.refundStatus });
}
/** C118: the guest-facing reply for a confirmed booking the host cancelled. The booking ref is the guest's own; the refund is a separate label. */
export function cancelledProjection(intent, xc) {
  const ref = typeof intent.ref === "string" && BOOKING_REF_RE.test(intent.ref) ? intent.ref : null;
  if (!xc || xc.kind !== "cancelled" || intent.status !== S.CONFIRMED || !REFUND_STATUSES.includes(xc.refundStatus)) return null;
  return { status: "booking_cancelled", bookingProgress: Object.freeze({ stage: "cancelled", bookingRef: ref, refundStatus: xc.refundStatus }) };
}

/** GET /api/checkout/intents (Bearer) — READ-ONLY; C98 adds `bookingProgress` (existing fields unchanged); C118 projects a host cancellation */
export async function intentStatus(ctx, intentId) {
  const intent = await loadIntent(ctx.pool, intentId);
  const xc = await externalCancellationOf(ctx.pool, intentId);
  if (xc.kind !== "none") {
    const c = xc.kind === "cancelled" ? cancelledProjection(intent, xc) : null;
    // unreadable, or a record we cannot project safely: never shown as a live booking; no ref, no refund claim
    if (!c) return reply(200, { status: "under_review", quoteExpiresAt: iso(intent.quoteExpiresAt), price: priceSummary(intent.price),
      bookingProgress: Object.freeze({ stage: "needs_review", bookingRef: null }) });
    return reply(200, { status: c.status, quoteExpiresAt: iso(intent.quoteExpiresAt), price: priceSummary(intent.price), bookingProgress: c.bookingProgress });
  }
  const plan = planSummary(intent);                                                    // DEP1: present only for a deposit booking
  // DEP1: while the guest has not sent the details, a reload still learns the deposit offer (only when one exists)
  const offer = intent.status === S.PRICE_CONFIRMED ? payOptions(ctx, intent) : null;
  return reply(200, { status: publicStatus(intent), quoteExpiresAt: iso(intent.quoteExpiresAt), price: priceSummary(intent.price), bookingProgress: bookingProgress(intent),
    ...(plan ? { payPlan: plan } : {}), ...(offer && offer.depositAvailable ? { payOptions: offer } : {}) });
}

/**
 * M1 (manage booking, owner decision 2026-11-27): POST /api/checkout/intent-step {step:"lookup", ref, email} (NO bearer) -- READ-ONLY view of
 * the guest's own booking, found by booking ref + the e-mail given at checkout (the airline model). Shown ONLY for a booking that is complete
 * or that the host cancelled; every other intent (unpaid, in progress, ended, under review, unreadable cancellation record) answers the SAME
 * 404 as an unknown ref or a wrong e-mail, so the reply never reveals that a ref exists. The body carries the stay and the server price only:
 * no guest name, contact, token, payment, reservation or operation identifier.
 */
export const BOOKING_NOT_FOUND = Object.freeze({ http: 404, body: Object.freeze({ code: "BOOKING_NOT_FOUND" }) });
/** XC2: the refunded amount of a cancelled booking (0035 booking.external_refund_public). Any problem, an absent function or an odd value
 *  is simply "no amount": the page then shows the refund status text alone, exactly as before. */
async function refundedAmountOf(pool, intentId) {
  try {
    const x = (await pool.query("SELECT booking.external_refund_public($1) AS x", [intentId])).rows[0].x;
    if (x === null || typeof x !== "object" || !Number.isSafeInteger(x.refundedMinor) || x.refundedMinor <= 0 || typeof x.currency !== "string" || !/^[A-Z]{3}$/.test(x.currency)) return null;
    return Object.freeze({ amountMinor: x.refundedMinor, currency: x.currency });
  } catch { return null; }
}
const balanceView = async (ctx, intent, who) => {
  if (planOf(intent) !== "deposit" || !who) return {};
  const bal = await balanceOf(ctx.pool, intent.id, who); return bal ? { balance: bal } : {};
};
export async function lookupBooking(ctx, intentId, who = null) {
  const intent = await loadIntent(ctx.pool, intentId);
  if (!intent) return BOOKING_NOT_FOUND;
  const xc = await externalCancellationOf(ctx.pool, intentId);
  let progress;
  if (xc.kind === "cancelled") { const c = cancelledProjection(intent, xc); if (!c) return BOOKING_NOT_FOUND; progress = c.bookingProgress; }
  else if (xc.kind !== "none") return BOOKING_NOT_FOUND;
  else progress = bookingProgress(intent);
  if ((progress.stage !== "complete" && progress.stage !== "cancelled") || progress.bookingRef === null) return BOOKING_NOT_FOUND;
  const refund = progress.stage === "cancelled" ? await refundedAmountOf(ctx.pool, intentId) : null;                // XC2: null = no amount to show
  return reply(200, { booking: { ref: progress.bookingRef, stage: progress.stage, refundStatus: progress.stage === "cancelled" ? progress.refundStatus : null, refund,
    listingId: intent.listingId, from: intent.from, to: intent.to, guests: intent.guests, price: priceSummary(intent.price),
    ...(planSummary(intent) ? { payPlan: planSummary(intent) } : {}), ...(await balanceView(ctx, intent, who)) } });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// DEP1 stage 2: the balance of a deposit booking. Manage booking shows its state; when the saved card was declined, "Pay the balance"
// opens a Stripe Checkout page for exactly the balance (automatic capture). The pipeline runner reads that session and records the payment.
const BALANCE_PUBLIC_STATES = Object.freeze({ scheduled: "scheduled", claimed: "scheduled", paid: "paid", failed: "due", cancelled: "cancelled" });
/** the guest view of the balance (null when there is none, or 0038 is not applied). The runtime role cannot read the table: it reads
 *  through booking.balance_link_lookup (SECURITY DEFINER), by the same booking ref + e-mail the guest gave to look the booking up. */
export async function balanceOf(pool, intentId, who) {
  try {
    const b = (await pool.query("SELECT booking.balance_link_lookup($1, $2) AS x", [who.ref, who.email])).rows[0].x;
    if (!b || b.intentId !== intentId || !Object.hasOwn(BALANCE_PUBLIC_STATES, b.state)) return null;
    return Object.freeze({ status: BALANCE_PUBLIC_STATES[b.state], amountMinor: Number(b.amountMinor), dueOn: b.dueOn });
  } catch { return null; }
}
const LINK_TTL_S = 23 * 3600;
export async function payBalance(ctx, intentId, body) {
  const NOT_DUE = { http: 409, body: { code: "BALANCE_NOT_PAYABLE" } };
  let b;
  try { b = (await ctx.pool.query("SELECT booking.balance_link_lookup($1, $2) AS x", [body.ref, body.email])).rows[0].x; } catch { return reply(503, { code: "UNAVAILABLE" }); }
  if (!b || b.intentId !== intentId) return BOOKING_NOT_FOUND;
  if (b.state !== "failed") return NOT_DUE;
  const mode = modeOf(ctx);
  const stripe = await ctx.stripe();
  // an open session for this balance is handed out again; a completed one is never replaced (the runner records it)
  if (typeof b.linkSessionId === "string" && b.linkSessionId) {
    let s = null; try { s = await stripe.checkout.sessions.retrieve(b.linkSessionId); } catch { s = null; }
    if (s && s.livemode === (mode === "live") && s.metadata && s.metadata.mv_intent_id === intentId && s.metadata.mv_balance === "1") {
      if (s.status === "complete") return reply(409, { code: "BALANCE_PAYMENT_RECEIVED" });
      if (s.status === "open" && s.amount_total === b.amountMinor && typeof s.url === "string" && /^https:\/\/checkout\.stripe\.com\//.test(s.url)) return reply(200, { checkoutUrl: s.url });
    }
  }
  let customer;
  try { const pi = await stripe.paymentIntents.retrieve(b.depositPi); customer = typeof pi.customer === "string" ? pi.customer : pi.customer && pi.customer.id; } catch { customer = null; }
  // back to Manage booking on the same site as the checkout (MV_CHECKOUT_RETURN_URL is the checkout page on this deployment's origin)
  let origin = "https://book.micasadirect.com";
  try { if (ctx.env && typeof ctx.env.MV_CHECKOUT_RETURN_URL === "string") origin = new URL(ctx.env.MV_CHECKOUT_RETURN_URL).origin; } catch { /* the default */ }
  const back = `${origin}/manage.html#${b.ref}`;
  const metadata = { mv_intent_id: intentId, mv_balance: "1", mv_ref: b.ref };
  let s;
  try {
    s = await stripe.checkout.sessions.create({ mode: "payment", payment_method_types: ["card"],
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: b.amountMinor, product_data: { name: `MiCasaDirect balance - booking ${b.ref}` } } }],
      ...(typeof customer === "string" && /^cus_/.test(customer) ? { customer } : {}),
      payment_intent_data: { metadata }, metadata, client_reference_id: intentId,
      expires_at: Math.floor(ctx.now / 1000) + LINK_TTL_S, success_url: `${origin}/manage.html?balance=paid#${b.ref}`, cancel_url: `${back}` },   // paid: a thank-you, not the empty form
      { idempotencyKey: `bal-link:${intentId}:${Math.floor(ctx.now / 600000)}` });
  } catch { return reply(502, { code: "PAYMENT_PROVIDER_ERROR" }); }
  if (!s || typeof s.id !== "string" || !/^cs_(test|live)_/.test(s.id) || s.livemode !== (mode === "live") || typeof s.url !== "string") return reply(502, { code: "PAYMENT_PROVIDER_ERROR" });
  let rec = false;
  try { rec = (await ctx.pool.query("SELECT booking.balance_link_record($1, $2) AS ok", [intentId, s.id])).rows[0].ok === true; } catch { rec = false; }
  if (!rec) return reply(409, { code: "BALANCE_NOT_PAYABLE" });
  return reply(200, { checkoutUrl: s.url });
}

const DETAILS_KEYS = new Set(["step", "firstName", "lastName", "email", "phone", "termsVersion", "payPlan", "lang"]);   // ES3: + lang
/** POST /api/checkout/intent-step {step:"details", ...} (Bearer) */
export async function submitDetails(ctx, intentId, body) {
  for (const k of Object.keys(body)) if (!DETAILS_KEYS.has(k)) return reply(400, { code: "UNKNOWN_FIELD" });
  if (body.termsVersion !== ctx.config.termsVersion) return reply(400, { code: "TERMS_VERSION_MISMATCH" });
  // ES3: the language the guest booked in (e-mails follow it); only "en" or "es", English when absent
  if (body.lang !== undefined && body.lang !== "en" && body.lang !== "es") return reply(400, { code: "LANG_INVALID" });
  const lang = body.lang === "es" ? "es" : "en";
  const guest = { firstName: body.firstName, lastName: body.lastName, email: body.email, ...(body.phone != null ? { phone: body.phone } : {}) };
  // DEP1: "deposit" only when switched on and the stay is eligible TODAY (the database checks it again); anything else is refused
  let payPlan = "full";
  if (body.payPlan !== undefined && body.payPlan !== "full") {
    if (body.payPlan !== "deposit") return reply(400, { code: "PAY_PLAN_INVALID" });
    if (!depositOn(ctx)) return reply(409, { code: "DEPOSIT_NOT_AVAILABLE" });
    const cur = await loadIntent(ctx.pool, intentId);
    if (!cur || !cur.price || !depositEligible({ today: todayOf(ctx), arrival: cur.from, totalMinor: cur.price.finalTotalMinor })) return reply(409, { code: "DEPOSIT_NOT_AVAILABLE" });
    payPlan = "deposit";
  }
  const r = await collectGuestDetails(ctx.pool, intentId, guest, { now: ctx.now, termsVersion: body.termsVersion, payPlan, lang });
  if (!r.ok) {
    if (/^GUEST_/.test(r.error || "")) return reply(400, { code: r.error });
    if (r.error === "QUOTE_EXPIRED") return reply(409, { code: "QUOTE_EXPIRED" });
    if (r.error === "DEPOSIT_NOT_ELIGIBLE") return reply(409, { code: "DEPOSIT_NOT_AVAILABLE" });
    return reply(409, { code: "NOT_ALLOWED_IN_STATE" });
  }
  const plan = planSummary(r.intent);                                                  // DEP1: the split, so the pay step can show it
  return reply(200, { status: publicStatus(r.intent), ...(plan ? { payPlan: plan } : {}) });
}

const CONFLICT_CODES = new Set(["QUOTE_EXPIRED", "NOT_READY_FOR_PAYMENT", "NOT_FOUND", "CHECKOUT_CREATE_IN_PROGRESS", "CHECKOUT_CREATE_UNRESOLVED",
  "SESSION_NOT_REUSABLE", "SESSION_EXPIRED_NOT_REUSABLE", "DATES_CLAIMED", "RECORDED_SESSION_NOT_BOUND", "RECORDED_SESSION_NOT_OPEN",
  "RECORDED_SESSION_AMOUNT_MISMATCH", "RECORDED_SESSION_EXPIRY_INVALID", "RECORDED_SESSION_ID_INVALID", "CHECKOUT_ALREADY_PREPARED", "ILLEGAL_TRANSITION"]);
const UNAVAILABLE_CODES = new Set(["DATABASE_NOT_TEST", "INTENT_ENVIRONMENT_NOT_TEST", "ACCOUNT_MISMATCH", "ACCOUNT_READ_FAILED", "PRODUCTION_REFUSED", "ENVIRONMENT_NOT_ALLOWED",
  "NOT_ENABLED", "TEST_KEY_REQUIRED", "WEBHOOK_SECRET_REQUIRED", "ACCOUNT_ID_REQUIRED", "DATABASE_URL_REQUIRED", "DATABASE_CA_REQUIRED"]);

/**
 * A reused session is handed out again only after a FRESH server read shows it is the same open, unexpired TEST session
 * bound to this intent and its payment attempt, for exactly the attempt's amount and currency.
 */
export async function reusableSessionUrl(pool, stripe, intentId, sessionId, now, mode = "test") {
  if (mode !== "test" && mode !== "live") return null;
  if (!isSessionIdForMode(sessionId, mode)) return null;
  const a = await findAttemptBySession(pool, sessionId);
  if (!a || a.intent_id !== intentId || a.status !== "open") return null;
  let s;
  try { s = await stripe.checkout.sessions.retrieve(sessionId); } catch { return null; }
  if (!isObj(s) || s.object !== "checkout.session" || s.id !== sessionId || s.livemode !== (mode === "live") || s.mode !== "payment" || s.status !== "open") return null;
  if (s.client_reference_id !== intentId || !isObj(s.metadata) || s.metadata.mv_intent_id !== intentId || s.metadata.mv_payment_attempt_id !== a.id) return null;
  if (s.amount_total !== Number(a.amount_minor) || typeof s.currency !== "string" || s.currency.toUpperCase() !== String(a.currency).trim()) return null;
  if (!Number.isSafeInteger(s.expires_at) || !(s.expires_at * 1000 > now)) return null;
  if (a.session_expires_at && new Date(a.session_expires_at).getTime() !== s.expires_at * 1000) return null;
  if (typeof s.url !== "string" || !/^https:\/\/checkout\.stripe\.com\//.test(s.url)) return null;
  return s.url;
}

/** POST /api/checkout/intent-step {step:"pay"} (Bearer) */
export async function payIntent(ctx, intentId, body) {
  if (Object.keys(body).some((k) => k !== "step")) return reply(400, { code: "UNKNOWN_FIELD" });
  // GV2: a voucher price may only be paid while this checkout still holds the voucher; paying commits it (atomic in the database)
  const before = await loadIntent(ctx.pool, intentId);
  if (before && before.price && before.price.voucherMinor !== undefined) {
    let locked = false;
    try { locked = (await ctx.pool.query("SELECT booking.gift_voucher_lock($1) AS ok", [intentId])).rows[0].ok === true; } catch { return reply(503, { code: "VOUCHER_UNAVAILABLE" }); }
    if (!locked) return reply(409, { code: "VOUCHER_IN_USE" });
  }
  const stripe = await ctx.stripe();
  const r = await startTestCheckout(ctx.pool, intentId, { env: ctx.env, stripe, now: ctx.now, accountCache: ctx.accountCache });
  if (!r.ok) {
    const code = String(r.error || "UNKNOWN");
    if (CONFLICT_CODES.has(code)) return reply(409, { code });
    if (UNAVAILABLE_CODES.has(code)) return reply(503, { code: "PAYMENT_UNAVAILABLE" });
    return reply(502, { code: /^[A-Z0-9_]{1,64}$/.test(code) ? code : "PAYMENT_PROVIDER_ERROR" });
  }
  const intent = await loadIntent(ctx.pool, intentId);
  let url = !r.reused && typeof r.url === "string" ? r.url : null;
  if (!url) url = await reusableSessionUrl(ctx.pool, stripe, intentId, r.sessionId, ctx.now, modeOf(ctx));
  if (!url) return reply(409, { code: "SESSION_NOT_REUSABLE" });
  return reply(200, { status: publicStatus(intent), checkoutUrl: url });
}

/**
 * POST /api/checkout/intent-step {step:"release"} (Bearer). TEST release REQUEST only: E3 TEST_RELEASE_REQUESTED via
 * repo.requestTestRelease (DB-bound intent / PaymentIntent, in-transaction guards, one queued void). No provider call here.
 * 202 + "release_requested": the request is recorded; the hold stays until the cleanup worker proves the void.
 */
export async function releaseIntent(ctx, intentId, body) {
  if (Object.keys(body).length !== 1 || body.step !== "release") return reply(400, { code: "UNKNOWN_FIELD" });
  if (ctx.config.testRelease !== true) return reply(404, { code: "NOT_FOUND" });          // defence in depth (the HTTP layer refuses first)
  const r = await requestTestRelease(ctx.pool, intentId, { now: ctx.now });
  if (!r.ok) {
    if (r.error === "NOT_AUTHORIZED") return reply(409, { code: "NOT_AUTHORIZED_YET" });
    if (r.error === "NOT_FOUND") return reply(409, { code: "NOT_ALLOWED_IN_STATE" });
    const code = String(r.error || "");
    return reply(409, { code: /^TEST_RELEASE_[A-Z_]{1,40}$/.test(code) ? code : "NOT_ALLOWED_IN_STATE" });
  }
  return reply(202, { status: publicStatus(r.intent), release: "REQUESTED" });
}
