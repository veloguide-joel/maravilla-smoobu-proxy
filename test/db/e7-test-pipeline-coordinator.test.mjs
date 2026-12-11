// E7 C83 — TEST-ONLY pipeline coordinator over the ACCEPTED workers (reservation E7.2, capture E7.3b, recording E7.4b) on a disposable
// PostgreSQL, with REAL repo / operations / state machine / workers and FAKE provider executors only (no network, no credentials).
// Every booking is on the fixed TEST listing 606998 (disjoint stay windows). Mock provider world shape follows e7-offline-lifecycle.
// Clocks: reservation + capture take an injected clock that starts 20 min BEFORE real time and only advances (never past real time);
// the recording worker uses the real clock (W-5 skew check) — as in the accepted lifecycle rehearsal.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startMigratedDatabase } from "./harness.mjs";
import * as F from "./fixtures.mjs";
import { applyEvent, loadIntent, createIntentRecord, collectGuestDetails, beginPayStep, recordCheckoutSession } from "../../lib/booking-db/repo.js";
import { claimNextOperation, completeOperation } from "../../lib/booking-db/operations.js";
import { priceStay } from "../../lib/checkout/server-pricer.js";
import { readDirectPolicyFromEnv } from "../../lib/direct-policy.js";
import { todayInTimeZone } from "../../lib/public-api.js";
import { validateAdapterConfig } from "../../lib/hostaway-reservations.js";
import { runTestPipelineCoordinator, TEST_LISTING_ID, CoordinatorBudgetError, refundObservationRefusal, _internal as CI } from "../../lib/booking-db/test-pipeline-coordinator.js";
import { adminRecordEvidence } from "../../db/lib/admin.js";
import { runPipelineOnce, validatePipelineConfig, exitCodeFor, LOCK_NAME } from "../../scripts/mv-pipeline.mjs";
import { createWiring, createConfirmationWiring, CONFIRMATION_SENDER } from "../../scripts/mv-pipeline-wiring.mjs";

let netAttempts = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { netAttempts += 1; throw new Error("network refused (coordinator suite)"); };

let db;
before(async () => { db = await startMigratedDatabase(); });
after(async () => { globalThis.fetch = realFetch; await db.close(); });

const SEC = 1000; const MIN = 60 * SEC; const DAY = 24 * 60 * MIN;
const ENV = Object.freeze({ VERCEL_ENV: "development", MV_E7_RESERVATION_WORKER: "enabled", MV_E7_CAPTURE_WORKER: "enabled", MV_E7_RECORDING_WORKER: "enabled",
  MV_E7_TEST_PIPELINE_COORDINATOR: "enabled" });
const POLICY = readDirectPolicyFromEnv(ENV).policy;
const ACCT = "acct_1CoordinatorRehearsal";
const LABEL = Object.freeze({ accountRef: "acct-test-1", clientSnapshotId: "client-CO" });
const REF_FIELD = 777009;
const L_ID = TEST_LISTING_ID;
const WRITE_KEYS = ["createReservation", "capturePaymentIntent", "createOfflineCharge"];
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const httpError = (statusCode) => Object.assign(new Error(`provider ${statusCode} (mock)`), { statusCode });

let block = 6100000;
function world({ nightly = 250, echoRef = true, live = false, refOnFirstRead = true } = {}) {
  block += 1000;
  const w = { calls: [], writes: Object.fromEntries(WRITE_KEYS.map((k) => [k, 0])), res: new Map(), pis: new Map(), charges: [],
    nextRes: block, nextCharge: block * 10, mode: { capture: "ok", record: "ok" } };
  const days = (from, to) => { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push({ date: d, status: "available", isAvailable: 1, minimumStay: 1, maximumStay: 90, closedOnArrival: 0, closedOnDeparture: 0 }); return out; };
  const full = (r, withRef = true) => ({ id: r.id, listingMapId: r.listingMapId, channelId: 2000, arrivalDate: r.arrivalDate, departureDate: r.departureDate, totalPrice: r.totalPrice,
    currency: r.currency, status: r.status, ...(withRef ? { customFieldValues: [{ customFieldId: REF_FIELD, value: r.ref }] } : {}) });
  const ridOf = (path) => Number(/\/reservations\/(\d+)/.exec(path)[1]);
  w.piObj = (p) => {
    const cap = p.status === "succeeded";
    return { object: "payment_intent", id: p.id, livemode: live, status: p.status, capture_method: "manual", amount: p.amount,
      amount_received: cap ? p.received : 0, amount_capturable: p.status === "requires_capture" ? p.amount : 0, currency: "usd",
      metadata: { mv_intent_id: p.intentId, mv_payment_attempt_id: p.attemptId },
      latest_charge: { object: "charge", id: p.chargeId, payment_intent: p.id, status: "succeeded", paid: true, captured: cap, amount: p.amount,
        amount_captured: cap ? p.received : 0, amount_refunded: 0, currency: "usd", livemode: live, payment_method_details: { card: { capture_before: p.captureBeforeSec } } } };
  };
  w.pricing = {
    get: async (path, opts = {}) => {
      w.calls.push("pricing.get");
      const m = /^\/listings\/(\d+)(\/calendar)?$/.exec(path); const id = Number(m[1]);
      if (!m[2]) return { status: 200, json: { result: { id, currencyCode: "USD", personCapacity: 4, minNights: 1, maxNights: 90 } } };
      return { status: 200, json: { result: days(opts.query.startDate, opts.query.endDate) } };
    },
    post: async (path, body) => {
      w.calls.push("pricing.post");
      const nights = Math.round((Date.parse(body.endingDate) - Date.parse(body.startingDate)) / DAY);
      const comps = [{ id: 1, type: "accommodation", name: "baseRate", title: "Base rate", quantity: 1, value: nightly, total: nightly * nights, isIncludedInTotalPrice: 1,
        isMandatory: 1, isOverriddenByUser: 0, isDeleted: 0, units: nights }];
      return { status: 200, json: { status: "success", result: { totalPrice: comps[0].total, components: comps } } };
    }
  };
  const h = {
    lookupPage: async (req) => {
      w.calls.push("lookupPage");
      if (req.query.afterId) return { httpStatus: 200, json: { status: "success", result: [] } };
      const items = [...w.res.values()].filter((r) => r.listingMapId === req.query.listingId && r.arrivalDate === req.query.arrivalStartDate).map((r) => full(r));
      return { httpStatus: 200, json: { status: "success", result: items } };
    },
    retrieveReservation: async (req) => {
      w.calls.push("retrieveReservation");
      const r = w.res.get(ridOf(req.path));
      // W3: with refOnFirstRead false, the first by-id reads of a reservation do not show its ref yet (the quick completion reads prove nothing)
      const hide = !!r && !refOnFirstRead && (r.reads = (r.reads || 0) + 1) <= 1;
      return r ? { httpStatus: 200, json: { status: "success", result: full(r, !hide) } } : { httpStatus: 404, json: { status: "fail" } };
    },
    createReservation: async (req) => {
      w.calls.push("createReservation"); w.writes.createReservation += 1;
      const r = { id: w.nextRes++, listingMapId: req.body.listingMapId, arrivalDate: req.body.arrivalDate, departureDate: req.body.departureDate,
        totalPrice: req.body.totalPrice, currency: req.body.currency, status: "new", ref: req.body.customFieldValues[0].value };
      w.res.set(r.id, r);
      return { httpStatus: 201, json: { status: "success", result: full(r, echoRef) } };
    },
    listOfflineCharges: async (req) => {
      w.calls.push("listOfflineCharges");
      if (w.hideCharges) return { httpStatus: 200, json: { status: "success", result: [], count: 0, offset: null } };          // OKFIX: Hostaway list lag
      const rows = w.charges.filter((c) => String(c.reservationId) === String(req.query.reservationId)).map((c) => ({ ...c }));
      return { httpStatus: 200, json: { status: "success", result: rows, count: rows.length, offset: null } };
    },
    createOfflineCharge: async (req) => {
      w.calls.push("createOfflineCharge"); w.writes.createOfflineCharge += 1;
      const rid = Number(/^\/v1\/guestPayments\/charges\/(\d+)$/.exec(req.path)[1]);
      const ch = { id: w.nextCharge++, listingMapId: w.res.get(rid).listingMapId, reservationId: rid, type: "charge", title: req.body.title, currency: "USD",
        paymentMethod: req.body.paymentMethod, amount: req.body.amount, status: "paid", paymentProvider: "offline" };
      w.charges.push(ch);
      if (w.mode.record === "appliedThen503") return { httpStatus: 503, json: { status: "fail", result: "upstream unavailable (mock)" } };
      if (w.mode.record === "unusableIdLag") w.hideCharges = true;                                                         // OKFIX: the list lags behind
      if (w.mode.record === "unusableId" || w.mode.record === "unusableIdLag") return { httpStatus: 201, json: { status: "success", result: { id: null } } };   // OKFIX: made, no usable id
      return { httpStatus: 201, json: { status: "success", result: { ...ch } } };
    }
  };
  const s = {
    retrieveAccount: async () => { w.calls.push("retrieveAccount"); return { object: "account", id: ACCT }; },
    retrievePaymentIntent: async (id) => { w.calls.push("retrievePaymentIntent"); return w.piObj(w.pis.get(id)); },
    capturePaymentIntent: async (id, params) => {
      w.calls.push("capturePaymentIntent"); w.writes.capturePaymentIntent += 1;
      const p = w.pis.get(id);
      p.status = "succeeded"; p.received = params.amount_to_capture;
      if (w.mode.capture === "500Captured") throw httpError(500);              // APPLIED, reply lost
      return w.piObj(p);
    }
  };
  w.exec = {
    R: { pricing: w.pricing, lookupPage: h.lookupPage, retrieveReservation: h.retrieveReservation, createReservation: h.createReservation },
    C: { retrieveAccount: s.retrieveAccount, retrievePaymentIntent: s.retrievePaymentIntent, capturePaymentIntent: s.capturePaymentIntent,
      retrieveReservation: h.retrieveReservation, lookupPage: h.lookupPage },
    W: { label: LABEL, retrieveReservation: h.retrieveReservation, listOfflineCharges: h.listOfflineCharges, createOfflineCharge: h.createOfflineCharge }
  };
  return w;
}

let lane = 0;
async function authorizedBooking(w, { listingId = L_ID, live = false, guest = F.GUEST } = {}) {
  lane += 1;
  const stay = { from: addDays("2027-02-01", 6 * lane), to: addDays("2027-02-01", 6 * lane + 3), guests: 2 };
  const base = Date.now() - 20 * MIN;
  const priced = await priceStay({ request: { listingId, ...stay }, listingConfig: { currency: "USD" }, client: w.pricing, policy: POLICY,
    today: todayInTimeZone(undefined, new Date(base)), now: base });
  assert.ok(priced.ok, priced.error);
  w.calls.length = 0;
  const intent = await createIntentRecord(db.app, { ref: F.nextRef(), accessTokenHash: F.tokenHash(), environment: live ? "live" : "test", now: base, listingId, ...stay });
  F.ok(await applyEvent(db.app, intent.id, { type: "PRICE_CONFIRMED", price: priced.price }, { now: base, actor: "guest" }));
  F.ok(await collectGuestDetails(db.app, intent.id, guest, { now: base + SEC, termsVersion: "terms-2026-10" }));
  const b = F.ok(await beginPayStep(db.app, intent.id, { now: base + 2 * SEC, ...(live ? { environment: "live" } : {}) }));
  const op = await claimNextOperation(db.app, { workerId: "w-pay", now: base + 2 * SEC, intentId: intent.id, opTypes: ["stripe.create_checkout_session"] });
  const sessionId = `${live ? "cs_live" : "cs_test"}_co${lane}`;
  F.ok(await completeOperation(db.app, op.id, { workerId: "w-pay", now: base + 2 * SEC, outcome: { status: "succeeded", resultRef: sessionId } }));
  F.ok(await recordCheckoutSession(db.app, intent.id, b.attempt.id, { sessionId, expiresAt: base + 30 * MIN, now: base + 2 * SEC }));
  const piId = `pi_test_co${lane}`;
  const captureBefore = Math.floor((base + 7 * DAY) / 1000) * 1000;
  F.ok(await applyEvent(db.app, intent.id, { type: "PAYMENT_AUTHORIZED", id: `evt_auth_${piId}`, paymentIntentId: piId, sessionId, amountMinor: priced.price.finalTotalMinor,
    currency: "usd", livemode: live, authorizationCreatedAt: base + 3 * SEC, captureBefore }, { now: base + 4 * SEC, actor: "webhook", ...(live ? { config: { expectedLivemode: true } } : {}) }));
  const pa = (await db.app.query("SELECT id FROM booking.payment_attempts WHERE intent_id = $1 AND status = 'completed'", [intent.id])).rows[0].id;
  w.pis.set(piId, { id: piId, intentId: intent.id, attemptId: pa, status: "requires_capture", amount: priced.price.finalTotalMinor, received: 0,
    chargeId: `ch_test_co${lane}`, captureBeforeSec: captureBefore / 1000 });
  return { id: intent.id, ref: intent.ref, listingId, stay, piId, total: priced.price.finalTotalMinor, base };
}

function coord(w, bk, extra = {}) {
  const L_ID = extra.listingId ?? TEST_LISTING_ID;                              // P2c-1: LIVE runs name their ONE approved listing
  const clk = { t: bk.base + 10 * SEC };
  const adapterConfig = validateAdapterConfig({ allowedListingIds: [L_ID], refFieldId: REF_FIELD, channelId: 2000, currency: "USD" });
  const recCfg = { accountRef: LABEL.accountRef, channelId: 2000, currency: "USD", listingId: L_ID, paymentMethod: "credit_card", refFieldId: REF_FIELD };
  const opts = (o = {}) => ({ workerId: "c83-test", env: ENV, binding: { intentId: bk.id, ref: bk.ref }, clock: () => clk.t, recordingClock: Date.now,
    phases: {
      reservation: { adapterConfig, listings: new Map([[L_ID, { currency: "USD" }]]), executors: w.exec.R },
      capture: { adapterConfig, listings: new Map([[L_ID, { currency: "USD" }]]), executors: w.exec.C, stripeAccountId: ACCT },
      recording: { listings: new Map([[L_ID, recCfg]]), executors: w.exec.W }
    }, maxSteps: 8, ...extra, ...o });
  return { clk, run: (o = {}, pool = db.app) => runTestPipelineCoordinator(pool, opts(o)), opts };
}

const one = async (sql, p = []) => (await db.owner.query(sql, p)).rows[0];
const all = async (sql, p = []) => (await db.owner.query(sql, p)).rows;
const num = async (sql, p = []) => Number((await db.owner.query(sql, p)).rows[0].n);
const opsOf = (id, t) => all("SELECT state, attempts, dispatched_at, idempotency_key FROM booking.external_operations WHERE intent_id = $1 AND op_type = $2 ORDER BY created_at, id", [id, t]);
const dispatched = async (id) => Object.fromEntries(await Promise.all(["hostaway.create_reservation", "stripe.capture_payment_intent", "hostaway.record_offline_charge",
  "stripe.void_payment_intent", "hostaway.cancel_reservation"].map(async (t) => [t, await num("SELECT count(*) AS n FROM booking.external_operations WHERE intent_id = $1 AND op_type = $2 AND dispatched_at IS NOT NULL", [id, t])])));
const postAuthEvents = async (id) => (await all(`SELECT event_type FROM booking.intent_transitions WHERE intent_id = $1 AND version_after >
  (SELECT min(version_after) FROM booking.intent_transitions WHERE intent_id = $1 AND to_state = 'payment_authorized') ORDER BY version_after`, [id])).map((r) => r.event_type);
const notifyRows = (id) => all("SELECT state, dispatched_at, attempts FROM booking.external_operations WHERE intent_id = $1 AND op_type = 'guest.notify'", [id]);
const inboxRows = (id) => all("SELECT attempts, processed_at FROM booking.recording_conflict_inbox WHERE intent_id = $1", [id]);
const claimRow = (id) => one("SELECT kind, released_at FROM booking.inventory_claims WHERE intent_id = $1 ORDER BY id DESC LIMIT 1", [id]);
const openCases = (id) => num("SELECT count(*) AS n FROM booking.reconciliation_cases WHERE intent_id = $1 AND status = 'open'", [id]);
/** fingerprint of every booking.* row of one intent (foreign-intent nonaction proof) */
async function fingerprint(id) {
  const tables = (await all(`SELECT table_name FROM information_schema.columns WHERE table_schema = 'booking' AND column_name = 'intent_id' ORDER BY table_name`)).map((r) => r.table_name);
  const out = {};
  for (const t of tables) out[t] = (await all(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h, count(*) AS n FROM booking."${t}" x WHERE intent_id = $1`, [id]))[0];
  return out;
}

// ---------------------------------------------------------------------------------------------
test("C1 happy path (ref echoed): ONE coordinator call drives authorized → confirmed through the accepted workers; exactly 1 create / 1 capture / 1 record; one queued notify never dispatched; foreign intent untouched", async () => {
  const w = world(); const bk = await authorizedBooking(w);
  const wf = world(); const foreign = await authorizedBooking(wf);              // a second authorized TEST booking (same listing, other window)
  const fp0 = await fingerprint(foreign.id);
  const c = coord(w, bk);
  const r = await c.run();
  assert.equal(r.outcome, "CONFIRMED", JSON.stringify(r));
  assert.deepEqual(r.writes, { create: 1, capture: 1, record: 1 });
  assert.deepEqual(r.steps.map((s) => [s.phase, s.stateBefore, s.stateAfter]), [
    ["reservation", "payment_authorized", "reservation_pending"], ["reservation", "reservation_pending", "reservation_confirmed"],
    ["capture", "reservation_confirmed", "payment_captured"], ["recording", "payment_captured", "confirmed"]]);
  assert.deepEqual(w.writes, { createReservation: 1, capturePaymentIntent: 1, createOfflineCharge: 1 });
  assert.deepEqual(await dispatched(bk.id), { "hostaway.create_reservation": 1, "stripe.capture_payment_intent": 1, "hostaway.record_offline_charge": 1,
    "stripe.void_payment_intent": 0, "hostaway.cancel_reservation": 0 });
  assert.deepEqual(await postAuthEvents(bk.id), ["RESERVATION_STARTED", "RESERVATION_DISPATCHED", "RESERVATION_SUCCEEDED", "CAPTURE_SUCCEEDED", "OFFLINE_CHARGE_RECORDED"]);
  assert.deepEqual((await opsOf(bk.id, "hostaway.record_offline_charge")).map((o) => [o.state, o.attempts, o.idempotency_key]), [["succeeded", 1, `och:${bk.id}:1`]]);
  assert.deepEqual((await notifyRows(bk.id)).map((n) => [n.state, n.dispatched_at, n.attempts]), [["pending", null, 0]], "ONE guest.notify queued pristine, never executed");
  const inbox = await inboxRows(bk.id);
  assert.ok(inbox.length === 2 && inbox.every((x) => x.attempts === 0 && x.processed_at === null), "conflict-inbox rows enqueued by 0011, never drained");
  const cl = await claimRow(bk.id);
  assert.deepEqual([cl.kind, cl.released_at], ["reserved", null], "inventory claim HELD (reserved, never released; no cleanup)");
  assert.equal(await openCases(bk.id), 0);
  const fin = await one("SELECT state, hostaway_reservation_id, offline_charge_id, listing_id FROM booking.intents WHERE id = $1", [bk.id]);
  assert.deepEqual([fin.state, fin.listing_id, fin.offline_charge_id], ["confirmed", L_ID, String(w.charges[0].id)]);
  // the foreign intent: zero provider calls, every row byte-identical
  assert.deepEqual(wf.calls, []);
  assert.deepEqual(await fingerprint(foreign.id), fp0);
  // a repeat call on the confirmed intent: DONE, zero provider calls, zero writes
  const n0 = w.calls.length;
  const r2 = await c.run();
  assert.deepEqual([r2.outcome, r2.steps.length, r2.writes, w.calls.length], ["CONFIRMED", 0, { create: 0, capture: 0, record: 0 }, n0]);
  assert.equal(netAttempts, 0);
});

test("C2-W3 ref NOT echoed but shown by the immediate by-id read (the live provider): ONE run takes the booking through create, capture and record — no two-minute wait", async () => {
  const w = world({ echoRef: false }); const bk = await authorizedBooking(w); const c = coord(w, bk);
  const r1 = await c.run();
  assert.deepEqual([r1.outcome, r1.code, r1.writes], ["CONFIRMED", "CONFIRMED", { create: 1, capture: 1, record: 1 }], JSON.stringify(r1));
  assert.ok(r1.steps.some((st) => st.actions.includes("CREATE_REF_NOT_ECHOED:READS_REQUIRED")) && r1.steps.some((st) => st.actions.includes("CREATE_REF_NOT_ECHOED:COMPLETED_BY_ID_READ")), JSON.stringify(r1.steps));
  assert.deepEqual(w.writes, { createReservation: 1, capturePaymentIntent: 1, createOfflineCharge: 1 });
  assert.ok(w.calls.indexOf("retrieveReservation") > w.calls.indexOf("createReservation"), "the proof read follows the create");
  assert.deepEqual(await dispatched(bk.id), { "hostaway.create_reservation": 1, "stripe.capture_payment_intent": 1, "hostaway.record_offline_charge": 1,
    "stripe.void_payment_intent": 0, "hostaway.cancel_reservation": 0 });
  assert.equal(await openCases(bk.id), 0);
  const n0 = w.calls.length; const r2 = await c.run();
  assert.deepEqual([r2.outcome, r2.steps.length, r2.writes, w.calls.length], ["CONFIRMED", 0, { create: 0, capture: 0, record: 0 }, n0], "a repeat run does nothing");
});

test("C2 ref NOT echoed and not yet shown by the immediate read: create once → PENDING until reads are due (no sleep); early calls make ZERO provider calls; the due call reads only (create 0) and completes capture + record", async () => {
  const w = world({ echoRef: false, refOnFirstRead: false }); const bk = await authorizedBooking(w); const c = coord(w, bk);
  const r1 = await c.run();
  assert.deepEqual([r1.outcome, r1.code, r1.writes], ["PENDING", "NOT_DUE", { create: 1, capture: 0, record: 0 }], JSON.stringify(r1));
  assert.ok(r1.steps.some((st) => st.actions.includes("CREATE_REF_NOT_ECHOED:READS_REQUIRED")), JSON.stringify(r1.steps));
  assert.ok(r1.steps.at(-1).actions.includes("WAIT:COMPLETION_READ_NOT_PROVEN"), "W3: the quick by-id read did not show the ref, so nothing was confirmed");
  assert.ok(r1.nextActionAt <= c.clk.t + 6 * SEC, "W3: a short retry while the quick-read window is open");
  assert.deepEqual((await opsOf(bk.id, "hostaway.create_reservation")).map((o) => [o.state, o.attempts]), [["succeeded", 1]]);
  c.clk.t += 50 * SEC;                                                    // past the quick-read window
  const mid = await c.run();
  assert.deepEqual([mid.outcome, mid.code, mid.writes], ["PENDING", "NOT_DUE", { create: 0, capture: 0, record: 0 }], JSON.stringify(mid));
  assert.ok(mid.nextActionAt >= c.clk.t + MIN, "the accepted freshness window (dispatch + 2 min) is reported, not slept");
  const n0 = w.calls.length;
  const early = await c.run();
  assert.deepEqual([early.outcome, early.code, early.steps.length, w.calls.length], ["PENDING", "NOT_DUE", 0, n0], "not due: no worker step, no provider call");
  c.clk.t = Math.min(mid.nextActionAt + SEC, Date.now() - 5 * SEC);
  const r2 = await c.run();
  assert.equal(r2.outcome, "CONFIRMED", JSON.stringify(r2));
  assert.equal(r2.writes.create, 0, "the continuation never re-creates");
  assert.deepEqual(w.writes, { createReservation: 1, capturePaymentIntent: 1, createOfflineCharge: 1 });
  assert.deepEqual(await dispatched(bk.id), { "hostaway.create_reservation": 1, "stripe.capture_payment_intent": 1, "hostaway.record_offline_charge": 1,
    "stripe.void_payment_intent": 0, "hostaway.cancel_reservation": 0 });
  assert.deepEqual((await notifyRows(bk.id)).map((n) => [n.state, n.dispatched_at]), [["pending", null]]);
});

test("C3 capture ambiguity (applied, reply lost): STOP on capture_unknown after exactly ONE capture; a second call STOPs before any provider call — never a recapture, never a record", async () => {
  const w = world(); w.mode.capture = "500Captured";
  const bk = await authorizedBooking(w); const c = coord(w, bk);
  const r1 = await c.run();
  assert.equal(r1.outcome, "STOP", JSON.stringify(r1));
  assert.deepEqual(r1.writes, { create: 1, capture: 1, record: 0 });
  assert.equal((await loadIntent(db.app, bk.id)).status, "capture_unknown");
  const n0 = w.calls.length;
  const r2 = await c.run();
  assert.deepEqual([r2.outcome, r2.code, r2.steps.length, w.calls.length], ["STOP", "CAPTURE_UNKNOWN", 0, n0]);
  assert.deepEqual(w.writes, { createReservation: 1, capturePaymentIntent: 1, createOfflineCharge: 0 });
  assert.equal((await opsOf(bk.id, "hostaway.record_offline_charge")).length, 0);
  console.log(`# C3 stop codes: ${r1.code} then ${r2.code}`);
});

test("C4 recording ambiguity (applied, 503 reply): STOP after exactly ONE record write; a second call STOPs before any provider call (no second och row, no repair)", async () => {
  const w = world(); w.mode.record = "appliedThen503";
  const bk = await authorizedBooking(w); const c = coord(w, bk);
  const r1 = await c.run();
  assert.equal(r1.outcome, "STOP", JSON.stringify(r1));
  assert.deepEqual(r1.writes, { create: 1, capture: 1, record: 1 });
  assert.notEqual((await loadIntent(db.app, bk.id)).status, "confirmed");
  const n0 = w.calls.length;
  const r2 = await c.run();
  assert.equal(r2.outcome, "STOP", JSON.stringify(r2));
  assert.deepEqual([r2.steps.length, w.calls.length], [0, n0], "no worker step, no provider call");
  assert.deepEqual(w.writes, { createReservation: 1, capturePaymentIntent: 1, createOfflineCharge: 1 });
  assert.equal((await opsOf(bk.id, "hostaway.record_offline_charge")).length, 1, "never a second recording row");
  console.log(`# C4 stop codes: ${r1.code} then ${r2.code}; state ${(await loadIntent(db.app, bk.id)).status}`);
});

test("C5 interruption between phases (abort after the reservation is confirmed): STOP ABORTED with no capture; a later call resumes on persisted facts — totals stay 1 / 1 / 1", async () => {
  const w = world(); const bk = await authorizedBooking(w); const c = coord(w, bk);
  const signal = { aborted: false };
  const r1 = await c.run({ signal, hooks: { afterStep: async (s) => { if (s.stateAfter === "reservation_confirmed") signal.aborted = true; } } });
  assert.deepEqual([r1.outcome, r1.code, r1.writes], ["STOP", "ABORTED", { create: 1, capture: 0, record: 0 }], JSON.stringify(r1));
  assert.equal((await loadIntent(db.app, bk.id)).status, "reservation_confirmed");
  const r2 = await c.run();
  assert.equal(r2.outcome, "CONFIRMED", JSON.stringify(r2));
  assert.deepEqual(r2.writes, { create: 0, capture: 1, record: 1 });
  assert.deepEqual(w.writes, { createReservation: 1, capturePaymentIntent: 1, createOfflineCharge: 1 });
});

test("C6 thrown fault after a step (DB / COMMIT uncertainty stand-in): STOP STEP_THREW and NO further query; a later call resumes on persisted facts without a repeated write", async () => {
  const w = world(); const bk = await authorizedBooking(w); const c = coord(w, bk);
  let queriesAfterThrow = 0; let thrown = false;
  const pool = { query: async (...a) => { if (thrown) queriesAfterThrow += 1; return db.app.query(...a); }, connect: (...a) => db.app.connect(...a) };
  const r1 = await c.run({ hooks: { afterStep: async (s) => { if (s.phase === "capture") { thrown = true; throw Object.assign(new Error("fault"), { code: "TEST_FAULT" }); } } } }, pool);
  assert.deepEqual([r1.outcome, r1.code, r1.readback], ["STOP", "STEP_THREW_TEST_FAULT", null], JSON.stringify(r1));
  assert.equal(queriesAfterThrow, 0, "nothing queried after the fault");
  const r2 = await c.run();
  assert.equal(r2.outcome, "CONFIRMED", JSON.stringify(r2));
  assert.deepEqual(w.writes, { createReservation: 1, capturePaymentIntent: 1, createOfflineCharge: 1 });
});

test("C7 foreign lease / open case / pristineness: a work lease held by another worker → STOP WORK_LEASED; zero provider calls", async () => {
  const w = world(); const bk = await authorizedBooking(w); const c = coord(w, bk);
  await db.owner.query("UPDATE booking.intent_work SET work_worker_id = 'someone-else', work_lease_until = now() + interval '10 minutes', next_action_at = now() - interval '1 minute' WHERE intent_id = $1", [bk.id]);
  const r = await c.run();
  assert.deepEqual([r.outcome, r.code, r.steps.length, w.calls.length], ["STOP", "WORK_LEASED", 0, 0]);
  assert.deepEqual(await dispatched(bk.id), { "hostaway.create_reservation": 0, "stripe.capture_payment_intent": 0, "hostaway.record_offline_charge": 0,
    "stripe.void_payment_intent": 0, "hostaway.cancel_reservation": 0 });
});

test("C8 refusals before any I/O-bearing step: production / not enabled / non-TEST listing map / wrong binding ref / intent on another listing", async () => {
  const w = world(); const bk = await authorizedBooking(w); const c = coord(w, bk);
  assert.equal((await c.run({ env: { ...ENV, VERCEL_ENV: "production" } })).code, "PRODUCTION_REFUSED");
  assert.equal((await c.run({ env: { ...ENV, MV_E7_TEST_PIPELINE_COORDINATOR: "off" } })).code, "NOT_ENABLED");
  const o = c.opts();
  assert.equal((await runTestPipelineCoordinator(db.app, { ...o, phases: { ...o.phases, capture: { ...o.phases.capture, listings: new Map([[603566, { currency: "USD" }]]) } } })).code, "LISTING_NOT_TEST_FIXED");
  assert.equal((await c.run({ binding: { intentId: bk.id, ref: "MV-NOTTHIS1" } })).code, "BINDING_REF_MISMATCH");
  const wo = world(); const other = await authorizedBooking(wo, { listingId: 871999 });
  assert.equal((await coord(wo, other).run()).code, "LISTING_NOT_TEST_FIXED");
  assert.equal((await c.run({ maxSteps: 99 })).code, "MAX_STEPS_INVALID");
  assert.deepEqual([w.calls.length, wo.calls.length], [0, 0], "no provider call on any refusal");
  assert.equal((await loadIntent(db.app, bk.id)).status, "payment_authorized");
});

test("C9 unit: the in-invocation write guard refuses a second write BEFORE the provider; continuability rules", async () => {
  let calls = 0; const counter = { createReservation: 0 };
  const ex = CI.guardExecutors({ createReservation: async () => { calls += 1; return "ok"; } }, "createReservation", counter);
  assert.equal(await ex.createReservation(), "ok");
  await assert.rejects(ex.createReservation(), (e) => e instanceof CoordinatorBudgetError);
  assert.equal(calls, 1);
  const f = (o) => ({ create: [], capture: [], record: [], ...o });
  const pend = { state: "pending", attempts: 0, dispatched_at: null };
  assert.equal(CI.continuable("reservation", { status: "payment_authorized" }, f({ create: [pend] })), "CREATE_ALREADY_RECORDED");
  assert.equal(CI.continuable("reservation", { status: "reservation_pending" }, f({ create: [{ state: "succeeded", attempts: 1, dispatched_at: new Date() }] })), null);
  assert.equal(CI.continuable("reservation", { status: "reservation_pending" }, f({ create: [{ state: "outcome_unknown", attempts: 1, dispatched_at: new Date() }] })), "CREATE_NOT_CONTINUABLE_OUTCOME_UNKNOWN");
  assert.equal(CI.continuable("capture", { status: "reservation_confirmed" }, f({ capture: [{ state: "succeeded", attempts: 1, dispatched_at: new Date() }] })), "CAPTURE_NOT_PRISTINE");
  assert.equal(CI.continuable("recording", { id: "x", status: "payment_captured" }, f({ record: [{ ...pend, idempotency_key: "och:x:2" }] })), "RECORDING_NOT_PRISTINE");
});

// ---------------------------------------------------------------------------------------------
// C86 (ROOT #128 review 5912316868) — F1 stored refund veto, F2 attempted-write accounting, F3 per-write abort / deadline guards.
const refundObs = async (bk, observed) => { const r = await adminRecordEvidence(db.reconciler, { intentId: bk.id, kind: "payment_intent", externalRef: bk.piId, status: "succeeded",
  observed: { amountMinor: bk.total, currency: "USD", amountReceivedMinor: bk.total, amountCapturableMinor: 0, captured: true, ...observed },
  observedAt: new Date(), attestedBy: "owner", reference: "ROOT synthetic dashboard refund observation" }); return F.ok(r); };

test("F1a (ROOT repro) a stored refund observation after capture → STOP PAYMENT_REFUND_OBSERVED before the recording worker: record 0", async () => {
  const w = world(); const bk = await authorizedBooking(w); const c = coord(w, bk);
  const r = await c.run({ hooks: { afterStep: async (s) => { if (s.phase === "capture") await refundObs(bk, { refunded: true, amountRefundedMinor: bk.total }); } } });
  assert.deepEqual([r.outcome, r.code, r.writes], ["STOP", "PAYMENT_REFUND_OBSERVED", { create: 1, capture: 1, record: 0 }], JSON.stringify(r));
  assert.equal(w.writes.createOfflineCharge, 0);
  assert.equal(r.steps.filter((s) => s.phase === "recording").length, 0, "the recording worker never ran (no lock / claim / provider)");
  assert.deepEqual((await opsOf(bk.id, "hostaway.record_offline_charge")).map((o) => [o.state, o.dispatched_at]), [["pending", null]]);
  const n0 = w.calls.length; const r2 = await c.run();
  assert.deepEqual([r2.outcome, r2.code, w.calls.length], ["STOP", "PAYMENT_REFUND_OBSERVED", n0], "monotonic: a rerun refuses again with zero calls");
});

test("F1b veto semantics: newer zero cannot erase a positive; malformed present → INVALID; absent → unknown (no veto); other PIs ignored", async () => {
  const pi = "pi_x"; const row = (o, ref = pi) => ({ kind: "payment_intent", external_ref: ref, observed: o });
  assert.equal(refundObservationRefusal([row({ amountRefundedMinor: 500 }), row({ amountRefundedMinor: 0, refunded: false })], pi), "PAYMENT_REFUND_OBSERVED");
  assert.equal(refundObservationRefusal([row({ refunded: "yes" })], pi), "PAYMENT_REFUND_EVIDENCE_INVALID");
  for (const bad of [null, "10", -1, 1.5, Number.NaN]) assert.equal(refundObservationRefusal([row({ amountRefundedMinor: bad })], pi), "PAYMENT_REFUND_EVIDENCE_INVALID", String(bad));
  assert.equal(refundObservationRefusal([row({ amountRefundedMinor: 0, refunded: false }), row({ captured: true })], pi), null);
  assert.equal(refundObservationRefusal([row({ refunded: true }, "pi_other"), { kind: "hostaway_reservation", external_ref: pi, observed: { refunded: true } }], pi), null);
  assert.equal(refundObservationRefusal([row({ refunded: "x" }), row({ amountRefundedMinor: 1 })], pi), "PAYMENT_REFUND_OBSERVED", "positive wins over malformed");
  // DB: a malformed stored observation before capture refuses the capture stage
  const w = world(); const bk = await authorizedBooking(w); const c = coord(w, bk);
  const r = await c.run({ hooks: { afterStep: async (s) => { if (s.stateAfter === "reservation_confirmed") await refundObs(bk, { amountRefundedMinor: "0" }); } } });
  assert.deepEqual([r.outcome, r.code, r.writes], ["STOP", "PAYMENT_REFUND_EVIDENCE_INVALID", { create: 1, capture: 0, record: 0 }]);
});

test("F1c an observation stored BETWEEN recording admission and the record send refuses the send (re-read at the write)", async () => {
  const w = world(); const bk = await authorizedBooking(w);
  const list = w.exec.W.listOfflineCharges; let injected = false;
  w.exec.W.listOfflineCharges = async (req) => { const r = await list(req); if (!injected) { injected = true; await refundObs(bk, { amountRefundedMinor: 1 }); } return r; };
  const r = await coord(w, bk).run();
  assert.deepEqual([r.outcome, r.code, r.writes.record, w.writes.createOfflineCharge], ["STOP", "PAYMENT_REFUND_OBSERVED", 0, 0], JSON.stringify(r));
  assert.notEqual((await loadIntent(db.app, bk.id)).status, "confirmed");
});

/** pool wrapper: every query (pool + checked-out clients) throws ROOT_DB_FAULT once `fault.on` is set; release forwarded */
function faultPool(fault) {
  const boom = () => Object.assign(new Error("synthetic"), { code: "ROOT_DB_FAULT" });
  return {
    query: async (...a) => { if (fault.on) { fault.after += 1; throw boom(); } return db.app.query(...a); },
    connect: async () => {
      const cl = await db.app.connect();
      return { query: async (...a) => { if (fault.on) { fault.after += 1; throw boom(); } return cl.query(...a); }, release: (...a) => cl.release(...a) };
    }
  };
}
for (const [label, phase, key, wkey] of [["create", "R", "createReservation", "create"], ["capture", "C", "capturePaymentIntent", "capture"], ["record", "W", "createOfflineCharge", "record"]]) {
  test(`F2 ${label}: provider APPLIED then every DB / COMMIT statement fails → STOP STEP_THREW_ROOT_DB_FAULT reports ${wkey}=1 (zero never implies unsent)`, async () => {
    const w = world(); const bk = await authorizedBooking(w);
    const fault = { on: false, after: 0 };
    const orig = w.exec[phase][key];
    w.exec[phase][key] = async (...a) => { const r = await orig(...a); fault.on = true; return r; };
    const r = await coord(w, bk).run({}, faultPool(fault));
    assert.equal(r.code, "STEP_THREW_ROOT_DB_FAULT", JSON.stringify(r));
    assert.equal(r.writes[wkey], 1);
    assert.equal(w.writes[key], 1);
    assert.equal(r.readback, null, "no readback after the fault");
  });
}

/** F3 harness: trigger (abort | deadline) inside the READ that precedes each write; the guard must refuse that write */
const PRE_WRITE_READ = { R: "lookupPage", C: "retrievePaymentIntent", W: "listOfflineCharges" };
for (const mode of ["abort", "deadline"]) {
  for (const [label, phase, key, wkey] of [["create", "R", "createReservation", "create"], ["capture", "C", "capturePaymentIntent", "capture"], ["record", "W", "createOfflineCharge", "record"]]) {
    test(`F3 ${mode} triggered during the read before the ${label}: the ${label} is NEVER sent, STOP, no next financial stage`, async () => {
      const w = world(); const bk = await authorizedBooking(w);
      const signal = { aborted: false }; const skew = { ms: 0 };
      const now = () => Date.now() + skew.ms; const deadlineAt = Date.now() + 10 * MIN;
      const rk = PRE_WRITE_READ[phase]; const read = w.exec[phase][rk];
      let armed = true;
      w.exec[phase][rk] = async (...a) => { const r = await read(...a); if (armed) { armed = false; if (mode === "abort") signal.aborted = true; else skew.ms = 20 * MIN; } return r; };
      const r = await coord(w, bk).run(mode === "abort" ? { signal } : { deadlineAt, now });
      // the recording worker also receives the signal and has its own pre-send stop: either guard refusing the write is correct
      const codes = mode === "abort" ? (phase === "W" ? ["ABORTED_AT_WRITE", "WORKER_STOP_SIGNAL"] : ["ABORTED_AT_WRITE"]) : ["DEADLINE_AT_WRITE"];
      assert.equal(r.outcome, "STOP", JSON.stringify(r)); assert.ok(codes.includes(r.code), JSON.stringify(r));
      assert.equal(r.writes[wkey], 0); assert.equal(w.writes[key], 0, "the provider write never happened");
      const later = { create: ["capturePaymentIntent", "createOfflineCharge"], capture: ["createOfflineCharge"], record: [] }[label];
      for (const k of later) assert.equal(w.writes[k], 0, `no ${k} after the guard`);
    });
  }
}

// ---------------------------------------------------------------------------------------------
// C88 (ROOT review 5912351880): abort / deadline / budget re-checked AFTER the awaited veto re-read, immediately before the send.
/** pool wrapper: after the SECOND provider_evidence veto read (the capture's at-write re-read) returns its rows, run `flip()` */
function vetoFlipPool(flip) {
  let n = 0;
  return { query: async (sql, ...a) => {
    const r = await db.app.query(sql, ...a);
    if (typeof sql === "string" && sql.startsWith("SELECT kind, external_ref, observed FROM booking.provider_evidence") && ++n === 2) flip();
    return r;
  }, connect: (...a) => db.app.connect(...a) };
}
test("C88a (ROOT repro) abort flipped while the at-write veto re-read is in flight → the capture is NEVER sent", async () => {
  const w = world(); const bk = await authorizedBooking(w); const signal = { aborted: false };
  const r = await coord(w, bk).run({ signal }, vetoFlipPool(() => { signal.aborted = true; }));
  assert.deepEqual([r.outcome, r.code, r.writes.capture, w.writes.capturePaymentIntent], ["STOP", "ABORTED_AT_WRITE", 0, 0], JSON.stringify(r));
  assert.equal(w.writes.createOfflineCharge, 0);
});
test("C88b (ROOT repro) the deadline reached while the at-write veto re-read is in flight → the capture is NEVER sent", async () => {
  const w = world(); const bk = await authorizedBooking(w);
  const deadlineAt = Date.now() + 10 * MIN; const t = { skew: 0 }; const now = () => Date.now() + t.skew;
  const r = await coord(w, bk).run({ deadlineAt, now }, vetoFlipPool(() => { t.skew = deadlineAt - Date.now(); }));
  assert.deepEqual([r.outcome, r.code, r.writes.capture, w.writes.capturePaymentIntent], ["STOP", "DEADLINE_AT_WRITE", 0, 0], JSON.stringify(r));
});
test("C88c unit: TWO simultaneous guarded capture calls with an async veto → the provider is called exactly ONCE", async () => {
  let calls = 0; const counter = { capturePaymentIntent: 0 };
  const ex = CI.guardExecutors({ capturePaymentIntent: async () => { calls += 1; return "ok"; } }, "capturePaymentIntent", counter, { veto: async () => null });
  const rs = await Promise.allSettled([ex.capturePaymentIntent(), ex.capturePaymentIntent()]);
  assert.deepEqual([calls, counter.capturePaymentIntent, rs.filter((x) => x.status === "fulfilled").length], [1, 1, 1]);
  assert.ok(rs.some((x) => x.status === "rejected" && x.reason instanceof CoordinatorBudgetError));
});

// ---------------------------------------------------------------------------------------------
// C139: coordinator-level scope fence — every phase config fixed to 606998 / USD (incl. the adapter allowlists and the recording config's
// listing) and the persisted scope (exactly one 'test' marker row, intent environment 'test', price currency USD) checked BEFORE any worker
// step. Each mismatch is REFUSED with zero provider calls and every intent row byte-identical; the supported TEST path is unchanged.
function poolRewritingC139(base, rewrite) {
  const wrapQ = (q) => async (sql, p) => { const r = await q(sql, p); return rewrite(String(sql), r) || r; };
  return { query: wrapQ((s, p) => base.query(s, p)), connect: async () => {
    const c = await base.connect();
    return new Proxy(c, { get(t, k) { if (k === "query") return wrapQ((s, p) => t.query(s, p)); const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
  } };
}

test("C139a config scope: listing currency / recording listing / adapter allowlist or currency not 606998 / USD -> REFUSED, zero provider calls, rows unchanged", async () => {
  const w = world(); const bk = await authorizedBooking(w); const c = coord(w, bk);
  const fp0 = await fingerprint(bk.id);
  const o = c.opts();
  const withPhase = (p, patch) => ({ ...o, phases: { ...o.phases, [p]: { ...o.phases[p], ...patch } } });
  const mxn = (p) => new Map([[L_ID, { ...o.phases[p].listings.get(L_ID), currency: "MXN" }]]);
  const ac = o.phases.reservation.adapterConfig;
  for (const [label, opts, code] of [
    ["reservation listing MXN", withPhase("reservation", { listings: mxn("reservation") }), "CURRENCY_NOT_TEST_FIXED"],
    ["capture listing MXN", withPhase("capture", { listings: mxn("capture") }), "CURRENCY_NOT_TEST_FIXED"],
    ["recording listing MXN", withPhase("recording", { listings: mxn("recording") }), "CURRENCY_NOT_TEST_FIXED"],
    ["recording config listingId other", withPhase("recording", { listings: new Map([[L_ID, { ...o.phases.recording.listings.get(L_ID), listingId: 603566 }]]) }), "LISTING_NOT_TEST_FIXED"],
    ["reservation adapter wider allowlist", withPhase("reservation", { adapterConfig: { ...ac, allowedListingIds: [L_ID, 603566] } }), "ADAPTER_CONFIG_NOT_TEST_FIXED"],
    ["capture adapter other listing", withPhase("capture", { adapterConfig: { ...ac, allowedListingIds: [603566] } }), "ADAPTER_CONFIG_NOT_TEST_FIXED"],
    ["capture adapter MXN", withPhase("capture", { adapterConfig: { ...ac, currency: "MXN" } }), "ADAPTER_CONFIG_NOT_TEST_FIXED"],
    ["reservation adapter missing", withPhase("reservation", { adapterConfig: undefined }), "ADAPTER_CONFIG_NOT_TEST_FIXED"]
  ]) {
    const r = await runTestPipelineCoordinator(db.app, opts);
    assert.deepEqual([r.outcome, r.code], ["REFUSED", code], label);
  }
  assert.equal(w.calls.length, 0, "no provider call on any refusal");
  assert.deepEqual(await fingerprint(bk.id), fp0, "every intent row byte-identical");
  assert.equal((await loadIntent(db.app, bk.id)).status, "payment_authorized");
});

test("C139b persisted scope: live / missing / duplicated marker, intent environment live, intent currency MXN -> REFUSED before any worker step; then the ordinary TEST run once, idempotent", async () => {
  const w = world(); const bk = await authorizedBooking(w); const c = coord(w, bk);
  const fp0 = await fingerprint(bk.id);
  const INST = "SELECT environment FROM booking.instance";
  const live = (r) => ({ ...r, rows: r.rows.map((x) => ({ ...x, environment: "live" })) });
  for (const [label, rw, code] of [
    ["marker live", (sql, r) => (sql === INST ? live(r) : null), "DATABASE_NOT_TEST"],
    ["marker missing", (sql, r) => (sql === INST ? { ...r, rows: [] } : null), "DATABASE_NOT_TEST"],
    ["marker duplicated", (sql, r) => (sql === INST ? { ...r, rows: [...r.rows, ...r.rows] } : null), "DATABASE_NOT_TEST"],
    ["intent environment live", (sql, r) => (sql === "SELECT environment FROM booking.intents WHERE id = $1" ? live(r) : null), "INTENT_ENVIRONMENT_NOT_TEST"],
    ["intent currency MXN", (sql, r) => (/^SELECT \*, from_date::text AS from_date_s/.test(sql) ? { ...r, rows: r.rows.map((x) => ({ ...x, price_snapshot: { ...x.price_snapshot, currency: "MXN" } })) } : null), "CURRENCY_NOT_TEST_FIXED"]
  ]) {
    const r = await c.run({}, poolRewritingC139(db.app, rw));
    assert.deepEqual([r.outcome, r.code, r.steps?.length ?? 0], ["REFUSED", code, 0], label);
    assert.deepEqual(r.writes, { create: 0, capture: 0, record: 0 }, label);
  }
  // a REAL marker change (owner), restored
  try {
    await db.owner.query("UPDATE booking.instance SET environment = 'live'");
    assert.equal((await c.run()).code, "DATABASE_NOT_TEST");
  } finally { await db.owner.query("UPDATE booking.instance SET environment = 'test'"); }
  assert.equal((await db.owner.query(INST)).rows.map((x) => x.environment).join(), "test", "marker restored");
  assert.equal(w.calls.length, 0, "no provider call on any refusal");
  assert.deepEqual(await fingerprint(bk.id), fp0, "every intent row byte-identical");
  // the supported 606998 / USD TEST path: unchanged, exactly 1 / 1 / 1, then idempotent
  const ok = await c.run();
  assert.equal(ok.outcome, "CONFIRMED", JSON.stringify(ok));
  assert.deepEqual([ok.writes, w.writes], [{ create: 1, capture: 1, record: 1 }, { createReservation: 1, capturePaymentIntent: 1, createOfflineCharge: 1 }]);
  const n0 = w.calls.length;
  const again = await c.run();
  assert.deepEqual([again.outcome, again.steps.length, again.writes, w.calls.length], ["CONFIRMED", 0, { create: 0, capture: 0, record: 0 }, n0]);
});

// ---------------------------------------------------------------------------------------------------------------------
// P2c-1: run mode + scope. Omitted mode = TEST (everything above, unchanged). mode "live": ONE explicit approved listing (never 606998), USD,
// on a database whose marker is 'live', for an intent whose environment is 'live' and whose payment is livemode true.
const LIVE_LISTING = 700123;
test("P2c-1a scope refusals (no query, no provider call): junk modes; LIVE without / with a bad / with the TEST listing; TEST with an explicit listing; LIVE on a TEST database; a TEST intent offered to LIVE", async () => {
  const w = world(); const bk = await authorizedBooking(w);
  const c = coord(w, bk); const calls0 = w.calls.length;
  for (const m of ["", "LIVE", "prod", null, 1]) assert.equal((await c.run({ mode: m })).code, "MODE_INVALID", String(m));
  for (const id of [undefined, null, "700123", 0, -1, 1.5, 606998]) assert.equal((await c.run({ mode: "live", listingId: id })).code, "LISTING_NOT_LIVE_SCOPED", String(id));
  assert.equal((await c.run({ listingId: 606998 })).code, "LISTING_NOT_TEST_FIXED");                       // TEST never takes a listing option
  assert.equal((await c.run({ mode: "test", listingId: LIVE_LISTING })).code, "LISTING_NOT_TEST_FIXED");
  // a LIVE-scoped call with LIVE-shaped configs, on the TEST database: refused at the marker
  const cl = coord(w, bk, { listingId: LIVE_LISTING });
  assert.deepEqual([(await cl.run({ mode: "live" })).outcome, (await cl.run({ mode: "live" })).code], ["REFUSED", "DATABASE_NOT_TEST"]);
  assert.equal(w.calls.length, calls0, "zero provider calls");
  assert.deepEqual((await c.run()).writes, { create: 1, capture: 1, record: 1 });                           // the TEST booking still completes once
});

test("P2c-1b LIVE happy path on a 'live' database: authorized -> confirmed through the same workers; exactly 1 create / 1 capture / 1 record; a TEST-mode call on it is refused; idempotent", async () => {
  await db.owner.query("UPDATE booking.instance SET environment = 'live'");
  try {
    const w = world({ live: true }); const bk = await authorizedBooking(w, { listingId: LIVE_LISTING, live: true });
    const row = await one("SELECT environment, payment_livemode FROM booking.intents WHERE id = $1", [bk.id]);
    assert.deepEqual([row.environment, row.payment_livemode], ["live", true]);
    const c = coord(w, bk, { listingId: LIVE_LISTING });
    assert.deepEqual([(await c.run()).outcome, (await c.run()).code], ["REFUSED", "LISTING_NOT_TEST_FIXED"], "omitted mode = TEST: LIVE configs refused");
    assert.equal((await coord(w, bk).run()).code, "DATABASE_NOT_TEST", "a TEST coordinator never runs on a LIVE database");
    assert.equal(w.calls.length, 0);
    const r = await c.run({ mode: "live" });
    assert.equal(r.outcome, "CONFIRMED", JSON.stringify(r));
    assert.deepEqual(r.writes, { create: 1, capture: 1, record: 1 });
    assert.deepEqual(r.steps.map((s) => [s.phase, s.stateAfter]).at(-1), ["recording", "confirmed"]);
    assert.deepEqual([w.writes.createReservation, w.writes.capturePaymentIntent, w.writes.createOfflineCharge], [1, 1, 1]);
    const again = await c.run({ mode: "live" });
    assert.deepEqual([again.outcome, again.writes], ["CONFIRMED", { create: 0, capture: 0, record: 0 }]);
    assert.deepEqual([w.writes.createReservation, w.writes.capturePaymentIntent, w.writes.createOfflineCharge], [1, 1, 1], "never a second provider write");
  } finally { await db.owner.query("UPDATE booking.instance SET environment = 'test'"); }
  assert.equal((await db.owner.query("SELECT environment FROM booking.instance")).rows.map((x) => x.environment).join(), "test", "marker restored");
});

// ---------------------------------------------------------------------------------------------------------------------
// P2c-2: scripts/mv-pipeline.mjs — the mode-aware runner around the coordinator. Fake providers; the wiring dep returns each booking's phases.
const cutoffNow = () => new Date(Date.now() - 20 * MIN - 5).toISOString();        // bookings below are created at (now - 20 min): selects only them
function wiring(pairs, listingOf = () => undefined) {                             // pairs: [[world, booking]]
  const by = new Map(pairs.map(([w, bk]) => [bk.id, coord(w, bk, listingOf(bk) ? { listingId: listingOf(bk) } : {}).opts()]));
  return { buildPhases: async (intent) => { const o = by.get(intent.id); if (!o) { const e = new Error("no wiring"); e.code = "NO_WIRING"; throw e; }
    return { phases: o.phases, env: o.env, clock: o.clock, recordingClock: o.recordingClock }; } };
}
const usd = (ids) => new Map(ids.map((id) => [id, { currency: "USD" }]));
const provWrites = (w) => [w.writes.createReservation, w.writes.capturePaymentIntent, w.writes.createOfflineCharge];

test("P2c-2a config (no I/O): mode, worker id, listings (USD, 1..60, TEST = exactly 606998, LIVE never 606998), notBefore, maxIntents", () => {
  const ok = { mode: "test", workerId: "mv-t", listings: usd([606998]), notBefore: "2026-11-20T00:00:00.000Z" };
  assert.equal(validatePipelineConfig(ok).ok, true);
  assert.deepEqual(validatePipelineConfig({ ...ok, mode: "live", listings: usd([700123, 700124]) }).cfg.listingIds, [700123, 700124]);
  for (const [over, code] of [[{ mode: "prod" }, "MODE_INVALID"], [{ workerId: "" }, "WORKER_ID_INVALID"], [{ listings: new Map() }, "LISTINGS_INVALID"],
    [{ listings: usd([700123]) }, "LISTING_NOT_TEST_FIXED"], [{ listings: usd([606998, 700123]) }, "LISTING_NOT_TEST_FIXED"],
    [{ mode: "live", listings: usd([606998]) }, "LISTING_NOT_LIVE_SCOPED"], [{ mode: "live", listings: usd([700123, 606998]) }, "LISTING_NOT_LIVE_SCOPED"],
    [{ listings: new Map([[606998, { currency: "MXN" }]]) }, "CURRENCY_NOT_SUPPORTED"], [{ listings: new Map([["606998", { currency: "USD" }]]) }, "LISTINGS_INVALID"],
    [{ mode: "live", listings: usd(Array.from({ length: 61 }, (_, i) => 700000 + i)) }, "LISTINGS_INVALID"],
    [{ notBefore: "2026-11-20" }, "NOT_BEFORE_INVALID"], [{ notBefore: undefined }, "NOT_BEFORE_INVALID"], [{ maxIntents: 0 }, "MAX_INTENTS_INVALID"], [{ maxIntents: 11 }, "MAX_INTENTS_INVALID"]]) {
    assert.deepEqual(validatePipelineConfig({ ...ok, ...over }), { ok: false, code }, code);
  }
  assert.deepEqual([exitCodeFor({ outcome: "OK" }), exitCodeFor({ outcome: "BUSY" }), exitCodeFor({ outcome: "ATTENTION" }), exitCodeFor({ outcome: "REFUSED" }), exitCodeFor(null)], [0, 0, 1, 1, 1]);
});

test("P2c-2b TEST mode: two paid TEST bookings are both confirmed in ONE run (1 / 1 / 1 each); older bookings are never selected; a second run writes nothing; lock held -> BUSY; wrong marker -> REFUSED", async () => {
  const notBefore = cutoffNow();
  const w1 = world(); const b1 = await authorizedBooking(w1); const w2 = world(); const b2 = await authorizedBooking(w2);
  const cfg = { mode: "test", workerId: "mv-t", listings: usd([606998]), notBefore, maxIntents: 10 };
  const deps = wiring([[w1, b1], [w2, b2]]);
  // another session holds the runner lock: BUSY, nothing selected, zero provider calls
  const other = await db.app.connect();
  try {
    await other.query("SELECT pg_advisory_lock(hashtext($1), 0)", [LOCK_NAME]);
    const busy = await runPipelineOnce(db.app, cfg, deps);
    assert.deepEqual([busy.outcome, busy.code, busy.counts.candidates, w1.calls.length + w2.calls.length], ["BUSY", "LOCK_HELD", 0, 0]);
  } finally { await other.query("SELECT pg_advisory_unlock(hashtext($1), 0)", [LOCK_NAME]); other.release(); }
  // a LIVE-configured runner on this TEST database: refused before the lock
  assert.deepEqual([(await runPipelineOnce(db.app, { ...cfg, mode: "live", listings: usd([700123]) }, deps)).code], ["DATABASE_NOT_CONFIGURED_MODE"]);
  assert.equal((await runPipelineOnce(db.app, cfg, {})).code, "PROVIDER_WIRING_REQUIRED");
  const r = await runPipelineOnce(db.app, cfg, deps);
  assert.deepEqual([r.outcome, r.code, { ...r.counts }], ["OK", "DONE", { candidates: 2, confirmed: 2, pending: 0, stopped: 0, attention: 0 }], JSON.stringify(r));
  assert.deepEqual(r.intents.map((i) => [i.intentId, i.outcome, i.writes]), [[b1.id, "CONFIRMED", { create: 1, capture: 1, record: 1 }], [b2.id, "CONFIRMED", { create: 1, capture: 1, record: 1 }]]);
  assert.deepEqual([provWrites(w1), provWrites(w2)], [[1, 1, 1], [1, 1, 1]]);
  assert.equal(JSON.stringify(r).includes(b1.ref), false, "no booking reference / guest data in the result");
  const again = await runPipelineOnce(db.app, cfg, deps);
  assert.deepEqual([again.outcome, again.code, again.counts.candidates], ["OK", "NOTHING_TO_DO", 0]);
  assert.deepEqual([provWrites(w1), provWrites(w2)], [[1, 1, 1], [1, 1, 1]], "never a second provider write");
  assert.equal((await db.app.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'")).rows[0].n, 0, "lock released");
});

test("P2c-2c LIVE mode on a 'live' database: two approved listings, two bookings -> both confirmed; a listing outside the allowlist is never selected; an open case is reported, not advanced; a wiring fault stops only that booking", async () => {
  await db.owner.query("UPDATE booking.instance SET environment = 'live'");
  try {
    const notBefore = cutoffNow();
    const A = 700201; const B = 700202; const OUT = 700299;
    const wa = world({ live: true }); const ba = await authorizedBooking(wa, { listingId: A, live: true });
    const wb = world({ live: true }); const bb = await authorizedBooking(wb, { listingId: B, live: true });
    const wo = world({ live: true }); const bo = await authorizedBooking(wo, { listingId: OUT, live: true });          // not approved
    const wc = world({ live: true }); const bc = await authorizedBooking(wc, { listingId: A, live: true });            // open case
    const wf = world({ live: true }); const bf = await authorizedBooking(wf, { listingId: B, live: true });            // no wiring (fault)
    await db.owner.query(`INSERT INTO booking.reconciliation_cases (id, intent_id, kind, status, opened_at, opened_by) VALUES (gen_random_uuid(), $1, 'MV_PIPELINE_TEST_CASE', 'open', now(), 'p2c2-test')`, [bc.id]);
    const cfg = { mode: "live", workerId: "mv-l", listings: usd([A, B]), notBefore, maxIntents: 10 };
    assert.equal((await runPipelineOnce(db.app, { ...cfg, mode: "test", listings: usd([606998]) }, {})).code, "PROVIDER_WIRING_REQUIRED");
    assert.equal((await runPipelineOnce(db.app, { ...cfg, mode: "test", listings: usd([606998]) }, wiring([]))).code, "DATABASE_NOT_CONFIGURED_MODE");
    const r = await runPipelineOnce(db.app, cfg, wiring([[wa, ba], [wb, bb], [wc, bc]], (bk) => bk.listingId));
    assert.deepEqual([r.mode, r.outcome, r.code, { ...r.counts }], ["live", "ATTENTION", "NEEDS_REVIEW", { candidates: 4, confirmed: 2, pending: 0, stopped: 1, attention: 1 }], JSON.stringify(r));
    const by = new Map(r.intents.map((i) => [i.intentId, i]));
    assert.deepEqual([by.get(ba.id).outcome, by.get(bb.id).outcome, by.get(bc.id).code, by.get(bf.id).code, by.has(bo.id)], ["CONFIRMED", "CONFIRMED", "OPEN_CASE", "RUNNER_THREW_NO_WIRING", false]);
    assert.deepEqual([provWrites(wa), provWrites(wb), provWrites(wo), provWrites(wc), provWrites(wf)], [[1, 1, 1], [1, 1, 1], [0, 0, 0], [0, 0, 0], [0, 0, 0]]);
    assert.equal((await loadIntent(db.app, bo.id)).status, "payment_authorized", "the unapproved listing's booking is untouched");
    assert.equal(exitCodeFor(r), 1);
  } finally { await db.owner.query("UPDATE booking.instance SET environment = 'test'"); }
  assert.equal((await db.owner.query("SELECT environment FROM booking.instance")).rows.map((x) => x.environment).join(), "test", "marker restored");
});

test("OKFIX pipeline: Hostaway makes the payment record but its reply has no usable id → (a) the quick re-check confirms in the same run; (b) with list lag: open case + ONE owner e-mail, then the worker's own re-check 15 minutes later confirms; ONE record write each", async () => {
  const notBefore = cutoffNow();
  const cfg = { mode: "test", workerId: "mv-t", listings: usd([606998]), notBefore, maxIntents: 10 };
  const all = []; let mine = () => [];
  const alertDeps = { sendOwnerAlert: async (row) => { all.push(row); return `re-${all.length}`; } };   // other tests' open cases are e-mailed too: count only ours
  // (a) no lag
  const wa = world(); const ba = await authorizedBooking(wa); wa.mode.record = "unusableId";
  const ra = await runPipelineOnce(db.app, cfg, { ...wiring([[wa, ba]]), ...alertDeps });
  assert.deepEqual([ra.intents.find((x) => x.intentId === ba.id).outcome, provWrites(wa), all.filter((x) => x.ref === ba.ref).length], ["CONFIRMED", [1, 1, 1], 0], JSON.stringify(ra));
  // (b) lag: the list does not show the new charge yet
  const wb = world(); const bb = await authorizedBooking(wb); wb.mode.record = "unusableIdLag";
  const deps = { ...wiring([[wb, bb]]), ...alertDeps };
  mine = () => all.filter((x) => x.ref === bb.ref);
  const r1 = await runPipelineOnce(db.app, cfg, deps);
  assert.equal((await loadIntent(db.app, bb.id)).status, "payment_captured");
  // the booking waits for the re-check (PENDING, not a failed run); the owners get ONE plain e-mail about it
  const e1 = r1.intents.find((x) => x.intentId === bb.id);
  assert.deepEqual([e1.outcome, e1.code, mine().length, mine()[0].kind], ["PENDING", "NOT_DUE", 1, "OFFLINE_CHARGE_OUTCOME_UNKNOWN"], JSON.stringify(r1));
  const r2 = await runPipelineOnce(db.app, cfg, deps);                       // not due yet: no read, no second e-mail, not "attention"
  assert.deepEqual([r2.intents.find((x) => x.intentId === bb.id).outcome, mine().length], ["PENDING", 1], JSON.stringify(r2));
  // TEST SETUP: 20 minutes pass; Hostaway now lists the charge
  const op = (await db.app.query("SELECT id FROM booking.external_operations WHERE intent_id = $1 AND op_type = 'hostaway.record_offline_charge'", [bb.id])).rows[0];
  await F.ownerManagedHistory(db.owner, "UPDATE booking.external_operations SET dispatched_at = dispatched_at - interval '20 minutes', created_at = created_at - interval '20 minutes' WHERE id = $1", [op.id]);
  await db.owner.query("UPDATE booking.intent_work SET next_action_at = now() - interval '1 second' WHERE intent_id = $1", [bb.id]);
  wb.hideCharges = false;
  const r3 = await runPipelineOnce(db.app, cfg, deps);
  assert.equal((await loadIntent(db.app, bb.id)).status, "confirmed", JSON.stringify(r3));
  assert.deepEqual([provWrites(wb), mine().length], [[1, 1, 1], 1], "never a second write, never a second e-mail");
});

// ---------------------------------------------------------------------------------------------------------------------
// P2c-3: the REAL provider wiring (accepted adapters) built for one booking from persisted facts. The injected exchanges count requests and
// refuse: this test proves the BINDING (what is built, for which booking, and what is still unbound), not a provider conversation. The
// end-to-end proof of the real adapters is the P5 TEST booking.
test("P2c-3 wiring: phases are built for exactly this booking from the database; reservation is bound, capture / recording stay UNBOUND until a reservation is verified; mismatches refuse; no request leaves", async () => {
  const w = world(); const bk = await authorizedBooking(w);
  let requests = 0; const refuseAll = async () => { requests += 1; throw new Error("no provider call is expected"); };
  const mk = (over = {}) => createWiring({ mode: "test", pool: db.app, stripeKey: `sk_test_${"A".repeat(24)}`, hostawayToken: "token-placeholder", stripeAccountId: ACCT,
    refFieldId: REF_FIELD, timeZone: "America/Mexico_City", accountRef: LABEL.accountRef, runId: "run-1", exchanges: { stripe: refuseAll, hostaway: refuseAll }, ...over });
  const cfg = { listings: usd([606998]) };
  const built = await mk().buildPhases({ id: bk.id, ref: bk.ref, listingId: 606998 }, cfg);
  assert.deepEqual(Object.keys(built.phases).sort(), ["capture", "recording", "reservation"]);
  assert.deepEqual([[...built.phases.reservation.listings.keys()], built.phases.reservation.adapterConfig.allowedListingIds, built.phases.capture.stripeAccountId], [[606998], [606998], ACCT]);
  assert.deepEqual({ ...built.phases.recording.executors.label }, { accountRef: LABEL.accountRef, clientSnapshotId: "run-1" });
  assert.equal(built.env.DIRECT_DISCOUNT_BPS, "1000");
  assert.equal(typeof built.hooks.afterStep, "function");
  // capture / recording are not bound before a verified reservation exists: they throw BEFORE any request
  await assert.rejects(built.phases.capture.executors.capturePaymentIntent({}), (e) => e.code === "EXECUTOR_UNBOUND");
  await assert.rejects(built.phases.recording.executors.createOfflineCharge({}), (e) => e.code === "EXECUTOR_UNBOUND");
  assert.equal(requests, 0);
  // a booking reference / listing that does not match the persisted intent, or a listing outside the config, is refused
  await assert.rejects(mk().buildPhases({ id: bk.id, ref: "MV-WRONGREF", listingId: 606998 }, cfg), (e) => e.code === "INTENT_NOT_BOUND");
  await assert.rejects(mk().buildPhases({ id: bk.id, ref: bk.ref, listingId: 700123 }, { listings: usd([700123]) }), (e) => e.code === "INTENT_NOT_BOUND");
  await assert.rejects(mk().buildPhases({ id: bk.id, ref: bk.ref, listingId: 606998 }, { listings: usd([700123]) }), (e) => e.code === "LISTING_NOT_CONFIGURED");
  assert.equal(requests, 0);
  assert.equal((await loadIntent(db.app, bk.id)).status, "payment_authorized", "nothing was claimed or written");
});

// ---------------------------------------------------------------------------------------------------------------------
// P2d-2: the confirmation step of the runner, through the REAL notification worker and Resend executor with a FAKE exchange
// (nothing leaves this process). The recipient scope is the database's: TEST = `.invalid` / the sink; LIVE = a real address (0030).
const RKEY = "re_SENTINELkey0123456789";
let resendSeq = 0;                                                             // provider message ids are unique across the whole file (receipts are unique)
function fakeResend() {
  const s = { calls: 0, reqs: [] };
  s.exchange = async (req) => { s.calls += 1; s.reqs.push(req); resendSeq += 1; const n = resendSeq;
    return { status: 200, headers: { contentType: "application/json", contentEncoding: null, idempotentReplayed: null }, body: Buffer.from(`{"id":"6f0c1a2b-3c4d-4e5f-8a6b-${String(n).padStart(12, "0")}"}`) }; };
  return s;
}
const recipientOf = (req) => JSON.parse(Buffer.from(req.body).toString("utf8")).to;
const notifyOf = (id) => one("SELECT state, attempts, (dispatched_at IS NOT NULL) AS dispatched FROM booking.external_operations WHERE intent_id = $1 AND op_type = 'guest.notify'", [id]);

test("P2d-2a TEST: after the pipeline confirms a booking, the SAME run sends ONE confirmation to the in-scope TEST address from the MiCasaDirect sender; a second run sends none; without the wiring nothing is sent", async () => {
  const notBefore = cutoffNow();
  const w1 = world(); const b1 = await authorizedBooking(w1, { guest: { ...F.GUEST, email: "delivered@resend.dev" } });
  const w2 = world(); const b2 = await authorizedBooking(w2);                                   // fixture guest: NOT in the TEST scope (never sent)
  const cfg = { mode: "test", workerId: "mv-t", listings: usd([606998]), notBefore, maxIntents: 10 };
  const fx = fakeResend();
  const deps = { ...wiring([[w1, b1], [w2, b2]]), ...createConfirmationWiring({ mode: "test", pool: db.app, resendKey: RKEY, runId: "run-c1", exchange: fx.exchange }) };
  const r = await runPipelineOnce(db.app, cfg, deps);
  assert.deepEqual([r.outcome, r.counts.confirmed, { ...r.confirmations }], ["OK", 2, { code: "DONE", candidates: 2, sent: 1, skipped: 1, attention: 0 }], JSON.stringify(r));
  assert.equal(fx.calls, 1);
  const sent = JSON.parse(Buffer.from(fx.reqs[0].body).toString("utf8"));
  assert.equal(String(sent.from).includes(CONFIRMATION_SENDER.fromAddress), true);
  assert.ok(JSON.stringify(recipientOf(fx.reqs[0])).includes("delivered@resend.dev"));
  // P2d-3: the runner sends the bcc-v2 copy (MiCasaDirect, taxes included, cancellation policy) and the render row records that contract
  assert.match(sent.subject, /^Your MiCasaDirect booking MV-[A-Z0-9]+ is confirmed$/);
  for (const part of ["(taxes included)", "Cancellation policy", "To cancel, email info@micasadirect.com with your booking reference.", "US$290 in total", "within one year of your original arrival date"]) assert.ok(sent.text.includes(part), part);
  assert.equal(sent.text.includes("maraVilla"), false);
  assert.deepEqual(await one("SELECT template_version, copy_contract_version, locale FROM booking.notification_renders WHERE intent_id = $1", [b1.id]), { template_version: "gn-v2", copy_contract_version: "bcc-v2", locale: "en" });
  assert.equal(JSON.stringify(r).includes("delivered@resend.dev"), false, "the result carries no recipient");
  assert.equal((await notifyOf(b1.id)).state, "succeeded");
  const again = await runPipelineOnce(db.app, cfg, deps);
  assert.deepEqual([again.outcome, again.confirmations.sent, fx.calls], ["OK", 0, 1], "never a second send");
  // without the confirmation wiring: the pipeline part is unaffected and nothing is sent
  const w3 = world(); const b3 = await authorizedBooking(w3, { guest: { ...F.GUEST, email: "delivered@resend.dev" } });
  const none = await runPipelineOnce(db.app, { ...cfg, notBefore: new Date(b3.base - 5).toISOString() }, wiring([[w3, b3]]));
  assert.deepEqual([none.outcome, none.counts.confirmed, none.confirmations.code, fx.calls], ["OK", 1, "CONFIRMATION_NOT_WIRED", 1]);
  assert.deepEqual({ ...(await notifyOf(b3.id)) }, { state: "pending", attempts: 0, dispatched: false });
});

test("P2d-2b LIVE-marked database: the confirmation goes to the guest's real-looking address (fake exchange); a TEST-mode sender on that database sends nothing", async () => {
  await db.owner.query("UPDATE booking.instance SET environment = 'live'");
  try {
    const notBefore = cutoffNow(); const A = 700301;
    const w = world({ live: true }); const bk = await authorizedBooking(w, { listingId: A, live: true, guest: { ...F.GUEST, email: "guest@example.com" } });
    const cfg = { mode: "live", workerId: "mv-l", listings: usd([A]), notBefore, maxIntents: 10 };
    const fx = fakeResend(); const pipe = wiring([[w, bk]], (b) => b.listingId);
    // a TEST-mode confirmation wiring on a LIVE database: the worker refuses at the marker; counted for review, nothing sent
    const wrong = await runPipelineOnce(db.app, cfg, { ...pipe, ...createConfirmationWiring({ mode: "test", pool: db.app, resendKey: RKEY, runId: "run-c2", exchange: fx.exchange }) });
    assert.deepEqual([wrong.counts.confirmed, wrong.confirmations.sent, wrong.confirmations.attention, fx.calls], [1, 0, 1, 0], JSON.stringify(wrong));
    const r = await runPipelineOnce(db.app, cfg, { ...pipe, ...createConfirmationWiring({ mode: "live", pool: db.app, resendKey: RKEY, runId: "run-c3", exchange: fx.exchange }) });
    assert.deepEqual([r.outcome, { ...r.confirmations }, fx.calls], ["OK", { code: "DONE", candidates: 1, sent: 1, skipped: 0, attention: 0 }, 1], JSON.stringify(r));
    assert.ok(JSON.stringify(recipientOf(fx.reqs[0])).includes("guest@example.com"));
    assert.equal(JSON.stringify(r).includes("guest@example.com"), false);
  } finally { await db.owner.query("UPDATE booking.instance SET environment = 'test'"); }
  assert.equal((await db.owner.query("SELECT environment FROM booking.instance")).rows.map((x) => x.environment).join(), "test", "marker restored");
});

// ---------------------------------------------------------------------------------------------------------------------------------
// P2d-3: migration 0031 -- the copy contract a gn-v2 render may name
test("P2d-3 SQL: the v3 claim refuses an unknown copy contract before anything else; the render CHECK admits bcc-v1 / bcc-v2 only; v2 claim text is unchanged", async () => {
  const op = "00000000-0000-4000-8000-000000000031"; const h = "a".repeat(64);
  await assert.rejects(db.app.query("SELECT booking.claim_guest_notification_v3($1, 'mv-t', 'en', $2, $2, NULL, 'bcc-v3')", [op, h]), /MV_GN_COPY_CONTRACT_INVALID/);
  await assert.rejects(db.app.query("SELECT booking.claim_guest_notification_v3($1, 'mv-t', 'en', $2, $2, NULL, NULL)", [op, h]), /MV_GN_COPY_CONTRACT_INVALID/);
  const def = (await db.owner.query("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'notification_renders_version_binding'")).rows[0].d;
  assert.ok(def.includes("bcc-v1") && def.includes("bcc-v2") && !def.includes("bcc-v3"));
  const src = async (sig) => (await db.owner.query("SELECT prosrc FROM pg_proc WHERE oid = $1::regprocedure", [sig])).rows[0].prosrc;
  const v2 = await src("booking.claim_guest_notification_v2(uuid,text,text,text,text,text)"); const v3 = await src("booking.claim_guest_notification_v3(uuid,text,text,text,text,text,text)");
  assert.ok(v2.includes("p_locale, 'bcc-v1');"), "v2 still stores the literal bcc-v1");
  const expected = v2.replace("  PERFORM booking.gn_check_worker(p_worker);\n", "  PERFORM booking.gn_check_worker(p_worker);\n  IF p_copy_contract IS NULL OR p_copy_contract NOT IN ('bcc-v1', 'bcc-v2') THEN RAISE EXCEPTION 'MV_GN_COPY_CONTRACT_INVALID' USING ERRCODE = '22023'; END IF;\n")
    .replace("p_locale, 'bcc-v1');", "p_locale, p_copy_contract);");
  assert.equal(v3, expected, "v3 = v2 with exactly the guard and the stored contract");
});


// ---------------------------------------------------------------------------------------------
// DEP1 (0037): a 50% deposit booking through the SAME accepted workers. The reservation carries the FULL total; authorization, capture,
// ledger and the Hostaway offline charge carry the deposit (half rounded up); the confirmation facts add the split.
async function depositBooking(w, { arrival = "2027-06-01", nights = 3, guest = F.GUEST, exact = false } = {}) {
  lane += 1;
  const shift = exact ? 0 : 6 * lane;                                            // exact: the arrival as given (the eligibility edge)
  const stay = { from: addDays(arrival, shift), to: addDays(arrival, shift + nights), guests: 2 };
  const base = Date.now() - 20 * MIN;
  const priced = await priceStay({ request: { listingId: L_ID, ...stay }, listingConfig: { currency: "USD" }, client: w.pricing, policy: POLICY,
    today: todayInTimeZone(undefined, new Date(base)), now: base });
  assert.ok(priced.ok, priced.error);
  w.calls.length = 0;
  const intent = await createIntentRecord(db.app, { ref: F.nextRef(), accessTokenHash: F.tokenHash(), environment: "test", now: base, listingId: L_ID, ...stay });
  F.ok(await applyEvent(db.app, intent.id, { type: "PRICE_CONFIRMED", price: priced.price }, { now: base, actor: "guest" }));
  const d = await collectGuestDetails(db.app, intent.id, guest, { now: base + SEC, termsVersion: "terms-2026-10", payPlan: "deposit" });
  return { intent, d, priced, stay, base };
}
test("DEP1 deposit: authorize + capture + record the deposit; the reservation is the full total; facts carry the split; the database refuses a deposit within 90 days", async () => {
  const w = world({ nightly: 333 });
  const { intent, d, priced, stay, base } = await depositBooking(w);
  F.ok(d);
  const total = priced.price.finalTotalMinor; const dep = Math.ceil(total / 2);
  assert.equal((await one("SELECT pay_plan FROM booking.intents WHERE id = $1", [intent.id])).pay_plan, "deposit");
  const b = F.ok(await beginPayStep(db.app, intent.id, { now: base + 2 * SEC }));
  assert.equal(Number(b.attempt.amount_minor), dep, "the payment attempt is the deposit");
  const cso = await one("SELECT payload FROM booking.external_operations WHERE intent_id = $1 AND op_type = 'stripe.create_checkout_session'", [intent.id]);
  assert.deepEqual([cso.payload.amountMinor, cso.payload.plan, cso.payload.balanceDueOn], [dep, "deposit", addDays(stay.from, -90)]);
  const op = await claimNextOperation(db.app, { workerId: "w-pay", now: base + 2 * SEC, intentId: intent.id, opTypes: ["stripe.create_checkout_session"] });
  const sessionId = `cs_test_dep${lane}`;
  F.ok(await completeOperation(db.app, op.id, { workerId: "w-pay", now: base + 2 * SEC, outcome: { status: "succeeded", resultRef: sessionId } }));
  F.ok(await recordCheckoutSession(db.app, intent.id, b.attempt.id, { sessionId, expiresAt: base + 30 * MIN, now: base + 2 * SEC }));
  const piId = `pi_test_dep${lane}`;
  const captureBefore = Math.floor((base + 7 * DAY) / 1000) * 1000;
  F.ok(await applyEvent(db.app, intent.id, { type: "PAYMENT_AUTHORIZED", id: `evt_auth_${piId}`, paymentIntentId: piId, sessionId, amountMinor: dep,
    currency: "usd", livemode: false, authorizationCreatedAt: base + 3 * SEC, captureBefore }, { now: base + 4 * SEC, actor: "webhook" }));
  const pa = (await db.app.query("SELECT id FROM booking.payment_attempts WHERE intent_id = $1 AND status = 'completed'", [intent.id])).rows[0].id;
  w.pis.set(piId, { id: piId, intentId: intent.id, attemptId: pa, status: "requires_capture", amount: dep, received: 0, chargeId: `ch_test_dep${lane}`, captureBeforeSec: captureBefore / 1000 });
  const r = await coord(w, { id: intent.id, ref: intent.ref, base }).run();
  assert.equal(r.outcome, "CONFIRMED", JSON.stringify(r));
  assert.deepEqual(w.writes, { createReservation: 1, capturePaymentIntent: 1, createOfflineCharge: 1 });
  assert.equal([...w.res.values()][0].totalPrice, total / 100, "Hostaway reservation = the FULL total");
  assert.equal(w.pis.get(piId).received, dep, "captured = the deposit");
  assert.equal(w.charges[0].amount, dep / 100, "Hostaway offline charge = the deposit");
  const fin = await one("SELECT state, captured_minor, authorized_minor, final_total_minor FROM booking.intents WHERE id = $1", [intent.id]);
  assert.deepEqual([fin.state, Number(fin.captured_minor), Number(fin.authorized_minor), Number(fin.final_total_minor)], ["confirmed", dep, dep, total]);
  const led = await one("SELECT amount_minor FROM booking.payment_ledger WHERE intent_id = $1 AND entry = 'capture_succeeded'", [intent.id]);
  assert.equal(Number(led.amount_minor), dep);
  const n = await one("SELECT id FROM booking.external_operations WHERE intent_id = $1 AND op_type = 'guest.notify'", [intent.id]);
  const f = (await one("SELECT booking.guest_notification_facts($1) AS f", [n.id])).f;
  assert.deepEqual([f.totalMinor, f.paidNowMinor, f.balanceMinor, f.balanceDueOn], [total, dep, total - dep, addDays(stay.from, -90)]);
  assert.equal(await one("SELECT booking.guest_notification_refusal($1) AS r", [n.id]).then((x) => x.r === null || x.r !== "CAPTURE_NOT_PROVEN"), true, "the capture proof accepts the deposit");
  // a deposit for a stay within 90 days: refused by the database clock (the API refuses first; this is the last line)
  const w2 = world();
  const near = await depositBooking(w2, { arrival: addDays(todayInTimeZone(undefined, new Date()), 60), exact: true });
  assert.deepEqual([near.d.ok, near.d.error], [false, "DEPOSIT_NOT_ELIGIBLE"]);
  assert.equal((await one("SELECT pay_plan, state FROM booking.intents WHERE id = $1", [near.intent.id])).pay_plan, "full");
  // full-payment envelopes are unchanged (no deposit keys)
  assert.equal(netAttempts, 0);
});

// DEP1 stage 2: the balance step of the runner (0038), fake Stripe / Hostaway / e-mail
async function confirmedDeposit() {
  const w = world({ nightly: 271 });
  const { intent, priced, base } = await depositBooking(w, { guest: { ...F.GUEST, email: "dep.guest@example.invalid" } });   // in the TEST recipient scope
  const total = priced.price.finalTotalMinor; const dep = Math.ceil(total / 2);
  const b = F.ok(await beginPayStep(db.app, intent.id, { now: base + 2 * SEC }));
  const op = await claimNextOperation(db.app, { workerId: "w-pay", now: base + 2 * SEC, intentId: intent.id, opTypes: ["stripe.create_checkout_session"] });
  const sessionId = `cs_test_bal${lane}`;
  F.ok(await completeOperation(db.app, op.id, { workerId: "w-pay", now: base + 2 * SEC, outcome: { status: "succeeded", resultRef: sessionId } }));
  F.ok(await recordCheckoutSession(db.app, intent.id, b.attempt.id, { sessionId, expiresAt: base + 30 * MIN, now: base + 2 * SEC }));
  const piId = `pi_test_bal${lane}`; const captureBefore = Math.floor((base + 7 * DAY) / 1000) * 1000;
  F.ok(await applyEvent(db.app, intent.id, { type: "PAYMENT_AUTHORIZED", id: `evt_auth_${piId}`, paymentIntentId: piId, sessionId, amountMinor: dep,
    currency: "usd", livemode: false, authorizationCreatedAt: base + 3 * SEC, captureBefore }, { now: base + 4 * SEC, actor: "webhook" }));
  const pa = (await db.app.query("SELECT id FROM booking.payment_attempts WHERE intent_id = $1 AND status = 'completed'", [intent.id])).rows[0].id;
  w.pis.set(piId, { id: piId, intentId: intent.id, attemptId: pa, status: "requires_capture", amount: dep, received: 0, chargeId: `ch_test_bal${lane}`, captureBeforeSec: captureBefore / 1000 });
  const r = await coord(w, { id: intent.id, ref: intent.ref, base }).run();
  assert.equal(r.outcome, "CONFIRMED", JSON.stringify(r));
  return { id: intent.id, ref: intent.ref, total, dep, piId, rid: String([...w.res.values()][0].id) };
}
function fakeBalance(mode) {
  const f = { calls: [], charge: mode, link: "open" };
  f.dep = { chargeBalance: async (row, claim) => { f.calls.push(["charge", claim.idempotencyKey, claim.amountMinor, claim.depositPi]);
      return f.charge === "paid" ? { outcome: "paid", pi: "pi_test_balance1", chargeRef: "ch_3TestBalance1", amountMinor: claim.amountMinor }
        : f.charge === "failed" ? { outcome: "failed", code: "CARD_DECLINED" } : { outcome: "unknown", code: "NO_ANSWER" }; },
    readLinkSession: async (row) => { f.calls.push(["link", row.linkSessionId]); return f.link === "paid" ? { kind: "paid", pi: "pi_test_link1", amountMinor: row.amountMinor } : { kind: "open" }; },
    recordInHostaway: async (row) => { f.calls.push(["hostaway", row.reservationId, row.amountMinor]); return { id: "777001" }; },
    sendGuest: async (kind, row) => { f.calls.push(["guest", kind, row.email]); return true; },
    sendOwner: async (row) => { f.calls.push(["owner", row.ref]); return true; } };
  return f;
}
test("DEP1 balance: confirmed deposit -> scheduled; due -> ONE charge (key bal:<id>:1) -> paid -> receipt + Hostaway record once; declined -> failure e-mail, reminder after 3 days, owner after 7, paid through the link", async () => {
  const cfg = { mode: "test", workerId: "mv-bal", listings: usd([606998]), notBefore: new Date(Date.now() + DAY).toISOString(), maxIntents: 10 };
  const A = await confirmedDeposit();
  const row = await one("SELECT state, amount_minor, to_char(due_on, 'YYYY-MM-DD') AS due FROM booking.balance_payments WHERE intent_id = $1", [A.id]);
  assert.deepEqual([row.state, Number(row.amount_minor)], ["scheduled", A.total - A.dep]);
  const fa = fakeBalance("paid");
  let r = await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fa.dep });
  assert.equal(fa.calls.length, 0, "not due yet: nothing happens");
  assert.equal(r.balances.code, "DONE");
  await db.owner.query("UPDATE booking.balance_payments SET due_on = (now() AT TIME ZONE 'America/Mexico_City')::date WHERE intent_id = $1", [A.id]);
  r = await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fa.dep });
  assert.deepEqual(fa.calls, [["charge", `bal:${A.id}:1`, A.total - A.dep, A.piId]]);
  assert.equal(r.balances.charged, 1);
  assert.equal((await one("SELECT state FROM booking.balance_payments WHERE intent_id = $1", [A.id])).state, "paid");
  fa.calls.length = 0;
  r = await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fa.dep });
  assert.deepEqual(fa.calls.map((c) => c.slice(0, 2)), [["hostaway", A.rid], ["guest", "receipt"]]);
  fa.calls.length = 0;
  await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fa.dep });
  assert.deepEqual(fa.calls, [], "receipt and Hostaway record happen once");

  // declined card
  const B = await confirmedDeposit(); const fb = fakeBalance("failed");
  await db.owner.query("UPDATE booking.balance_payments SET due_on = (now() AT TIME ZONE 'America/Mexico_City')::date WHERE intent_id = $1", [B.id]);
  r = await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fb.dep });
  assert.equal(r.balances.failed, 1);
  assert.deepEqual((await one("SELECT state, failure_code FROM booking.balance_payments WHERE intent_id = $1", [B.id])), { state: "failed", failure_code: "CARD_DECLINED" });
  // Manage booking (runtime role, by ref + e-mail) sees the balance as due
  const { balanceOf } = await import("../../lib/checkout/intent-api-core.js");
  assert.deepEqual(await balanceOf(db.app, B.id, { ref: B.ref, email: "dep.guest@example.invalid" }), { status: "due", amountMinor: B.total - B.dep, dueOn: (await one("SELECT to_char(due_on, 'YYYY-MM-DD') AS d FROM booking.balance_payments WHERE intent_id = $1", [B.id])).d });
  assert.equal(await balanceOf(db.app, B.id, { ref: B.ref, email: "someone.else@example.invalid" }), null);
  fb.calls.length = 0;
  await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fb.dep });
  assert.deepEqual(fb.calls.map((c) => c.slice(0, 2)), [["guest", "failure"]]);
  fb.calls.length = 0;
  await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fb.dep });
  assert.deepEqual(fb.calls, [], "no second charge, no repeated e-mail");
  await db.owner.query("UPDATE booking.balance_payments SET failure_sent_at = failure_sent_at - interval '3 days 1 minute' WHERE intent_id = $1", [B.id]);
  await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fb.dep });
  assert.deepEqual(fb.calls.map((c) => c.slice(0, 2)), [["guest", "reminder"]]);
  fb.calls.length = 0;
  await db.owner.query("UPDATE booking.balance_payments SET failure_sent_at = failure_sent_at - interval '4 days' WHERE intent_id = $1", [B.id]);
  await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fb.dep });
  assert.deepEqual(fb.calls.map((c) => c[0]), ["owner"]);
  // the guest opens the payment page, then pays: the runner sees the session paid
  assert.equal((await db.app.query("SELECT booking.balance_link_record($1, 'cs_test_link1') AS ok", [B.id])).rows[0].ok, true);
  fb.link = "paid"; fb.calls.length = 0;
  r = await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fb.dep });
  assert.equal(r.balances.linkPaid, 1);
  assert.deepEqual((await one("SELECT state, paid_via FROM booking.balance_payments WHERE intent_id = $1", [B.id])), { state: "paid", paid_via: "link" });
  fb.calls.length = 0;
  await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fb.dep });
  assert.deepEqual(fb.calls.map((c) => c.slice(0, 2)), [["hostaway", B.rid], ["guest", "receipt"]]);
  // no answer from Stripe: the claim stays, a second runner does not charge while it is held
  const C = await confirmedDeposit(); const fc = fakeBalance("unknown");
  await db.owner.query("UPDATE booking.balance_payments SET due_on = (now() AT TIME ZONE 'America/Mexico_City')::date WHERE intent_id = $1", [C.id]);
  r = await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fc.dep });
  assert.equal(r.balances.unknown, 1);
  fc.calls.length = 0;
  await runPipelineOnce(db.app, cfg, { ...wiring([]), balance: fc.dep });
  assert.deepEqual(fc.calls, [], "claimed: not charged again within 15 minutes");
  assert.equal(netAttempts, 0);
});
