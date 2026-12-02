// lib/booking-db/webhooks.js (moved verbatim from db/lib/webhooks.js for packaging, 2026-11-02) — Stage E2B. Permanent Stripe webhook event de-duplication.
// Only call AFTER the Stripe signature has been verified on the raw body (stage E5). No payload is stored.
import { transition } from "../checkout/intent-state.js";
import { rowToIntent, INTENT_SELECT } from "./codec.js";
import { chargeNowMinor } from "../checkout/intent-state.js";

const EVT_RE = /^evt_[A-Za-z0-9_]{1,200}$/;

/** P2a: every boundary below is checked against the CONFIGURED mode ("test" by default: unchanged). The names keep "_NOT_TEST" for
 *  compatibility; they mean "not the environment this deployment is configured for". TEST and LIVE can never be mixed. */
const isMode = (m) => m === "test" || m === "live";

/**
 * recordStripeEvent → { shouldProcess, first, status }
 *   first delivery            -> shouldProcess:true,  first:true
 *   retry of an unfinished    -> shouldProcess:true,  first:false (state transitions are de-duplicated per intent)
 *   already processed/ignored -> shouldProcess:false
 * Events whose livemode differs from the database environment are refused and not stored.
 */
export async function recordStripeEvent(pool, ev, { now }) {
  if (!EVT_RE.test(ev.eventId || "")) throw new TypeError("eventId");
  const env = (await pool.query("SELECT environment FROM booking.instance")).rows[0].environment;
  if (ev.livemode !== (env === "live")) return { shouldProcess: false, first: false, status: "refused", error: "LIVEMODE_MISMATCH" };
  const t = new Date(now);
  const ins = await pool.query(
    `INSERT INTO booking.stripe_webhook_events (event_id, event_type, livemode, api_version, stripe_created_at, object_id, intent_id, received_at, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'received') ON CONFLICT (event_id) DO NOTHING RETURNING status`,
    [ev.eventId, ev.type, ev.livemode, ev.apiVersion ?? null, new Date(ev.createdAt), ev.objectId ?? null, ev.intentId ?? null, t]);
  if (ins.rowCount === 1) return { shouldProcess: true, first: true, status: "received" };
  const r = await pool.query(
    `UPDATE booking.stripe_webhook_events SET attempts = attempts + 1
      WHERE event_id = $1 AND status IN ('received', 'failed_retryable') RETURNING status`, [ev.eventId]);
  if (r.rowCount === 1) return { shouldProcess: true, first: false, status: r.rows[0].status };
  const s = (await pool.query("SELECT status FROM booking.stripe_webhook_events WHERE event_id = $1", [ev.eventId])).rows[0].status;
  return { shouldProcess: false, first: false, status: s };
}

export async function finishStripeEvent(pool, eventId, { status, intentId = null, errorCode = null, now }) {
  if (!["processed", "ignored", "failed_retryable"].includes(status)) throw new TypeError("status");
  const r = await pool.query(
    `UPDATE booking.stripe_webhook_events SET status = $2, processed_at = CASE WHEN $2 = 'failed_retryable' THEN NULL ELSE $5::timestamptz END,
            intent_id = coalesce(intent_id, $3), error_code = $4
      WHERE event_id = $1 AND status IN ('received', 'failed_retryable')`,
    [eventId, status, intentId, errorCode, new Date(now)]);
  return { updated: r.rowCount === 1 };
}

/**
 * C132: finish a DUPLICATE authorization event (applyEvent answered duplicate: E3 already accepted this PaymentIntent, or
 * this event id was already applied). ONE short transaction, lock order intents -> stripe_webhook_events (as applyEvent +
 * markStripeEventProcessedInTx): the intent row FOR SHARE, then the TEST boundary (authorizationTestBoundaryRefusal: one
 * 'test' instance row, TEST intent, livemode = false event row), then the same status write finishStripeEvent(processed)
 * makes, restricted to a livemode = false row. No transition, effect, claim or operation.
 *   -> { ok:true, updated }   updated false = the row was no longer open (another delivery finished it first; unchanged)
 *    | { ok:false, code }     INTENT_NOT_FOUND | DATABASE_NOT_TEST | INTENT_ENVIRONMENT_NOT_TEST | WEBHOOK_EVENT_NOT_TEST (rolled back)
 */
export async function finishDuplicateAuthorizationEvent(pool, eventId, { intentId, now, mode = "test" }) {
  return finishProcessedEventInTestBoundary(pool, eventId, { intentId, now, mode });
}

/**
 * C133: the same TEST-boundary "processed" finish, shared by the duplicate-authorization path (C132) and the verified
 * expiry path (C133). Same transaction, lock order, checks, status write and results as documented above.
 */
export async function finishProcessedEventInTestBoundary(pool, eventId, { intentId, now, mode = "test" }) {
  if (!EVT_RE.test(String(eventId)) || !UUID.test(String(intentId)) || !Number.isFinite(now) || !isMode(mode)) throw new TypeError("finishProcessedEventInTestBoundary");
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const refuse = async (code) => { await client.query("ROLLBACK"); return { ok: false, code }; };
    const lock = await client.query("SELECT 1 FROM booking.intents WHERE id = $1 FOR SHARE", [intentId]);
    if (lock.rowCount !== 1) return await refuse("INTENT_NOT_FOUND");
    const boundary = await authorizationTestBoundaryRefusal(client, { intentId, eventId, mode });
    if (boundary) return await refuse(boundary);
    const r = await client.query(
      `UPDATE booking.stripe_webhook_events SET status = 'processed', processed_at = $3, intent_id = coalesce(intent_id, $2), error_code = NULL
        WHERE event_id = $1 AND status IN ('received', 'failed_retryable') AND livemode = ${mode === "live" ? "true" : "false"}`, [eventId, intentId, new Date(now)]);
    if (r.rowCount !== 1) {
      const cur = (await client.query("SELECT livemode FROM booking.stripe_webhook_events WHERE event_id = $1", [eventId])).rows[0];
      if (!cur || cur.livemode !== (mode === "live")) return await refuse("WEBHOOK_EVENT_NOT_TEST");
    }
    await client.query("COMMIT");
    committed = true;
    return { ok: true, updated: r.rowCount === 1 };
  } catch (e) {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------------------------
// E5a (Stripe TEST mode only). Helpers for the signed-webhook handler in lib/checkout/stripe-test-webhook.js.

/**
 * Mark a received event processed INSIDE the transaction that applies its E3 transition (applyEvent inTx), so the
 * de-dup record, the transition and the completion commit together or not at all. Throws if the row is not open.
 */
export async function markStripeEventProcessedInTx(client, eventId, { intentId, now, mode = "test" }) {
  if (!isMode(mode)) throw new TypeError("markStripeEventProcessedInTx: mode");
  const r = await client.query(
    `UPDATE booking.stripe_webhook_events SET status = 'processed', processed_at = $3, intent_id = coalesce(intent_id, $2), error_code = NULL
      WHERE event_id = $1 AND status IN ('received', 'failed_retryable') AND livemode = ${mode === "live" ? "true" : "false"}`, [eventId, intentId, new Date(now)]);
  if (r.rowCount !== 1) {
    // C131: only a TEST (livemode = false) event row is ever marked processed
    const cur = (await client.query("SELECT livemode FROM booking.stripe_webhook_events WHERE event_id = $1", [eventId])).rows[0];
    if (cur && cur.livemode !== (mode === "live")) { const e = new Error("WEBHOOK_EVENT_NOT_TEST"); e.code = "WEBHOOK_EVENT_NOT_TEST"; throw e; }
    const e = new Error("WEBHOOK_EVENT_NOT_OPEN");
    e.code = "WEBHOOK_EVENT_NOT_OPEN";
    throw e;
  }
}

/** The payment attempt bound to a Checkout Session id (null if none). Read-only. */
/**
 * C131: the authorization webhook path's in-transaction TEST boundary, run by applyEvent's afterLock (the intent row is
 * already version-locked FOR NO KEY UPDATE by the caller; nothing has been written yet in this transaction).
 *   -> null | "DATABASE_NOT_TEST" (booking.instance not exactly one 'test' row) | "INTENT_ENVIRONMENT_NOT_TEST"
 *      | "WEBHOOK_EVENT_NOT_TEST" (the event row is missing or not livemode = false)
 */
export async function authorizationTestBoundaryRefusal(client, { intentId, eventId, mode = "test" }) {
  if (!isMode(mode)) return "DATABASE_NOT_TEST";
  const inst = (await client.query("SELECT environment FROM booking.instance")).rows;
  if (inst.length !== 1 || inst[0].environment !== mode) return "DATABASE_NOT_TEST";
  const i = (await client.query("SELECT environment FROM booking.intents WHERE id = $1", [intentId])).rows[0];
  if (!i || i.environment !== mode) return "INTENT_ENVIRONMENT_NOT_TEST";
  const ev = (await client.query("SELECT livemode FROM booking.stripe_webhook_events WHERE event_id = $1", [eventId])).rows[0];
  if (!ev || ev.livemode !== (mode === "live")) return "WEBHOOK_EVENT_NOT_TEST";
  return null;
}

export async function findAttemptBySession(q, sessionId) {
  const r = await q.query(
    `SELECT id, intent_id, attempt, status, checkout_session_id, session_expires_at, amount_minor, currency
       FROM booking.payment_attempts WHERE checkout_session_id = $1`, [sessionId]);
  return r.rows[0] || null;
}

/** A payment attempt by id (used only to tell "not recorded yet" from "unknown"). Read-only. */
export async function findAttemptById(q, attemptId) {
  const r = await q.query(
    `SELECT id, intent_id, attempt, status, checkout_session_id, amount_minor, currency
       FROM booking.payment_attempts WHERE id = $1::uuid`, [attemptId]);
  return r.rows[0] || null;
}

// ---------------------------------------------------------------------------------------------
// E7: acknowledge a late completed webhook for an authorization that was ALREADY accepted (durably) and then canceled.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AMT = /^[1-9][0-9]{0,15}$/;
const dbInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : typeof v === "string" && AMT.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null);
const upper = (v) => (typeof v === "string" && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : null);

/**
 * acknowledgeCanceledDuplicate(pool, binding, { now, config?, hooks? })
 *   -> { ok:true, intent } | { ok:false, code, status? }
 * binding = bindCanceledDuplicate(...).binding (pure, from the server reads). ONE short transaction, lock order
 * intents -> payment_attempts -> stripe_webhook_events (the order applyEvent + markStripeEventProcessedInTx use):
 *   1. the intent row FOR SHARE (waits for, and blocks, any concurrent version-locked intent writer, e.g. VOID_SUCCEEDED);
 *   2. the bound payment attempt FOR SHARE, freshly re-read;
 *   3. the CURRENT persisted bindings: payment / session / PaymentIntent / money / TEST on the intent and the completed attempt;
 *      (C130) and, read inside the transaction, the database marker booking.instance = 'test' (DATABASE_NOT_TEST) and the
 *      locked intent's environment = 'test' (INTENT_ENVIRONMENT_NOT_TEST); only a livemode = false event row is marked
 *      (WEBHOOK_EVENT_NOT_TEST);
 *   4. durable prior acceptance: a PAYMENT_AUTHORIZED applied under a DIFFERENT event id whose processed webhook record
 *      names this same session, and this event id never applied;
 *   5. E3's own duplicate rule (transition() on the locked intent must answer duplicate) -- no status list is copied here;
 *   6. ONLY this webhook row is marked processed (error_code CANCELED_DUPLICATE). No transition, effect, claim or operation.
 * Refusals roll back and return a code (the caller leaves the event unresolved). A row that is no longer open (another
 * delivery finished it first) returns WEBHOOK_EVENT_NOT_OPEN with its current status. A failed COMMIT throws: never success.
 * Account: the configured TEST account is verified by the caller (verifyAccount) before the reads; the schema has no
 * durable account column on intents or payment_attempts, so no persisted account binding is checked here.
 */
export async function acknowledgeCanceledDuplicate(pool, binding, { now, config = {}, hooks = {}, mode = "test" } = {}) {
  if (!isMode(mode)) throw new TypeError("acknowledgeCanceledDuplicate: mode");
  if (!Number.isFinite(now)) throw new TypeError("now required");
  const b = binding;
  if (!b || !EVT_RE.test(String(b.eventId)) || !UUID.test(String(b.intentId)) || !UUID.test(String(b.attemptId))
      || typeof b.sessionId !== "string" || typeof b.paymentIntentId !== "string" || dbInt(b.amountMinor) === null || upper(b.currency) === null) {
    return { ok: false, code: "BINDING_INVALID" };
  }
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const refuse = async (code) => { await client.query("ROLLBACK"); return { ok: false, code }; };
    const row = (await client.query(`${INTENT_SELECT} WHERE id = $1 FOR SHARE`, [b.intentId])).rows[0];
    if (!row) return await refuse("INTENT_NOT_FOUND");
    const at = (await client.query(
      `SELECT id, intent_id, status, checkout_session_id, payment_intent_id, livemode, amount_minor::text AS amount_minor, currency
         FROM booking.payment_attempts WHERE id = $1 FOR SHARE`, [b.attemptId])).rows[0];
    if (hooks.afterLocks) await hooks.afterLocks();
    // C130: the execution environment and the locked intent must be TEST before any acknowledgement write (fail closed on
    // a missing, duplicated or other marker). Read inside this transaction, after the row locks.
    const inst = (await client.query("SELECT environment FROM booking.instance")).rows;
    if (inst.length !== 1 || inst[0].environment !== mode) return await refuse("DATABASE_NOT_TEST");
    if (row.environment !== mode) return await refuse("INTENT_ENVIRONMENT_NOT_TEST");
    const intent = rowToIntent(row);
    const pay = intent.payment;
    if (!pay || pay.paymentIntentId !== b.paymentIntentId || pay.livemode !== (mode === "live")) return await refuse("INTENT_PAYMENT_NOT_BOUND");
    if (!intent.checkout || intent.checkout.sessionId !== b.sessionId) return await refuse("INTENT_SESSION_NOT_BOUND");
    if (!intent.price || chargeNowMinor(intent) !== b.amountMinor || dbInt(pay.amountMinor) !== b.amountMinor
        || upper(intent.price.currency) !== b.currency || upper(pay.currency) !== b.currency) return await refuse("INTENT_MONEY_MISMATCH");
    if (!at || at.intent_id !== b.intentId || at.status !== "completed" || at.checkout_session_id !== b.sessionId
        || at.payment_intent_id !== b.paymentIntentId || at.livemode !== (mode === "live")) return await refuse("ATTEMPT_NOT_BOUND");
    if (dbInt(at.amount_minor) !== b.amountMinor || upper(at.currency) !== b.currency) return await refuse("ATTEMPT_MONEY_MISMATCH");
    const prior = await client.query(
      `SELECT count(*)::int AS n FROM booking.intent_applied_events ae
         JOIN booking.stripe_webhook_events w ON w.event_id = ae.event_id
        WHERE ae.intent_id = $1 AND ae.event_type = 'PAYMENT_AUTHORIZED' AND ae.event_id <> $2
          AND w.intent_id = $1 AND w.status = 'processed' AND w.event_type = 'checkout.session.completed' AND w.object_id = $3`,
      [b.intentId, b.eventId, b.sessionId]);
    if (prior.rows[0].n !== 1) return await refuse("NO_PRIOR_AUTHORIZATION");
    const self = await client.query("SELECT 1 FROM booking.intent_applied_events WHERE intent_id = $1 AND event_id = $2", [b.intentId, b.eventId]);
    if (self.rowCount) return await refuse("EVENT_ALREADY_APPLIED");
    const e3 = transition(intent, { type: "PAYMENT_AUTHORIZED", id: b.eventId, paymentIntentId: b.paymentIntentId }, { now, config });
    if (!e3.ok || e3.duplicate !== true) return await refuse("NOT_AN_E3_DUPLICATE");
    const upd = await client.query(
      `UPDATE booking.stripe_webhook_events SET status = 'processed', processed_at = $3, intent_id = coalesce(intent_id, $2), error_code = 'CANCELED_DUPLICATE'
        WHERE event_id = $1 AND status IN ('received', 'failed_retryable') AND (intent_id IS NULL OR intent_id = $2)
          AND livemode = ${mode === "live" ? "true" : "false"}`, [b.eventId, b.intentId, new Date(now)]);
    if (upd.rowCount !== 1) {
      const cur = (await client.query("SELECT status, livemode FROM booking.stripe_webhook_events WHERE event_id = $1", [b.eventId])).rows[0];
      if (cur && cur.livemode !== (mode === "live")) return await refuse("WEBHOOK_EVENT_NOT_TEST");     // C130: only a TEST event row is marked
      await client.query("ROLLBACK");
      return { ok: false, code: "WEBHOOK_EVENT_NOT_OPEN", status: cur ? cur.status : null };
    }
    if (hooks.beforeCommit) await hooks.beforeCommit();
    await client.query("COMMIT");
    committed = true;
    return { ok: true, intent };
  } catch (e) {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
