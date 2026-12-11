// scripts/mv-pipeline.mjs — P2c-2: ONE mode-aware pipeline runner (design: PRODUCTION.md, "P2c design").
//
// One bounded run: every paid booking on an approved listing is taken through reserve -> capture -> record by the existing, mode-aware
// coordinator and workers (their claims, proofs, fences and write budgets are unchanged and remain the authority). This file only
// SELECTS the bookings, serialises runs with one advisory lock and reports codes and counts. It never builds a provider request itself.
//
//   runPipelineOnce(pool, cfg, deps) -> frozen { version, mode, outcome, code, counts, intents }
//     outcome OK         nothing needed attention (bookings confirmed, pending on a due time, or nothing to do)
//             ATTENTION  at least one booking STOPPED / was REFUSED / has an open case: a person must look (exit 1 -> GitHub emails the owner)
//             BUSY       another run holds the lock: nothing read or written beyond the lock attempt (exit 0)
//             REFUSED    configuration or environment mismatch: nothing claimed, no provider call (exit 1)
//   cfg  { mode: "test" | "live", listings: Map(listingId -> { currency: "USD" }), notBefore: ISO instant, maxIntents?: 1..10 (default 3), workerId }
//        notBefore: only bookings CREATED at or after it are ever selected (older rows, e.g. the fenced historic TEST rows, are never touched).
//        test: listings must be exactly the TEST listing; live: 1..60 listings, never the TEST listing. USD only.
//   deps { buildPhases(intent, cfg) -> { phases, env, clock, recordingClock? } }   the provider wiring for ONE booking (bound executors).
//        Real wiring: scripts/mv-pipeline-wiring.mjs (P2c-3); tests inject a fake provider world. No result or log carries guest data: ids, codes and counts only.
import { runTestPipelineCoordinator, TEST_LISTING_ID } from "../lib/booking-db/test-pipeline-coordinator.js";

export const MV_PIPELINE_VERSION = "mv-pipeline-v1";
export const LOCK_NAME = "mv-pipeline-runner";                 // one runner at a time per database (session advisory lock)
export const MAX_LISTINGS = 60;
export const DEFAULT_MAX_INTENTS = 3;
/** booking confirmations sent per run (one worker invocation each; never retried within a run) */
export const MAX_CONFIRMATIONS = 3;
export const MAX_INTENTS_LIMIT = 10;
/** the states the coordinator can advance (its PHASE_OF) */
export const PIPELINE_STATES = Object.freeze(["payment_authorized", "reservation_pending", "reservation_confirmed", "payment_captured"]);
/** states that need a person; reported, never advanced */
export const ATTENTION_STATES = Object.freeze(["reservation_unknown", "capture_unknown"]);

const { freeze } = Object;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const WORKER_RE = /^[A-Za-z0-9._:-]{1,40}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CODE_RE = /^[A-Z0-9_:!>.-]{1,80}$/;
const safe = (v, fb) => (typeof v === "string" && CODE_RE.test(v) ? v : fb);

/** Strict configuration check (no I/O). -> { ok:true, cfg } | { ok:false, code } */
export function validatePipelineConfig(cfg) {
  if (!isObj(cfg)) return { ok: false, code: "CONFIG_REQUIRED" };
  if (cfg.mode !== "test" && cfg.mode !== "live") return { ok: false, code: "MODE_INVALID" };
  if (typeof cfg.workerId !== "string" || !WORKER_RE.test(cfg.workerId)) return { ok: false, code: "WORKER_ID_INVALID" };
  if (!(cfg.listings instanceof Map) || cfg.listings.size < 1 || cfg.listings.size > MAX_LISTINGS) return { ok: false, code: "LISTINGS_INVALID" };
  const ids = [];
  for (const [id, lc] of cfg.listings) {
    if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) return { ok: false, code: "LISTINGS_INVALID" };
    if (!isObj(lc) || lc.currency !== "USD") return { ok: false, code: "CURRENCY_NOT_SUPPORTED" };
    ids.push(id);
  }
  if (cfg.mode === "test" && (ids.length !== 1 || ids[0] !== TEST_LISTING_ID)) return { ok: false, code: "LISTING_NOT_TEST_FIXED" };
  if (cfg.mode === "live" && ids.includes(TEST_LISTING_ID)) return { ok: false, code: "LISTING_NOT_LIVE_SCOPED" };
  if (typeof cfg.notBefore !== "string" || !ISO_RE.test(cfg.notBefore) || !Number.isFinite(Date.parse(cfg.notBefore))) return { ok: false, code: "NOT_BEFORE_INVALID" };
  const maxIntents = cfg.maxIntents === undefined ? DEFAULT_MAX_INTENTS : cfg.maxIntents;
  if (!Number.isSafeInteger(maxIntents) || maxIntents < 1 || maxIntents > MAX_INTENTS_LIMIT) return { ok: false, code: "MAX_INTENTS_INVALID" };
  return { ok: true, cfg: freeze({ mode: cfg.mode, workerId: cfg.workerId, listingIds: freeze(ids.sort((a, b) => a - b)), listings: cfg.listings, notBefore: cfg.notBefore, maxIntents }) };
}

const SELECT_SQL = `SELECT i.id::text AS id, i.ref, i.listing_id, i.state,
         (SELECT count(*)::int FROM booking.reconciliation_cases c WHERE c.intent_id = i.id AND c.status = 'open') AS open_cases,
         -- OKFIX3: only "payment record uncertain after an unusable reply" cases: the recording worker re-checks Hostaway itself (read only)
         (NOT EXISTS (SELECT 1 FROM booking.reconciliation_cases c WHERE c.intent_id = i.id AND c.status = 'open' AND c.kind <> 'OFFLINE_CHARGE_OUTCOME_UNKNOWN')
          AND EXISTS (SELECT 1 FROM booking.external_operations o WHERE o.intent_id = i.id AND o.op_type = 'hostaway.record_offline_charge'
                        AND o.state = 'outcome_unknown' AND o.error_code IN ('REPLY_REPLY_RESULT_NOT_OBJECT', 'REPLY_REPLY_CHARGE_ID_INVALID'))) AS recheck
    FROM booking.intents i
   WHERE i.environment = $1 AND i.listing_id = ANY($2::int[]) AND i.state = ANY($3::text[]) AND i.created_at >= $5::timestamptz
   ORDER BY i.created_at, i.id
   LIMIT $4`;

/** confirmed bookings whose ONE confirmation is still queued and was never attempted (the notification worker re-checks every fact itself) */
const CONFIRM_SQL = `SELECT i.id::text AS id, i.ref, i.listing_id
    FROM booking.intents i
   WHERE i.environment = $1 AND i.listing_id = ANY($2::int[]) AND i.state = 'confirmed' AND i.created_at >= $4::timestamptz
     AND (SELECT count(*) FROM booking.external_operations o WHERE o.intent_id = i.id AND o.op_type = 'guest.notify') = 1
     AND EXISTS (SELECT 1 FROM booking.external_operations o WHERE o.intent_id = i.id AND o.op_type = 'guest.notify'
                    AND o.state = 'pending' AND o.attempts = 0 AND o.dispatched_at IS NULL)
   ORDER BY i.created_at, i.id
   LIMIT $3`;
/** XC1: confirmed, upcoming bookings (the stay has not ended) that are not yet recorded as cancelled */
const CANCEL_SQL = `SELECT i.id::text AS id, i.listing_id, i.hostaway_reservation_id AS rid
    FROM booking.intents i
   WHERE i.environment = $1 AND i.listing_id = ANY($2::int[]) AND i.state = 'confirmed' AND i.created_at >= $3::timestamptz
     AND i.hostaway_reservation_id IS NOT NULL AND i.to_date >= current_date AND booking.external_cancellation_public(i.id) IS NULL
   ORDER BY i.from_date, i.id
   LIMIT 500`;
/** XC1: each booking is read from Hostaway in ONE of every CANCEL_SLOTS runs (about every half hour at the 5-minute schedule), at most
 *  MAX_CANCEL_CHECKS reads per run. No state is kept: the slot is the booking id's first 8 hex digits modulo CANCEL_SLOTS. */
export const CANCEL_SLOTS = 6;
export const CANCEL_SLOT_MS = 300000;
export const MAX_CANCEL_CHECKS = 10;
/** XC2: recorded cancellations that still need a refund look-up or an e-mail (database function, 0035) */
const FOLLOWUP_SQL = `SELECT intent_id::text AS id, payment_intent_id AS pi, reservation_id AS rid, refund_status, cancel_notice_due, refund_notice_due,
         (SELECT listing_id FROM booking.intents i WHERE i.id = f.intent_id) AS listing_id
    FROM booking.cancellation_followups($1, $2::int[], $3::timestamptz) f`;
export const MAX_FOLLOWUPS = 10;       // bookings worked per run (each at most one Hostaway read, one Stripe read and two e-mails)
/** refusals that only mean "one of our own workers holds this booking right now" */
const CANCEL_RETRY_CODES = Object.freeze(["INTENT_LEASE_PRESENT", "WORK_LEASE_PRESENT", "OPERATION_LEASED", "STALE_VERSION"]);
export const cancelSlotOf = (intentId) => Number.parseInt(String(intentId).replace(/-/g, "").slice(0, 8), 16) % CANCEL_SLOTS;
/** worker outcomes that mean "a person must look" (a send may have happened and its result is not known) */
const CONFIRM_ATTENTION = Object.freeze(["unknown", "lease_lost"]);

export async function runPipelineOnce(pool, cfgIn, deps = {}) {
  const v = validatePipelineConfig(cfgIn);
  const counts = { candidates: 0, confirmed: 0, pending: 0, stopped: 0, attention: 0 };
  const intents = [];
  // P2d-2: booking confirmations (separate from the pipeline counts). code: null | CONFIRMATION_NOT_WIRED | DONE | NEEDS_REVIEW
  const confirmations = { code: null, candidates: 0, sent: 0, skipped: 0, attention: 0 };
  // XC1: cancellations detected in Hostaway. code: null | CANCELLATION_CHECK_NOT_WIRED | DONE | NEEDS_REVIEW
  const cancellations = { code: null, upcoming: 0, checked: 0, recorded: 0, unknown: 0, attention: 0 };
  // XC2: refunds seen in Stripe and guest e-mails for recorded cancellations. code: null | FOLLOWUP_NOT_WIRED | FOLLOWUP_NOT_INSTALLED | DONE | NEEDS_REVIEW
  const followups = { code: null, open: 0, refundsChecked: 0, refundsRecorded: 0, emailsSent: 0, held: 0, unknown: 0, attention: 0 };
  // DEP1: balances of deposit bookings (present in the result only when the balance step is wired). code: null | BALANCE_NOT_INSTALLED | DONE | NEEDS_REVIEW
  const balances = { code: null, worked: 0, charged: 0, failed: 0, unknown: 0, linkPaid: 0, recorded: 0, emails: 0, ownerAlerts: 0, attention: 0 };
  // OKFIX2: owner e-mails for open cases (present in the result only when wired). code: null | ALERTS_NOT_INSTALLED | DONE | NEEDS_REVIEW
  const alerts = { code: null, due: 0, sent: 0, failed: 0 };
  const out = (outcome, code) => freeze({ version: MV_PIPELINE_VERSION, mode: v.ok ? v.cfg.mode : null, outcome, code,
    counts: freeze({ ...counts }), intents: freeze(intents.map(freeze)), confirmations: freeze({ ...confirmations }), cancellations: freeze({ ...cancellations }), followups: freeze({ ...followups }),
    ...(deps.balance ? { balances: freeze({ ...balances }) } : {}), ...(typeof deps.sendOwnerAlert === "function" ? { alerts: freeze({ ...alerts }) } : {}) });
  if (!v.ok) return out("REFUSED", v.code);
  if (typeof deps.buildPhases !== "function") return out("REFUSED", "PROVIDER_WIRING_REQUIRED");
  const cfg = v.cfg;
  const client = await pool.connect();
  let locked = false;
  try {
    const markers = (await client.query("SELECT environment FROM booking.instance")).rows;
    if (markers.length !== 1 || markers[0].environment !== cfg.mode) return out("REFUSED", "DATABASE_NOT_CONFIGURED_MODE");
    locked = (await client.query("SELECT pg_try_advisory_lock(hashtext($1), 0) AS ok", [LOCK_NAME])).rows[0].ok === true;
    if (!locked) return out("BUSY", "LOCK_HELD");
    const rows = (await client.query(SELECT_SQL, [cfg.mode, cfg.listingIds, [...PIPELINE_STATES, ...ATTENTION_STATES], cfg.maxIntents, cfg.notBefore])).rows;
    counts.candidates = rows.length;
    for (const row of rows) {
      const entry = { intentId: row.id, listingId: Number(row.listing_id), outcome: null, code: null, writes: null };
      intents.push(entry);
      if (ATTENTION_STATES.includes(row.state)) { entry.outcome = "ATTENTION"; entry.code = `STATE_${String(row.state).toUpperCase()}`; counts.attention += 1; continue; }
      if (row.open_cases > 0 && row.recheck !== true) { entry.outcome = "ATTENTION"; entry.code = "OPEN_CASE"; counts.attention += 1; continue; }
      let r;
      try {
        const built = await deps.buildPhases(freeze({ id: row.id, ref: row.ref, listingId: Number(row.listing_id) }), cfg);
        r = await runTestPipelineCoordinator(pool, { workerId: `${cfg.workerId}:${row.id.slice(0, 8)}`, env: built.env, binding: { intentId: row.id, ref: row.ref },
          phases: built.phases, clock: built.clock, ...(built.recordingClock ? { recordingClock: built.recordingClock } : {}),
          ...(built.hooks ? { hooks: built.hooks } : {}),
          ...(cfg.mode === "live" ? { mode: "live", listingId: Number(row.listing_id) } : {}) });
      } catch (e) {
        // wiring / transport fault for THIS booking: reported, never retried here; the next run decides on fresh persisted facts
        entry.outcome = "STOP"; entry.code = `RUNNER_THREW_${safe(e && e.code, "ERROR")}`; counts.stopped += 1; continue;
      }
      entry.outcome = r.outcome; entry.code = safe(r.code, "CODE"); entry.writes = r.writes;
      if (r.outcome === "CONFIRMED") counts.confirmed += 1;
      else if (r.outcome === "PENDING") counts.pending += 1;
      else counts.stopped += 1;                                   // STOP | REFUSED
    }
    // ---- confirmations: at most MAX_CONFIRMATIONS, ONE notification-worker invocation each, never retried in this run ----
    if (typeof deps.sendConfirmation !== "function") confirmations.code = "CONFIRMATION_NOT_WIRED";
    else {
      const due = (await client.query(CONFIRM_SQL, [cfg.mode, cfg.listingIds, MAX_CONFIRMATIONS, cfg.notBefore])).rows;
      confirmations.candidates = due.length;
      for (const row of due) {
        let w = null;
        try { w = await deps.sendConfirmation(freeze({ id: row.id, ref: row.ref, listingId: Number(row.listing_id) }), cfg); } catch { w = null; }
        if (w && w.ok === true && w.outcome === "accepted") confirmations.sent += 1;
        else if (!w || w.ok !== true || CONFIRM_ATTENTION.includes(w.outcome) || (Number.isSafeInteger(w.sends) && w.sends > 0)) confirmations.attention += 1;
        else confirmations.skipped += 1;                          // idle / waiting / latched / not_claimable / protected: nothing was sent
      }
      confirmations.code = confirmations.attention > 0 ? "NEEDS_REVIEW" : "DONE";
    }
    // ---- XC1: has Hostaway cancelled an upcoming confirmed booking? READ only; a "cancelled" reply is recorded by the database function,
    // which applies every 0027 rule itself and releases the nights. "unknown" is never treated as cancelled and is simply read again later.
    if (typeof deps.readReservationStatus !== "function") cancellations.code = "CANCELLATION_CHECK_NOT_WIRED";
    else {
      const upcoming = (await client.query(CANCEL_SQL, [cfg.mode, cfg.listingIds, cfg.notBefore])).rows;
      cancellations.upcoming = upcoming.length;
      const slot = Math.floor((typeof deps.now === "function" ? deps.now() : Date.now()) / CANCEL_SLOT_MS) % CANCEL_SLOTS;
      for (const row of upcoming.filter((x) => cancelSlotOf(x.id) === slot).slice(0, MAX_CANCEL_CHECKS)) {
        cancellations.checked += 1;
        let st = null;
        try { st = await deps.readReservationStatus(String(row.rid)); } catch { st = null; }
        if (!st || st.kind === "unknown") { cancellations.unknown += 1; continue; }
        if (st.kind !== "cancelled") continue;
        let r = null;
        try { r = (await client.query("SELECT booking.record_detected_cancellation($1, $2, $3) AS r", [row.id, String(row.rid), cfg.workerId])).rows[0].r; } catch { r = null; }
        if (r && r.status === "recorded") cancellations.recorded += 1;
        else if (r && r.status === "already") continue;
        else if (r && r.status === "refused" && CANCEL_RETRY_CODES.includes(r.code)) cancellations.unknown += 1;   // our own work is mid-step: read again later
        else cancellations.attention += 1;                                         // refused by a 0027 rule, or the call failed: a person looks
      }
      cancellations.code = cancellations.attention > 0 ? "NEEDS_REVIEW" : "DONE";
    }
    // ---- XC2: for a recorded cancellation: (1) has a refund been made in Stripe? READ only; an amount above zero is recorded by the
    // database function (0027 rules). (2) e-mails: "cancelled" once Hostaway has confirmed the cancellation in THIS run, "refunded" once
    // Stripe has confirmed the recorded amount in THIS run. The database allows each e-mail at most once per booking.
    if (typeof deps.readRefund !== "function" || typeof deps.sendNotice !== "function" || typeof deps.readReservationStatus !== "function") followups.code = "FOLLOWUP_NOT_WIRED";
    else {
      let open = null;
      try { open = (await client.query(FOLLOWUP_SQL, [cfg.mode, cfg.listingIds, cfg.notBefore])).rows; } catch { open = null; }   // 0035 not applied yet
      if (open === null) followups.code = "FOLLOWUP_NOT_INSTALLED";
      else {
        const slotNow = Math.floor((typeof deps.now === "function" ? deps.now() : Date.now()) / CANCEL_SLOT_MS) % CANCEL_SLOTS;
        // a booking still waiting for a refund is looked up once per CANCEL_SLOTS runs; one with an e-mail due is worked in every run
        const due = open.filter((r) => r.cancel_notice_due || r.refund_notice_due || (r.refund_status === "pending" && cancelSlotOf(r.id) === slotNow));
        followups.open = open.length;
        for (const row of due.slice(0, MAX_FOLLOWUPS)) {
          let refund = null;                                                      // Stripe's answer in this run, read at most once per booking
          const stripe = async () => { if (refund === null) { followups.refundsChecked += 1; try { refund = await deps.readRefund(String(row.pi)); } catch { refund = null; } if (!refund) refund = { kind: "unknown" }; } return refund; };
          let refundDue = row.refund_notice_due === true;
          if (row.refund_status === "pending" && row.pi) {
            const r = await stripe();
            if (r.kind === "unknown") followups.unknown += 1;
            else if (r.kind === "refunded") {
              let rec = null;
              try { rec = (await client.query("SELECT booking.record_detected_refund($1, $2, $3, $4) AS r", [row.id, r.amountMinor, r.chargeRef, cfg.workerId])).rows[0].r; } catch { rec = null; }
              if (rec && rec.status === "recorded") { followups.refundsRecorded += 1; refundDue = true; }
              else if (!(rec && rec.status === "already")) followups.attention += 1;
            }
          }
          const tally = (res) => { if (!res || res.outcome === "attention") followups.attention += 1; else if (res.outcome === "sent") followups.emailsSent += 1; else if (res.outcome === "held") followups.held += 1; };
          if (row.cancel_notice_due) {
            let st = null;
            try { st = await deps.readReservationStatus(String(row.rid)); } catch { st = null; }
            if (st && st.kind === "cancelled") { let res = null; try { res = await deps.sendNotice("cancelled", row.id, row.listing_id); } catch { res = null; } tally(res); }
            else if (st && st.kind === "active") followups.attention += 1;        // recorded as cancelled but Hostaway says active: a person looks, no e-mail
            else followups.unknown += 1;
          }
          if (refundDue && row.pi) {
            const r = await stripe();
            if (r.kind === "refunded") { let res = null; try { res = await deps.sendNotice("refunded", row.id, row.listing_id, r.amountMinor); } catch { res = null; } tally(res); }
            else if (r.kind === "none") followups.attention += 1;                 // a refund is recorded but Stripe shows none: a person looks, no e-mail
            else followups.unknown += 1;
          }
        }
        followups.code = followups.attention > 0 ? "NEEDS_REVIEW" : "DONE";
      }
    }
    // ---- DEP1: balances (90 days before arrival). A charge is claimed in the database first (one idempotency key per booking, at most
    // 3 attempts); a definite refusal is "failed" (the guest gets the payment link), no answer leaves the claim to lapse and retry later.
    // Then, per booking and at most once each: receipt, Hostaway record, failure e-mail, reminder after 3 days, owner alert after 7 days.
    if (deps.balance) await runBalanceStep(client, cfg, deps.balance, balances);
    if (typeof deps.sendOwnerAlert === "function") await runOwnerAlerts(client, deps.sendOwnerAlert, alerts);
    const bad = counts.stopped + counts.attention + confirmations.attention + cancellations.attention + followups.attention + balances.attention;
    const worked = counts.candidates + confirmations.candidates + cancellations.recorded + followups.refundsRecorded + followups.emailsSent + balances.worked;
    return out(bad > 0 ? "ATTENTION" : "OK", bad > 0 ? "NEEDS_REVIEW" : worked === 0 ? "NOTHING_TO_DO" : "DONE");
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock(hashtext($1), 0)", [LOCK_NAME]).catch(() => {});
    client.release();
  }
}

/** OKFIX2: e-mail the owners once per open case (0044). Before 0044 is installed: ALERTS_NOT_INSTALLED, nothing sent. A failed send is retried
 *  on the next run (nothing recorded). The open case itself already makes the run ATTENTION; a failed alert adds nothing to that. */
async function runOwnerAlerts(client, send, alerts) {
  let rows;
  try { rows = (await client.query("SELECT * FROM booking.owner_alerts_due(5)")).rows; } catch { alerts.code = "ALERTS_NOT_INSTALLED"; return; }
  alerts.due = rows.length;
  for (const row of rows) {
    let id = null;
    try { id = await send(row); } catch { id = null; }
    if (id === null) { alerts.failed += 1; continue; }
    try { await client.query("SELECT booking.owner_alert_sent($1, $2) AS ok", [row.case_id, id]); alerts.sent += 1; } catch { alerts.failed += 1; }
  }
  alerts.code = alerts.failed > 0 ? "NEEDS_REVIEW" : "DONE";
}

export const MAX_BALANCES = 10;        // balance rows worked per run
async function runBalanceStep(client, cfg, b, balances) {
  let rows = null;
  try {
    await client.query("SELECT booking.balance_sync_cancellations()");
    rows = (await client.query("SELECT booking.balance_work($1, $2::int[]) AS w", [cfg.mode, cfg.listingIds])).rows.map((r) => r.w);
  } catch { rows = null; }
  if (rows === null) { balances.code = "BALANCE_NOT_INSTALLED"; return; }
  const q1 = async (sql, p) => { try { return (await client.query(sql, p)).rows[0].r; } catch { return null; } };
  for (const row of rows.slice(0, MAX_BALANCES)) {
    balances.worked += 1;
    if (row.chargeDue) {
      const claim = await q1("SELECT booking.balance_claim($1, $2) AS r", [row.intentId, cfg.workerId]);
      if (claim && claim.status === "claimed") {
        let res = null; try { res = await b.chargeBalance(row, claim); } catch { res = null; }
        const o = res && res.outcome;
        const settled = await q1("SELECT booking.balance_settle($1, $2, $3, $4, $5, $6, $7) AS r",
          [row.intentId, cfg.workerId, o === "paid" || o === "failed" ? o : "unknown", res && res.pi ? res.pi : null, res && res.chargeRef ? res.chargeRef : null,
            res && Number.isSafeInteger(res.amountMinor) ? res.amountMinor : null, res && res.code ? res.code : null]);
        if (o === "paid" && settled === "PAID") balances.charged += 1;
        else if (o === "failed" && settled === "FAILED") balances.failed += 1;
        else if (o === "paid" || o === "failed") balances.attention += 1;             // the provider answered but the record did not take: a person looks
        else balances.unknown += 1;
      } else if (!claim || claim.status === "refused") balances.attention += 1;
      continue;                                                                       // e-mails and records follow in a later run, from the settled row
    }
    if (row.linkCheckDue) {
      let s = null; try { s = await b.readLinkSession(row); } catch { s = null; }
      if (s && s.kind === "paid") { if ((await q1("SELECT booking.balance_link_paid($1, $2, $3, $4) AS r", [row.intentId, row.linkSessionId, s.pi, s.amountMinor])) === true) { balances.linkPaid += 1; continue; } balances.attention += 1; }
    }
    const mark = (what, ref = null) => q1("SELECT booking.balance_mark($1, $2, $3) AS r", [row.intentId, what, ref]);
    if (row.hostawayDue) { let h = null; try { h = await b.recordInHostaway(row); } catch { h = null; } if (h && h.id && (await mark("hostaway", h.id)) === true) balances.recorded += 1; else balances.unknown += 1; }
    for (const [due, kind] of [["receiptDue", "receipt"], ["failureDue", "failure"], ["reminderDue", "reminder"]]) {
      if (!row[due]) continue;
      if (row.recipientOk !== true) { await mark(kind); continue; }                   // outside the recipient scope: nothing is sent (the owner alert covers a failure)
      let ok = false; try { ok = await b.sendGuest(kind, row); } catch { ok = false; }
      if (ok && (await mark(kind)) === true) balances.emails += 1; else balances.unknown += 1;
    }
    if (row.ownerDue) { let ok = false; try { ok = await b.sendOwner(row); } catch { ok = false; } if (ok && (await mark("owner")) === true) balances.ownerAlerts += 1; else balances.unknown += 1; }
  }
  balances.code = balances.attention > 0 ? "NEEDS_REVIEW" : "DONE";
}

export const exitCodeFor = (result) => (result && (result.outcome === "OK" || result.outcome === "BUSY") ? 0 : 1);

// ---------------------------------------------------------------------------------------------------------------------
// CLI (P2c-3). Configuration by NAME from the job's environment; values are never printed.
export const ENV_NAMES = Object.freeze({ mode: "MV_PIPELINE_MODE", listings: "MV_PIPELINE_LISTINGS", notBefore: "MV_PIPELINE_NOT_BEFORE",
  stripeAccount: "MV_PIPELINE_STRIPE_ACCOUNT", refFieldId: "MV_PIPELINE_REF_FIELD_ID", timeZone: "MV_PIPELINE_TIME_ZONE", accountRef: "MV_PIPELINE_ACCOUNT_REF",
  stripeKey: "MV_PIPELINE_STRIPE_KEY", hostawayToken: "MV_PIPELINE_HOSTAWAY_TOKEN", databaseUrl: "MV_PIPELINE_DATABASE_URL", databaseCaFile: "MV_PIPELINE_DATABASE_CA_FILE",
  runId: "MV_PIPELINE_RUN_ID" });
/**
 * Transaction-pooler ports: a session advisory lock does not survive there. The runner never connects to them. A Supabase pooler URL on
 * such a port is moved to that host's SESSION port (5432), exactly as the proven runner does for its lock connection; any other pooled
 * target is refused.
 */
export const POOLED_PORTS = Object.freeze(["6543", "6432"]);
export const SESSION_PORT = "5432";
/** the Supabase root CA the proven runners pin (prod-ca-2021.crt) */
export const OFFICIAL_CA_SHA256 = "700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7";
/** -> a session-mode connection string, or null (pooled and not convertible / not a postgres URL) */
export function sessionDatabaseUrl(raw) {
  let u; try { u = new URL(raw); } catch { return null; }
  if (!/^postgres(ql)?:$/.test(u.protocol) || u.search !== "" || u.hash !== "") return null;
  if (!POOLED_PORTS.includes(u.port)) return u.href;
  if (!/^[a-z0-9-]+\.pooler\.supabase\.com$/.test(u.hostname)) return null;
  u.port = SESSION_PORT;
  return u.href;
}

/** optional secret: the Resend sending key. Absent = the run does the pipeline only (confirmations: CONFIRMATION_NOT_WIRED). */
export const RESEND_KEY_ENV = "MV_PIPELINE_RESEND_KEY";

/** Parse "id:USD,id:USD" -> Map | null (strict; USD only; no duplicates). */
export function parseListings(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 1200) return null;
  const m = new Map();
  for (const part of raw.split(",")) {
    const x = /^([1-9]\d{0,9}):USD$/.exec(part.trim());
    if (!x || m.has(Number(x[1]))) return null;
    m.set(Number(x[1]), freeze({ currency: "USD" }));
  }
  return m.size >= 1 && m.size <= MAX_LISTINGS ? m : null;
}

/** -> { ok:true, cfg, wiring:{...}, db:{ connectionString, caPem } } | { ok:false, code } ; never returns or logs a value on refusal */
export function parsePipelineEnv(env) {
  const e = isObj(env) ? env : {};
  const get = (k) => (typeof e[ENV_NAMES[k]] === "string" && e[ENV_NAMES[k]] !== "" ? e[ENV_NAMES[k]] : null);
  for (const k of Object.keys(ENV_NAMES)) if (get(k) === null) return { ok: false, code: "CONFIG_INCOMPLETE" };
  const listings = parseListings(get("listings"));
  if (!listings) return { ok: false, code: "LISTINGS_INVALID" };
  const v = validatePipelineConfig({ mode: get("mode"), workerId: "mv-pipeline", listings, notBefore: get("notBefore") });
  if (!v.ok) return v;
  if (!/^[1-9]\d{0,9}$/.test(get("refFieldId"))) return { ok: false, code: "REF_FIELD_INVALID" };
  const sessionUrl = sessionDatabaseUrl(get("databaseUrl"));
  if (sessionUrl === null) return { ok: false, code: "DATABASE_TARGET_REFUSED" };
  return { ok: true, cfg: { mode: get("mode"), workerId: "mv-pipeline", listings, notBefore: get("notBefore") },
    wiring: { mode: get("mode"), stripeKey: get("stripeKey"), hostawayToken: get("hostawayToken"), stripeAccountId: get("stripeAccount"), refFieldId: Number(get("refFieldId")),
      timeZone: get("timeZone"), accountRef: get("accountRef"), runId: get("runId") },
    db: { connectionString: sessionUrl, caFile: get("databaseCaFile") } };
}

export async function main(env = process.env, out = (line) => process.stdout.write(`${line}\n`)) {
  const p = parsePipelineEnv(env);
  const say = (r) => { out(JSON.stringify(r)); return exitCodeFor(r); };
  if (!p.ok) return say({ version: MV_PIPELINE_VERSION, outcome: "REFUSED", code: p.code });
  let pool = null;
  try {
    const [{ createBookingPool }, { createWiring, createConfirmationWiring, createNoticeWiring, createAlertWiring }, { readFile }, { createHash }] = await Promise.all([import("../lib/booking-db/pool.js"), import("./mv-pipeline-wiring.mjs"),
      import("node:fs/promises"), import("node:crypto")]);
    let ca; try { ca = await readFile(p.db.caFile); } catch { return say({ version: MV_PIPELINE_VERSION, outcome: "REFUSED", code: "CA_UNREADABLE" }); }
    if (ca.length > 16384 || createHash("sha256").update(ca).digest("hex") !== OFFICIAL_CA_SHA256) return say({ version: MV_PIPELINE_VERSION, outcome: "REFUSED", code: "CA_INVALID" });
    pool = createBookingPool({ connectionString: p.db.connectionString, caPem: ca.toString("utf8"), max: 3 });
    const wiring = createWiring({ ...p.wiring, pool });
    const resendKey = typeof env[RESEND_KEY_ENV] === "string" && env[RESEND_KEY_ENV] !== "" ? env[RESEND_KEY_ENV] : null;   // optional: absent = confirmations not wired
    const conf = resendKey === null ? {} : createConfirmationWiring({ mode: p.wiring.mode, pool, resendKey, runId: p.wiring.runId, hostawaySend: wiring.hostawaySend });
    const notice = resendKey === null ? {} : createNoticeWiring({ mode: p.wiring.mode, pool, resendKey, workerId: p.cfg.workerId });   // XC2: same optional key
    const alert = resendKey === null ? {} : createAlertWiring({ mode: p.wiring.mode, resendKey });                                       // OKFIX2: same optional key
    // DEP1: the balance step uses the pipeline's own Stripe key and Hostaway transport. On by default (it does nothing until a deposit
    // booking's balance is due, and reports BALANCE_NOT_INSTALLED before 0038); MV_PIPELINE_BALANCE=off turns it off.
    let balance = {};
    if (env.MV_PIPELINE_BALANCE !== "off") {
      const { createBalanceWiring } = await import("./balance-wiring.mjs");
      balance = { balance: createBalanceWiring({ mode: p.wiring.mode, stripeKey: p.wiring.stripeKey, resendKey, hostawaySend: wiring.hostawaySend, pool }) };
    }
    return say(await runPipelineOnce(pool, p.cfg, { ...wiring, ...conf, ...notice, ...balance, ...alert }));
  } catch (e) {
    return say({ version: MV_PIPELINE_VERSION, outcome: "REFUSED", code: safe(e && e.code, "RUNNER_FAILED") });
  } finally { if (pool) await pool.end().catch(() => {}); }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().then((code) => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
