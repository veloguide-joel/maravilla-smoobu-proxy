// scripts/mv-pipeline-wiring.mjs — P2c-3: provider wiring for scripts/mv-pipeline.mjs (deps.buildPhases).
//
// For ONE booking it builds the three phases the coordinator needs, with executors BOUND to that booking's listing, stay, reference,
// amount and (once known) reservation id, through the accepted adapters only:
//   scripts/e7-connected/real-exchange.mjs      the HTTPS exchange (fixed provider origins, no redirects, bounded bytes)
//   scripts/e7-connected/http-transports.mjs    the Hostaway / Stripe request allowlists and credential handling
//   scripts/e7-connected/executor-adapters.mjs  createPhaseExecutors: the exact executor key set per phase, bound to the booking
// Executors are late-bound exactly like the proven runner does: reservation first; capture and recording only once the reservation id is
// durable (re-bound from fresh persisted facts after every coordinator step). An unbound executor throws; it never reaches a provider.
//
// The Stripe transport is chosen by mode: TEST admits a TEST secret key only; LIVE admits a restricted live key only and requires
// livemode === true on every PaymentIntent reply. No value of any credential is ever logged, returned or stored here.
import { loadIntent } from "../lib/booking-db/repo.js";
import { validateAdapterConfig } from "../lib/hostaway-reservations.js";
import { captureKey } from "../lib/checkout/intent-state.js";
import { createPhaseExecutors } from "./e7-connected/executor-adapters.mjs";
import { createE7HostawaySend, createE7StripeTestSend, createE7StripeLiveSend } from "./e7-connected/http-transports.mjs";
import { createE7RealExchange } from "./e7-connected/real-exchange.mjs";
import { runNotificationStep, NOTIFICATION_V2_OPTION_KEY, NOTIFICATION_PROVIDER_OPTION_KEY, NOTIFICATION_COPY_OPTION_KEY, NOTIFICATION_HOME_OPTION_KEY } from "../lib/booking-db/notification-worker.js";
import { homeNameFor } from "../lib/checkout/home-names.js";
import { guestLangOf } from "../lib/checkout/guest-lang.js";
import { renderCancellationNotice, renderOwnerNote } from "../lib/checkout/cancellation-notice-copy.js";
import { createResendNotificationExecutor } from "../lib/notify/resend-notification-executor.js";
import { createHostawayConversationExecutor, findReservationConversation } from "../lib/notify/hostaway-conversation-executor.js";
import { createResendExchange } from "./e7-resend/resend-exchange.mjs";
import { chargeNowMinor } from "../lib/checkout/intent-state.js";
import { guestCopy } from "../lib/notify/guest-copy.js";

export const WIRING_VERSION = "mv-pipeline-wiring-v1";
export const STRIPE_API_VERSION = "2026-01-28.clover";            // the version the proven runner pins
export const CHANNEL_ID = 2000;
export const PAYMENT_METHOD = "credit_card";

const { freeze } = Object;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export class WiringRefusal extends Error { constructor(code) { super("WIRING_REFUSED"); this.name = "WiringRefusal"; this.code = code; } }
const refuse = (code) => { throw new WiringRefusal(code); };

const TEST_KEY_RE = /^sk_test_[A-Za-z0-9]{1,247}$/;
const LIVE_KEY_RE = /^rk_live_[A-Za-z0-9]{8,200}$/;
const ACCT_RE = /^acct_[A-Za-z0-9]{1,64}$/;
const LABEL_RE = /^[A-Za-z0-9._:-]{1,80}$/;

/** Static checks, before anything is built. The Stripe key's kind must match the mode; values are never echoed. */
export function validateWiringOptions(o) {
  if (!isObj(o)) refuse("OPTIONS_INVALID");
  if (o.mode !== "test" && o.mode !== "live") refuse("MODE_INVALID");
  if (typeof o.stripeKey !== "string" || typeof o.hostawayToken !== "string" || !o.hostawayToken || o.hostawayToken.length > 4096) refuse("CREDENTIAL_INVALID");
  const isTestKey = TEST_KEY_RE.test(o.stripeKey); const isLiveKey = LIVE_KEY_RE.test(o.stripeKey);
  if (!isTestKey && !isLiveKey) refuse("CREDENTIAL_INVALID");
  if ((o.mode === "test") !== isTestKey) refuse("KEY_MODE_MISMATCH");
  if (typeof o.stripeAccountId !== "string" || !ACCT_RE.test(o.stripeAccountId)) refuse("ACCOUNT_ID_INVALID");
  if (!Number.isSafeInteger(o.refFieldId) || o.refFieldId <= 0) refuse("REF_FIELD_INVALID");
  if (typeof o.timeZone !== "string" || !/^[A-Za-z_]+\/[A-Za-z_]+$/.test(o.timeZone)) refuse("TIME_ZONE_INVALID");
  if (typeof o.accountRef !== "string" || !LABEL_RE.test(o.accountRef) || typeof o.runId !== "string" || !LABEL_RE.test(o.runId)) refuse("LABEL_INVALID");
  if (!o.pool || typeof o.pool.query !== "function") refuse("POOL_REQUIRED");
  return true;
}

const GUEST_SQL = "SELECT g.first_name, g.last_name, g.email FROM booking.intent_guests g WHERE g.intent_id = $1";
const CREATE_SQL = "SELECT state, result_ref FROM booking.external_operations WHERE intent_id = $1 AND op_type = 'hostaway.create_reservation' ORDER BY created_at, id";

/**
 * createWiring({ mode, pool, stripeKey, hostawayToken, stripeAccountId, refFieldId, timeZone, accountRef, runId, exchanges? })
 *   -> { buildPhases(intentRef, cfg) -> { phases, env, clock, recordingClock, hooks } }
 * exchanges ({ stripe, hostaway }: request -> reply) is injectable for tests; by default the accepted real HTTPS exchange.
 */
export function createWiring(o) {
  validateWiringOptions(o);
  const { pool, stripeAccountId, refFieldId, timeZone, accountRef, runId } = o;
  const xs = o.exchanges ? { ok: true, exchange: o.exchanges.stripe } : createE7RealExchange({ provider: "stripe" });
  const xh = o.exchanges ? { ok: true, exchange: o.exchanges.hostaway } : createE7RealExchange({ provider: "hostaway" });
  if (!xs || xs.ok !== true || !xh || xh.ok !== true) refuse("EXCHANGE_INVALID");
  const sk = o.stripeKey; const ht = o.hostawayToken;
  const ts = (o.mode === "live" ? createE7StripeLiveSend : createE7StripeTestSend)({ exchange: xs.exchange, credential: () => sk, accountId: stripeAccountId, apiVersion: STRIPE_API_VERSION });
  const th = createE7HostawaySend({ exchange: xh.exchange, credential: () => ht });
  if (!ts || ts.ok !== true || !th || th.ok !== true) refuse("TRANSPORT_INVALID");
  const hostawaySend = (req, opts) => th.transport.send(req, opts);
  const stripeSend = (call, opts) => ts.transport.send(call, opts);
  const LABEL = freeze({ accountRef, clientSnapshotId: runId });

  async function buildPhases(intentRef, cfg) {
    const id = intentRef.id; const listingId = intentRef.listingId;
    const lc = cfg.listings.get(listingId);
    if (!lc) refuse("LISTING_NOT_CONFIGURED");
    const first = await loadIntent(pool, id);
    if (!first || first.ref !== intentRef.ref || first.listingId !== listingId || !first.price || !first.payment) refuse("INTENT_NOT_BOUND");
    if (first.price.currency !== lc.currency) refuse("CURRENCY_MISMATCH");
    const g = (await pool.query(GUEST_SQL, [id])).rows;
    if (g.length !== 1 || typeof g[0].email !== "string" || typeof g[0].first_name !== "string" || typeof g[0].last_name !== "string") refuse("GUEST_NOT_FOUND");
    const guest = freeze({ email: g[0].email, firstName: g[0].first_name, lastName: g[0].last_name });
    const total = first.price.finalTotalMinor; const pi = first.payment.paymentIntentId;
    const paidNow = chargeNowMinor(first);                       // DEP1: capture + Hostaway recording carry the checkout charge; the reservation the full total
    const common = { listingId, arrivalDate: first.from, departureDate: first.to, ref: first.ref };
    const bound = { res: null, resId: undefined, cap: null, rec: null, rid: null };
    const must = (bx) => { if (!bx || bx.ok !== true) refuse(`EXECUTOR_BINDING_REFUSED`); return bx.executors; };
    const bindReservation = (rid) => {
      bound.res = must(createPhaseExecutors({ phase: rid === null ? "reservation" : "reservation-recovery",
        binding: { ...common, guests: first.guests, totalMinor: total, currency: lc.currency, refFieldId, guest, reservationId: rid }, hostaway: { send: hostawaySend } }));
      bound.resId = rid;
    };
    const bindAfterReservation = (rid) => {
      bound.cap = must(createPhaseExecutors({ phase: "capture", binding: { ...common, reservationId: rid, accountId: stripeAccountId, paymentIntentId: pi, amountMinor: paidNow,
        captureIdempotencyKey: captureKey(id, pi, 1) }, hostaway: { send: hostawaySend }, stripe: { send: stripeSend } }));
      bound.rec = must(createPhaseExecutors({ phase: "recording", binding: { listingId, reservationId: rid, intentId: id, amountMinor: paidNow, paymentMethod: PAYMENT_METHOD,
        accountRef, clientSnapshotId: runId }, hostaway: { send: hostawaySend } }));
      bound.rid = rid;
    };
    /** bind from FRESH persisted facts: the adopted reservation id, else the one succeeded create's id, else none */
    const rebind = async () => {
      const i = await loadIntent(pool, id);
      const creates = (await pool.query(CREATE_SQL, [id])).rows;
      if (creates.length > 1) refuse("FACTS_INCONSISTENT");
      const adopted = i.reservation ? String(i.reservation.reservationId) : null;
      const created = creates.length === 1 && creates[0].state === "succeeded" && creates[0].result_ref ? String(creates[0].result_ref) : null;
      if (adopted && created && adopted !== created) refuse("FACTS_INCONSISTENT");
      const rid = adopted ?? created;
      if (bound.res === null || bound.resId !== rid) bindReservation(rid);
      if (adopted && bound.rid !== adopted) bindAfterReservation(adopted);          // capture / recording only for a VERIFIED (adopted) reservation
    };
    const via = (slot, key, sub = null) => async (...a) => {
      const ex = bound[slot]; const fn = ex ? (sub ? ex[key] && ex[key][sub] : ex[key]) : null;
      if (typeof fn !== "function") { const e = new Error("executor unbound"); e.code = "EXECUTOR_UNBOUND"; throw e; }
      return Reflect.apply(fn, sub ? ex[key] : undefined, a);
    };
    const proxies = {
      reservation: freeze({ pricing: freeze({ get: via("res", "pricing", "get"), post: via("res", "pricing", "post") }), lookupPage: via("res", "lookupPage"),
        retrieveReservation: via("res", "retrieveReservation"), createReservation: via("res", "createReservation") }),
      capture: freeze({ retrieveAccount: via("cap", "retrieveAccount"), retrievePaymentIntent: via("cap", "retrievePaymentIntent"),
        capturePaymentIntent: via("cap", "capturePaymentIntent"), retrieveReservation: via("cap", "retrieveReservation"), lookupPage: via("cap", "lookupPage") }),
      recording: freeze({ label: LABEL, retrieveReservation: via("rec", "retrieveReservation"), listOfflineCharges: via("rec", "listOfflineCharges"),
        createOfflineCharge: via("rec", "createOfflineCharge") })
    };
    await rebind();
    const adapterConfig = validateAdapterConfig({ allowedListingIds: [listingId], refFieldId, channelId: CHANNEL_ID, currency: lc.currency });
    const listings = new Map([[listingId, { currency: lc.currency, timeZone }]]);
    const recCfg = freeze({ accountRef, channelId: CHANNEL_ID, currency: lc.currency, listingId, paymentMethod: PAYMENT_METHOD, refFieldId });
    const env = freeze({ VERCEL_ENV: "development", MV_E7_TEST_PIPELINE_COORDINATOR: "enabled", MV_E7_RESERVATION_WORKER: "enabled", MV_E7_CAPTURE_WORKER: "enabled",
      MV_E7_RECORDING_WORKER: "enabled", DIRECT_DISCOUNT_BPS: String(first.price.rateBps),
      // direct-v2: reproduce the stored price with the stored channel markup (absent on older bookings).
      ...(Number.isInteger(first.price.markupBps) ? { DIRECT_REFERENCE_MARKUP_BPS: String(first.price.markupBps), DIRECT_DISCOUNT_FEES: first.price.discountFees === true ? "1" : "0" } : {}) });
    return { env, clock: Date.now, recordingClock: Date.now, hooks: { afterStep: rebind },
      phases: { reservation: { adapterConfig, listings, executors: proxies.reservation },
        capture: { adapterConfig, listings, executors: proxies.capture, stripeAccountId },
        recording: { listings: new Map([[listingId, recCfg]]), executors: proxies.recording } } };
  }
  /**
   * XC1: ONE read of ONE reservation (GET /v1/reservations/{id}, the transport's allowlisted read form). Returns only what Hostaway says
   * its status is: { kind: "cancelled" | "active" | "unknown" }. Any transport fault, non-200 reply or reply for another reservation is
   * "unknown" -- never "cancelled". No write, no retry.
   */
  async function readReservationStatus(reservationId) {
    if (typeof reservationId !== "string" || !/^[0-9]{1,12}$/.test(reservationId)) return freeze({ kind: "unknown" });
    let r;
    try { r = await hostawaySend({ method: "GET", path: `/v1/reservations/${reservationId}`, query: {} }, { signal: AbortSignal.timeout(15000) }); } catch { return freeze({ kind: "unknown" }); }
    const j = r && r.httpStatus === 200 ? r.json : null;
    if (!isObj(j) || j.status !== "success" || !isObj(j.result) || String(j.result.id) !== reservationId || typeof j.result.status !== "string") return freeze({ kind: "unknown" });
    return freeze({ kind: j.result.status === "cancelled" ? "cancelled" : "active" });
  }
  /**
   * XC2: ONE read of ONE PaymentIntent with its charge (the transport's allowlisted read form). Returns what Stripe says has been
   * refunded on that charge: { kind: "none" } | { kind: "refunded", amountMinor, chargeRef } | { kind: "unknown" }. No write, no retry.
   */
  async function readRefund(paymentIntentId) {
    if (typeof paymentIntentId !== "string" || !/^pi_[A-Za-z0-9_]{1,250}$/.test(paymentIntentId)) return freeze({ kind: "unknown" });
    let o;
    try { o = await stripeSend({ op: "paymentIntents.retrieve", id: paymentIntentId, params: { expand: ["latest_charge"] } }, { signal: AbortSignal.timeout(15000) }); } catch { return freeze({ kind: "unknown" }); }
    const ch = isObj(o) ? o.latest_charge : null;
    if (!isObj(ch) || typeof ch.id !== "string" || !/^(ch|py)_[A-Za-z0-9]{1,100}$/.test(ch.id) || ch.currency !== "usd"
        || !Number.isSafeInteger(ch.amount_refunded) || ch.amount_refunded < 0) return freeze({ kind: "unknown" });
    return ch.amount_refunded === 0 ? freeze({ kind: "none" }) : freeze({ kind: "refunded", amountMinor: ch.amount_refunded, chargeRef: ch.id });
  }
  return freeze({ buildPhases, readReservationStatus, readRefund, hostawaySend });   // DEP1: the balance step records through the same transport
}

// ---------------------------------------------------------------------------------------------------------------------
// XC2: cancellation / refund e-mails (deps.sendNotice). The database decides who may be e-mailed and that it happens at most once
// (0035 claim: recipient scope by database marker, one row per booking per kind). The runner passes only facts it verified with the
// provider in THIS run; for a refund the claimed amount must equal the amount just read from Stripe, or nothing is sent.
export const NOTICE_SENDER = "MiCasaDirect <bookings@mail.micasadirect.com>";
export const NOTICE_REPLY_TO = "info@micasadirect.com";
export const NOTICE_OWNER_TO = freeze({ live: "info@micasadirect.com", test: "delivered@resend.dev" });
const RESEND_URL = "https://api.resend.com/emails";
/**
 * createNoticeWiring({ mode, pool, resendKey, workerId, fetch? }) -> { sendNotice(kind, intentId, listingId, verifiedMinor?) -> { outcome, code? } }
 * outcome: "sent" | "skipped" (already done / busy / nothing to say) | "held" (the database holds it) | "attention"
 */
export function createNoticeWiring(o) {
  if (!isObj(o) || (o.mode !== "test" && o.mode !== "live")) refuse("MODE_INVALID");
  if (typeof o.resendKey !== "string" || !RESEND_KEY_RE.test(o.resendKey)) refuse("CREDENTIAL_INVALID");
  if (!o.pool || typeof o.pool.query !== "function") refuse("POOL_REQUIRED");
  if (typeof o.workerId !== "string" || !/^[A-Za-z0-9._:-]{1,80}$/.test(o.workerId)) refuse("LABEL_INVALID");
  const { mode, pool, workerId } = o; const key = o.resendKey;
  const doFetch = typeof o.fetch === "function" ? o.fetch : (...a) => globalThis.fetch(...a);
  const post = async (idem, body) => {
    const r = await doFetch(RESEND_URL, { method: "POST", signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": idem }, body: JSON.stringify(body) });
    if (!r || r.status !== 200) return null;
    const j = await r.json().catch(() => null);
    return isObj(j) && typeof j.id === "string" && /^[A-Za-z0-9-]{1,100}$/.test(j.id) ? j.id : null;
  };
  async function sendNotice(kind, intentId, listingId, verifiedMinor) {
    const out = (outcome, code) => freeze(code ? { outcome, code } : { outcome });
    let c;
    try { c = (await pool.query("SELECT booking.cancellation_notice_claim($1, $2, $3) AS r", [intentId, kind, workerId])).rows[0].r; } catch { return out("attention", "CLAIM_FAILED"); }
    if (!isObj(c)) return out("attention", "CLAIM_FAILED");
    if (c.status === "done" || c.status === "busy") return out("skipped");
    if (c.status === "held") return out("held", typeof c.code === "string" ? c.code : "HELD");
    if (c.status !== "claimed") return out("attention", typeof c.code === "string" ? c.code : "CLAIM_REFUSED");
    if (kind === "refunded" && (!Number.isSafeInteger(verifiedMinor) || c.refundedMinor !== verifiedMinor)) return out("attention", "REFUND_AMOUNT_NOT_VERIFIED");
    const home = homeNameFor(mode, listingId) ?? "Your MiCasaDirect home";
    const lang = await guestLangOf(pool, intentId);                                     // ES3
    const copy = renderCancellationNotice({ kind, firstName: c.firstName, home, from: c.from, to: c.to, ref: c.ref, refundedMinor: c.refundedMinor, currency: c.currency, lang });
    if (!copy.ok) return out("attention", copy.code);
    let id = null;
    try { id = await post(`xcn-${c.id}`, { from: NOTICE_SENDER, to: [c.email], ...guestCopy(mode === "live"), reply_to: NOTICE_REPLY_TO, subject: copy.subject, text: copy.text }); } catch { id = null; }
    if (id === null) return out("attention", "SEND_NOT_CONFIRMED");            // the claim lapses after 15 minutes; the same idempotency key is reused
    let done = false;
    try { done = (await pool.query("SELECT booking.cancellation_notice_done($1, $2, $3) AS ok", [c.id, workerId, id])).rows[0].ok === true; } catch { done = false; }
    if (!done) return out("attention", "RECEIPT_NOT_RECORDED");
    try { const note = renderOwnerNote({ kind, ref: c.ref, refundedMinor: c.refundedMinor }); await post(`xcn-owner-${c.id}`, { from: NOTICE_SENDER, to: [NOTICE_OWNER_TO[mode]], subject: note.subject, text: note.text }); } catch { /* best effort: the guest e-mail is the record */ }
    return out("sent");
  }
  return freeze({ sendNotice });
}

// OKFIX2: one plain e-mail to the owners (info@ on LIVE, the Resend sink on TEST) per open case — the database (0044) says which cases are
// due and records each sent e-mail; the Resend idempotency key (one per case) stops a double send if two runs overlap.
export const OWNER_ALERT_TEXT = freeze({
  OFFLINE_CHARGE_OUTCOME_UNKNOWN: "The guest has paid and the reservation is in Hostaway, but the system could not confirm that the payment was recorded in Hostaway. The guest's confirmation e-mail is on hold until this is checked.",
  RESERVATION_OUTCOME_UNKNOWN: "The guest's card is authorised, but the system could not confirm whether the reservation was created in Hostaway. Nothing is charged until this is checked.",
  CAPTURE_OUTCOME_UNKNOWN: "The reservation is in Hostaway, but the system could not confirm whether the guest's card was charged. Check Stripe before doing anything else."
});
export function renderOwnerAlert({ kind, ref, home, from, to }) {
  const what = OWNER_ALERT_TEXT[kind] ?? `The booking system stopped this booking for a person to check (code ${kind}).`;
  return freeze({ subject: `Booking ${ref} needs a look`, text: [`Booking ${ref} needs a look.`, "", `Home: ${home}`, `Dates: ${from} to ${to}`, "", what, "",
    "Nothing more will happen to this booking automatically until it is checked. Ask Claude to look into it, with the booking reference above.",
    "", "— MiCasaDirect booking system"].join("\n") });
}
/** createAlertWiring({ mode, resendKey, fetch? }) -> { sendOwnerAlert(row) -> provider message id | null } */
export function createAlertWiring(o) {
  if (!isObj(o) || (o.mode !== "test" && o.mode !== "live")) refuse("MODE_INVALID");
  if (typeof o.resendKey !== "string" || !RESEND_KEY_RE.test(o.resendKey)) refuse("CREDENTIAL_INVALID");
  const { mode } = o; const key = o.resendKey;
  const doFetch = typeof o.fetch === "function" ? o.fetch : (...a) => globalThis.fetch(...a);
  const iso = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d));
  async function sendOwnerAlert(row) {
    const note = renderOwnerAlert({ kind: row.kind, ref: row.ref, home: homeNameFor(mode, Number(row.listing_id)) ?? `Home ${row.listing_id}`, from: iso(row.from_date), to: iso(row.to_date) });
    const r = await doFetch(RESEND_URL, { method: "POST", signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `owner-alert-${row.case_id}` },
      body: JSON.stringify({ from: NOTICE_SENDER, to: [NOTICE_OWNER_TO[mode]], subject: note.subject, text: note.text }) });
    if (!r || r.status !== 200) return null;
    const j = await r.json().catch(() => null);
    return isObj(j) && typeof j.id === "string" && /^[A-Za-z0-9-]{1,100}$/.test(j.id) ? j.id : null;
  }
  return freeze({ sendOwnerAlert });
}

// ---------------------------------------------------------------------------------------------------------------------
// P2d-2: booking confirmation wiring (deps.sendConfirmation). ONE accepted notification-worker invocation for ONE booking, through the
// accepted Resend executor and exchange. The worker owns every fence: eligibility class, recipient scope by database marker (0030), claim,
// lease, latch, render and receipt. The sender is the verified MiCasaDirect address; the recipient comes only from the database.
export const CONFIRMATION_SENDER = freeze({ fromAddress: "bookings@mail.micasadirect.com", fromName: "MiCasaDirect" });
export const CONFIRMATION_LOCALE = "en";   // ES3: the default; a booking made on the Spanish site is confirmed in Spanish (guestLangOf)
/** E3: the copy the runner sends: home name, readable dates, Manage my booking link (owner-approved 2026-11-28). Needs migration 0033.
 *  A listing with no name in the fixed list gets the previous copy (P2d-3, needs 0031) rather than no e-mail. */
export const CONFIRMATION_COPY_CONTRACT = "bcc-v3";
export const CONFIRMATION_COPY_CONTRACT_FALLBACK = "bcc-v2";
const RESEND_KEY_RE = /^re_[A-Za-z0-9_]{8,200}$/;
/** HCONF1 (owner request 2026-12-09): send the booking confirmation INTO the reservation's Hostaway conversation (Jillian sees it in the
 *  Hostaway inbox; the guest's replies continue there). Falls back to Resend when the conversation cannot be found. Per mode: go-live flips live. */
export const CONFIRM_VIA_HOSTAWAY = freeze({ test: true, live: true });   // owner GO 2026-12-09

/**
 * createConfirmationWiring({ mode, pool, resendKey, runId, exchange?, hostawaySend?, viaHostaway? }) -> { sendConfirmation(intentRef, cfg) -> worker result }
 * exchange is injectable for tests (a fake Resend); by default a fresh accepted single-use Resend exchange per send.
 * HCONF1: with hostawaySend and viaHostaway (default CONFIRM_VIA_HOSTAWAY[mode]), the reservation's Hostaway conversation is looked up first;
 * when exactly one is found the confirmation goes there (lib/notify/hostaway-conversation-executor.js), otherwise by Resend as before.
 */
export function createConfirmationWiring(o) {
  if (!isObj(o) || (o.mode !== "test" && o.mode !== "live")) refuse("MODE_INVALID");
  if (typeof o.resendKey !== "string" || !RESEND_KEY_RE.test(o.resendKey)) refuse("CREDENTIAL_INVALID");
  if (!o.pool || typeof o.pool.query !== "function") refuse("POOL_REQUIRED");
  if (typeof o.runId !== "string" || !LABEL_RE.test(o.runId)) refuse("LABEL_INVALID");
  const { mode, pool, runId } = o; const key = o.resendKey;
  const hostawaySend = typeof o.hostawaySend === "function" ? o.hostawaySend : null;
  const viaHostaway = hostawaySend !== null && (o.viaHostaway === undefined ? CONFIRM_VIA_HOSTAWAY[mode] === true : o.viaHostaway === true);
  async function conversationFor(intentId) {
    if (!viaHostaway) return null;
    let rid = null;
    try { rid = (await pool.query("SELECT hostaway_reservation_id::text AS r FROM booking.intents WHERE id = $1 AND state = 'confirmed'", [intentId])).rows[0]?.r ?? null; } catch { rid = null; }
    return rid ? findReservationConversation(hostawaySend, rid) : null;
  }
  const live = mode === "live" ? { mode: "live" } : {};
  async function sendConfirmation(intentRef) {
    const cid = await conversationFor(intentRef.id);
    let ex;
    if (cid !== null) ex = createHostawayConversationExecutor({ hostawaySend, conversationId: cid, sender: { ...CONFIRMATION_SENDER }, ...live });
    else {
      const xr = typeof o.exchange === "function" ? { ok: true, exchange: o.exchange } : createResendExchange();     // single-use: a fresh one per send
      if (!xr || xr.ok !== true || typeof xr.exchange !== "function") refuse("EXCHANGE_INVALID");
      ex = createResendNotificationExecutor({ exchange: xr.exchange, credential: () => key, sender: { ...CONFIRMATION_SENDER }, ...live });
    }
    if (!ex || ex.ok !== true) refuse("EXECUTOR_INVALID");
    const home = homeNameFor(mode, intentRef.listingId);
    const locale = (await guestLangOf(pool, intentRef.id)) === "es" ? "es" : CONFIRMATION_LOCALE;
    return runNotificationStep(pool, { env: { VERCEL_ENV: "preview", MV_E7_NOTIFICATION_WORKER: "enabled" }, workerId: `mvp-${runId}`.slice(0, 60), listingIds: [intentRef.listingId],
      intentId: intentRef.id, sender: { ...CONFIRMATION_SENDER }, clock: Date.now, [NOTIFICATION_V2_OPTION_KEY]: locale,
      [NOTIFICATION_PROVIDER_OPTION_KEY]: ex.executor,
      ...(home === null ? { [NOTIFICATION_COPY_OPTION_KEY]: CONFIRMATION_COPY_CONTRACT_FALLBACK }
        : { [NOTIFICATION_COPY_OPTION_KEY]: CONFIRMATION_COPY_CONTRACT, [NOTIFICATION_HOME_OPTION_KEY]: home }), ...live });
  }
  return freeze({ sendConfirmation });
}
