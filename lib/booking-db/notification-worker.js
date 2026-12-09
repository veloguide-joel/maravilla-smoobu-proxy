// lib/booking-db/notification-worker.js — Stage E7 guest notification STAGE 2 (OFFLINE / INJECTED MOCK). ONE bounded notification step.
// Contract: claude/e7-guest-notification-contract.md revision 3 (§2, §6, §9, §10) as corrected by §15.9; Stage 1 DB fence 0016 (accepted
// at 35097c56). INTERNAL LIBRARY ONLY: no route, cron, scheduler, SDK, fetch, SMTP, secret, environment read or default transport. The
// ONLY way anything is "sent" is the INJECTED executors.sendMessage — trusted code: a `mock-` label or a `.invalid` address does not prove
// it is a mock. Every notification-owned write goes through the accepted 0016 SECURITY DEFINER functions (no raw runtime UPDATE, no generic
// helper, no admin API, no global fallback).
//
// Guarantees of THIS reviewed worker (the DB enforces at most one CLAIM; it cannot count injected calls):
//   * at most ONE sendMessage invocation per claimed row, started synchronously right after the final local decision (no await / hook /
//     query in between); never retried — timeout, abort, throw, an ambiguous / non-exact reply, a lost reply, lease expiry, a crash or a
//     COMMIT ambiguity all end as a durable UNKNOWN (or a later lease expiry → unknown by maintenance), never a resend;
//   * every database error (query / COMMIT / transport) propagates as the ORIGINAL object with NO further query, release or mutation
//     (the work / op leases simply expire); executor errors are classified to a code only (never read, parsed, persisted or returned);
//   * results / diagnostics carry ids, codes and counts only — never a recipient, name, subject, body, reply or error detail.
// Accepted, documented race: a contradiction / late money / protection committed AFTER the pre-send observation (or during the mock's
// processing) can coincide with a sent message; it is visible afterwards and never "un-sent". No freshness / provider / exactly-once claim.
//
// gn-v2 BOOKING-CONFIRMATION OPT-IN (C41, migration 0022). DEFAULT (option `confirmationLocale` ABSENT): the gn-v1 path above, unchanged.
// `confirmationLocale` PRESENT as an own data 'en' | 'es' (with an explicit `intentId`) selects the gn-v2 path for THAT intent: only a
// booking_confirmed row (any other template → TEMPLATE_NOT_V2 before any claim / latch / send, work released); the SQL snapshot envelope is
// verified (v === 1, template booking_confirmed, the exact accepted key set) and only the seven bcc-v1 facts are mapped explicitly into
// buildBookingConfirmationRequest (bound snapshot guest, frozen sender / locale / op); the builder's recipientHash must equal the snapshot's;
// the claim is the dedicated booking.claim_guest_notification_v2 with the builder's own contentHash; the fresh pre-send must return the SAME
// version / messageRef / contentHash / locale / copyContractVersion as the frozen request. The language is never guessed or defaulted;
// present-but-undefined / null / any other value is OPTIONS_INVALID with zero queries. Same budgets, fences, no-resend and diagnostics.
import { TEMPLATE_VERSION, RECIPIENT_RE, SENDER_NAME_RE, buildMessageRequest, contentHash, classifyReply, recipientHash } from "../checkout/guest-notification.js";
import { buildBookingConfirmationRequest, buildLiveBookingConfirmationRequest, buildBookingConfirmationRequestBcc2, buildLiveBookingConfirmationRequestBcc2, buildBookingConfirmationRequestBcc3, buildLiveBookingConfirmationRequestBcc3, COPY_CONTRACTS, REQUEST_VERSION as V2_REQUEST_VERSION, LOCALES as V2_LOCALES } from "../checkout/booking-confirmation-request.js";
import { isResendNotificationExecutor, RESEND_UNKNOWN_CODES, RESEND_REFUSAL_CODES } from "../notify/resend-notification-executor.js";
import { isHostawayConversationExecutor } from "../notify/hostaway-conversation-executor.js";   // HCONF1: the same contract, into the Hostaway conversation
import { isApprovedRealSender } from "../notify/sender-identity.js";
// C54 SENDER-ONLY: the ONE exact approved real sender identity is admitted ONLY together with the gn-v2 opt-in AND a Resend provider executor
// (branded / unspent / sender-bound, checked below); every other path (default gn-v1, mock gn-v2, no / look-alike provider) keeps the synthetic
// `.invalid` sender only — refused OPTIONS_INVALID with zero queries. Recipient scopes are unchanged (`.invalid` only, incl. SQL).
//
// gn-v2 RESEND PROVIDER OPT-IN (C45, migration 0023; OFFLINE — the exchange is INJECTED into the executor). Option `providerExecutor` PRESENT
// selects it: it must be an executor created by createResendNotificationExecutor (branded; no look-alike / arbitrary provider seam), unspent,
// bound to EXACTLY the gate's sender, together with the gn-v2 opt-in (`confirmationLocale`) and WITHOUT mock `executors` — a gn-v1 / mock
// request can never reach the provider protocol. Before the claim the executor's pure prepare() must accept the frozen request + builder
// hash (refused → not_claimable PROVIDER_PREPARE_REFUSED, zero claims / sends). The ONE invocation point, its timing and the no-await rule
// are unchanged; the reply is classified provider-aware (HTTP 200 exact UUID → accepted, replay flagged honestly; everything else a
// code-only unknown) and settled through the dedicated booking.complete_guest_notification_resend (typed receipt bound to the gn-v2
// render). The default gn-v1 path and the mock gn-v2 path are unchanged; recipient / sender scopes are unchanged (`.invalid` only).

export const NOTIFICATION_WORKER_VERSION = "e7-notification-worker-v1";
/** fixed budgets (not configurable by options) */
export const NOTIFICATION_LIMITS = Object.freeze({
  maintenanceBatch: 5,           // recover_expired_notifications batch
  sendTimeoutMs: 10000,          // ONE bounded sendMessage
  presendMarginMs: 5000,         // op / work lease room required beyond the send timeout
  maxSkewMs: 2000,               // |JS clock − DB clock|
  skewRoundTripMs: 1000,         // the skew probe itself must be quick
  observationBudgetMs: 2000,     // monotonic elapsed from BEFORE an observation's BEGIN through its COMMIT
  stepBudgetMs: 30000,           // monotonic budget from step start to the invocation decision
  lateWindowMs: 2000             // in-memory late-reply observation window (no DB write ever)
});
/** P2d: optional own key selecting the run mode; absent = "test" (every existing caller, unchanged) */
export const NOTIFICATION_MODE_OPTION_KEY = "mode";
export const NOTIFICATION_OPTION_KEYS = Object.freeze(["clock", "env", "executors", "hooks", "intentId", "listingIds", "sender", "workerId"]);
/** the ONE additional, optional option (gn-v2 opt-in); kept out of NOTIFICATION_OPTION_KEYS so the default contract is unchanged */
export const NOTIFICATION_V2_OPTION_KEY = "confirmationLocale";
/** P2d-3: optional own key selecting the confirmation copy contract ("bcc-v1" | "bcc-v2"); gn-v2 only; absent = "bcc-v1" (every existing caller, unchanged) */
export const NOTIFICATION_COPY_OPTION_KEY = "copyContract";
/** E3: the home's public name. REQUIRED with copyContract "bcc-v3" and refused with any other contract (the name is part of that copy only). */
export const NOTIFICATION_HOME_OPTION_KEY = "homeName";
const HOME_NAME_RE = /^[^\u0000-\u001f\u007f<>]{1,120}$/;
/** the gn-v2 Resend provider opt-in (C45); also kept out of NOTIFICATION_OPTION_KEYS */
export const NOTIFICATION_PROVIDER_OPTION_KEY = "providerExecutor";
/** exact key set of the SQL booking_confirmed facts envelope (0016 booking.guest_notification_facts) accepted by the gn-v2 path */
export const V2_SNAPSHOT_FACT_KEYS = Object.freeze(["captureLedgerId", "captureOpId", "checkIn", "checkOut", "currency", "guests", "nights", "offlineChargeId",
  "piEvidenceId", "piId", "recordingOpId", "ref", "reservationId", "settledEvidenceId", "template", "totalMinor", "v"]);
export const V2_DEPOSIT_SNAPSHOT_FACT_KEYS = Object.freeze([...V2_SNAPSHOT_FACT_KEYS, "balanceDueOn", "balanceMinor", "paidNowMinor"].sort());
const HOOK_KEYS = Object.freeze(["afterInitialObservation", "afterClaim", "inObservation", "afterSend"]);
const WORKER_RE = /^[A-Za-z0-9._:-]{1,100}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LABEL_RE = /^mock-[a-z0-9-]{1,40}$/;
const NONE_LATE = Object.freeze({ kind: "none" });
const SNAPSHOT_CLASSES = Object.freeze(["NOT_NOTIFY", "PROTECTED", "SUCCEEDED", "IN_FLIGHT", "UNKNOWN", "OTHER", "LATCHED", "OUT_OF_V1_SCOPE", "WAITING", "ELIGIBLE"]);
const CLASS_OUTCOME = Object.freeze({ NOT_NOTIFY: "not_claimable", SUCCEEDED: "not_claimable", IN_FLIGHT: "not_claimable", UNKNOWN: "not_claimable",
  OTHER: "not_claimable", LATCHED: "latched", OUT_OF_V1_SCOPE: "waiting", WAITING: "waiting" });
const CLAIM_STATUSES = Object.freeze(["claimed", "protected", "latched", "waiting", "not_claimable"]);
const LATCH_RESULTS = Object.freeze(["LATCHED", "PROTECTED", "NOT_ELIGIBLE", "WORK_LEASE"]);
const SETTLE_RESULTS = Object.freeze(["succeeded", "outcome_unknown", "LEASE_LOST", "PROTECTED"]);


// R-G1: option snapshots are taken from ONE own-property-descriptor read per object. Only own, string-keyed, enumerable DATA properties
// qualify (no accessor is ever invoked; inherited, symbol, non-enumerable and '__proto__' keys refuse), and values are copied into a
// NULL-prototype accumulator, so no key can disappear into, or be served from, a scratch prototype. Proxy traps run when inspected.
const isPlain = (o) => o !== null && typeof o === "object" && !Array.isArray(o) && [Object.prototype, null].includes(Object.getPrototypeOf(o));
/** own enumerable DATA properties only, as a null-prototype copy; null when the object does not qualify */
function dataProps(o) {
  if (!isPlain(o)) return null;
  const d = Object.getOwnPropertyDescriptors(o);
  const out = Object.create(null);
  for (const k of Reflect.ownKeys(d)) {
    if (typeof k !== "string" || k === "__proto__" || !("value" in d[k]) || d[k].enumerable !== true) return null;
    out[k] = d[k].value;
  }
  return out;
}
/** R-G1: an ordinary dense array of own enumerable DATA index properties, copied from ONE descriptor snapshot (no element access,
 *  no iterator, no caller method); returns a fresh frozen array of exactly the values validated afterwards, or null */
function denseArrayCopy(a, maxLength) {
  if (!Array.isArray(a) || Object.getPrototypeOf(a) !== Array.prototype) return null;
  const d = Object.getOwnPropertyDescriptors(a);
  const keys = Reflect.ownKeys(d);
  const len = d.length;
  if (!len || !("value" in len) || !Number.isSafeInteger(len.value) || len.value < 1 || len.value > maxLength || keys.length !== len.value + 1) return null;
  const out = [];
  for (let i = 0; i < len.value; i++) {
    const di = d[String(i)];
    if (!di || !("value" in di) || di.enumerable !== true) return null;
    out.push(di.value);
  }
  for (const k of keys) if (k !== "length" && !(typeof k === "string" && /^(0|[1-9][0-9]*)$/.test(k) && Number(k) < len.value)) return null;
  return Object.freeze(out);
}
const done = (fields) => Object.freeze({ ok: true, late: Promise.resolve(NONE_LATE), ...fields });
/** gn-v2: verify the SQL booking_confirmed facts envelope (v === 1, template, exact key set, own data only) and map ONLY the seven bcc-v1
 *  facts explicitly; null when the snapshot does not qualify (never coerced). Values are validated by the accepted builder. */
function v2FactsOf(envelope) {
  const e = dataProps(envelope);
  if (!e) return null;
  const keys = Object.keys(e).sort();
  // DEP1 (0037): a deposit booking's envelope carries exactly three more facts; they are passed on (bcc-v3 renders them, v1 / v2 refuse them)
  const dep = keys.length === V2_DEPOSIT_SNAPSHOT_FACT_KEYS.length && keys.every((k, i) => k === V2_DEPOSIT_SNAPSHOT_FACT_KEYS[i]);
  if (!dep && (keys.length !== V2_SNAPSHOT_FACT_KEYS.length || keys.some((k, i) => k !== V2_SNAPSHOT_FACT_KEYS[i]))) return null;
  if (e.v !== 1 || e.template !== "booking_confirmed") return null;
  const seven = { ref: e.ref, checkIn: e.checkIn, checkOut: e.checkOut, nights: e.nights, guests: e.guests, totalMinor: e.totalMinor, currency: e.currency };
  return dep ? { ...seven, paidNowMinor: e.paidNowMinor, balanceMinor: e.balanceMinor, balanceDueOn: e.balanceDueOn } : seven;
}
const refused = (code) => Object.freeze({ ok: false, code });

// ---------------------------------------------------------------------------------------------
// gate (pure; ZERO queries). Returns a deep-frozen COPY taken before any await: later mutation of the caller's objects changes nothing.

export function notificationWorkerGate(opts) {
  // ONLY the option introspection / validation boundary is caught: a hostile or revoked proxy, or a throwing descriptor / prototype
  // read, is invalid option data (OPTIONS_INVALID, zero queries). The caller's error object is never returned or rethrown. Nothing
  // here touches the pool; runtime database / executor errors are outside this function and still propagate unchanged.
  try { return gateUnsafe(opts); } catch { return refused("OPTIONS_INVALID"); }
}

function gateUnsafe(opts) {
  const o = dataProps(opts);
  if (!o) return refused("OPTIONS_INVALID");
  for (const k of Object.keys(o)) if (!NOTIFICATION_OPTION_KEYS.includes(k) && k !== NOTIFICATION_V2_OPTION_KEY && k !== NOTIFICATION_PROVIDER_OPTION_KEY && k !== NOTIFICATION_MODE_OPTION_KEY && k !== NOTIFICATION_COPY_OPTION_KEY && k !== NOTIFICATION_HOME_OPTION_KEY) return refused("OPTIONS_INVALID");
  // P2d: optional run mode ("test" when absent). LIVE is the booking-confirmation (gn-v2) path only.
  const runMode = Object.hasOwn(o, NOTIFICATION_MODE_OPTION_KEY) ? o.mode : "test";
  if (runMode !== "test" && runMode !== "live") return refused("OPTIONS_INVALID");
  const env = dataProps(o.env);
  if (!env) return refused("OPTIONS_INVALID");
  if (env.VERCEL_ENV === "production" || !["development", "preview"].includes(env.VERCEL_ENV) || env.MV_E7_NOTIFICATION_WORKER !== "enabled") return refused("ENV_REFUSED");
  if (typeof o.workerId !== "string" || !WORKER_RE.test(o.workerId)) return refused("OPTIONS_INVALID");
  const listingIds = denseArrayCopy(o.listingIds, 50);      // validation below runs on this safe copy, which is exactly what the basis keeps
  if (!listingIds || listingIds.some((x) => !Number.isSafeInteger(x) || x <= 0 || x > 2147483647) || new Set(listingIds).size !== listingIds.length) return refused("OPTIONS_INVALID");
  if (o.intentId !== undefined && o.intentId !== null && (typeof o.intentId !== "string" || !UUID_RE.test(o.intentId))) return refused("OPTIONS_INVALID");
  // gn-v2 opt-in: the key's PRESENCE (own data property, already snapshotted by dataProps) selects it; its value must be exactly 'en' | 'es'
  // and the intent must be explicit. Present-undefined / null / anything else refuses — the language is never guessed or defaulted.
  const v2 = Object.hasOwn(o, NOTIFICATION_V2_OPTION_KEY);
  if (runMode === "live" && !v2) return refused("OPTIONS_INVALID");               // P2d: LIVE sends only the reviewed booking confirmation (gn-v2)
  if (v2 && (typeof o.confirmationLocale !== "string" || !V2_LOCALES.includes(o.confirmationLocale)
      || typeof o.intentId !== "string" || !UUID_RE.test(o.intentId))) return refused("OPTIONS_INVALID");
  // P2d-3: the copy contract is explicit when present, and only the booking-confirmation (gn-v2) path has one
  const hasCopy = Object.hasOwn(o, NOTIFICATION_COPY_OPTION_KEY);
  if (hasCopy && (!v2 || typeof o.copyContract !== "string" || !COPY_CONTRACTS.includes(o.copyContract))) return refused("OPTIONS_INVALID");
  const copyContract = v2 ? (hasCopy ? o.copyContract : COPY_CONTRACTS[0]) : null;
  // E3: the home name goes with "bcc-v3" and only with it
  const hasHome = Object.hasOwn(o, NOTIFICATION_HOME_OPTION_KEY);
  if (hasHome !== (copyContract === COPY_CONTRACTS[2])) return refused("OPTIONS_INVALID");
  if (hasHome && (typeof o.homeName !== "string" || !HOME_NAME_RE.test(o.homeName) || o.homeName.trim() !== o.homeName)) return refused("OPTIONS_INVALID");
  const homeName = hasHome ? o.homeName : null;
  const sender = dataProps(o.sender);
  if (!sender || JSON.stringify(Object.keys(sender).sort()) !== '["fromAddress","fromName"]' || typeof sender.fromAddress !== "string" || sender.fromAddress.length > 254
      || typeof sender.fromName !== "string") {
    return refused("OPTIONS_INVALID");
  }
  const syntheticSender = RECIPIENT_RE.test(sender.fromAddress) && SENDER_NAME_RE.test(sender.fromName);
  const realSender = isApprovedRealSender(sender.fromAddress, sender.fromName);
  if (!syntheticSender && !(realSender && v2 && Object.hasOwn(o, NOTIFICATION_PROVIDER_OPTION_KEY) && !Object.hasOwn(o, "executors"))) return refused("OPTIONS_INVALID");
  // C45: the Resend provider executor (gn-v2 only; never together with mock executors; bound to exactly this sender; unspent)
  const provider = Object.hasOwn(o, NOTIFICATION_PROVIDER_OPTION_KEY);
  let ex = null;
  if (provider) {
    const pe = o.providerExecutor;
    if (!v2 || Object.hasOwn(o, "executors") || !(isResendNotificationExecutor(pe) || isHostawayConversationExecutor(pe)) || pe.isSpent() !== false
        || pe.sender.fromAddress !== sender.fromAddress || pe.sender.fromName !== sender.fromName) return refused("OPTIONS_INVALID");
  } else {
    ex = dataProps(o.executors);
    if (!ex || JSON.stringify(Object.keys(ex).sort()) !== '["label","sendMessage"]' || typeof ex.sendMessage !== "function"
        || typeof ex.label !== "string" || !LABEL_RE.test(ex.label)) return refused("OPTIONS_INVALID");
  }
  if (typeof o.clock !== "function") return refused("OPTIONS_INVALID");
  let hooks = Object.freeze(Object.create(null));
  if (o.hooks !== undefined) {
    const h = dataProps(o.hooks);
    if (!h || Object.keys(h).some((k) => !HOOK_KEYS.includes(k) || typeof h[k] !== "function")) return refused("OPTIONS_INVALID");
    hooks = Object.freeze(Object.assign(Object.create(null), h));
  }
  // the explicit synthetic sender is validated here (zero queries) and once more by the pure request builder, before any claim
  const basis = Object.freeze({ mode: runMode, workerId: o.workerId, listingIds, intentId: o.intentId ?? null, confirmationLocale: v2 ? o.confirmationLocale : null, copyContract, homeName,
    sender: Object.freeze({ fromAddress: sender.fromAddress, fromName: sender.fromName }), sendMessage: provider ? null : ex.sendMessage, label: provider ? null : ex.label,
    provider: provider ? o.providerExecutor : null, clock: o.clock, hooks });
  return Object.freeze({ ok: true, basis });
}

// ---------------------------------------------------------------------------------------------
// R-C1 observation wrapper: fresh connection → BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY → exactly ONE observation SELECT →
// COMMIT → return. No earlier query in that transaction, no reused snapshot, no network inside it. Any query / COMMIT error propagates
// as the ORIGINAL object after a best-effort ROLLBACK and connection disposal only (no mutation, release or retry afterwards).

async function observe(ctx, sql, params, kind) {
  const c = await ctx.pool.connect();
  let broken = false;
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const r = (await c.query(sql, params)).rows[0].r;
    if (ctx.basis.hooks.inObservation) await ctx.basis.hooks.inObservation(kind);   // TEST ONLY: inside the read-only transaction
    await c.query("COMMIT");
    return r;
  } catch (e) {
    broken = true;
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release(broken ? true : undefined);              // a failed transaction's connection is discarded, never reused
  }
}
const one = async (ctx, sql, params) => (await ctx.pool.query(sql, params)).rows[0].r;
/** release_notification_work → 'RELEASED' | 'NOT_HELD' | 'PROTECTED' (PROTECTED: nothing written, the lease expires); anything else is an invariant break */
async function releaseWork(ctx, intentId) {
  const r = await one(ctx, "SELECT booking.release_notification_work($1, $2) AS r", [intentId, ctx.basis.workerId]);
  if (!["RELEASED", "NOT_HELD", "PROTECTED"].includes(r)) throw new TypeError("notification worker: unexpected release result");
  return r;
}
const settle = (ctx, opId, kind, ref, code) => one(ctx, "SELECT booking.complete_guest_notification($1, $2, $3, $4, $5) AS r", [opId, ctx.basis.workerId, kind, ref, code]);
/** C45: the dedicated Resend settlement (typed receipt bound to the gn-v2 render; 0023) */
// HCONF1: a Hostaway conversation message settles through booking.complete_guest_notification_hostaway (0042), same fences, own typed receipt
const settleHostaway = (ctx, opId, cls) => (cls.kind === "accepted"
  ? one(ctx, "SELECT booking.complete_guest_notification_hostaway($1, $2, 'accepted', $3::bigint, $4::bigint, NULL) AS r", [opId, ctx.basis.workerId, cls.conversationId, cls.providerMessageId])
  : one(ctx, "SELECT booking.complete_guest_notification_hostaway($1, $2, 'unknown', NULL, NULL, $3) AS r", [opId, ctx.basis.workerId, cls.code]));
const settleProvider = (ctx, opId, cls) => (isHostawayConversationExecutor(ctx.basis.provider) ? settleHostaway(ctx, opId, cls) : settleResend(ctx, opId, cls));
const settleResend = (ctx, opId, cls) => (cls.kind === "accepted"
  ? one(ctx, "SELECT booking.complete_guest_notification_resend($1, $2, 'accepted', $3::uuid, $4, NULL) AS r", [opId, ctx.basis.workerId, cls.providerMessageId, cls.replayed])
  : one(ctx, "SELECT booking.complete_guest_notification_resend($1, $2, 'unknown', NULL, NULL, $3) AS r", [opId, ctx.basis.workerId, cls.code]));
/** C45: provider-aware classification of the executor's frozen outcome (exact shapes; anything else is a code-only unknown) */
function classifyProvider(v) {
  try {
    if (v === null || typeof v !== "object" || !Object.isFrozen(v)) return Object.freeze({ kind: "unknown", code: "REPLY_SHAPE" });
    const keys = Reflect.ownKeys(v).map(String).sort().join(",");
    if (keys === "kind,provider,providerMessageId,replayed" && v.kind === "accepted" && v.provider === "resend" && typeof v.providerMessageId === "string"
        && UUID_RE.test(v.providerMessageId) && typeof v.replayed === "boolean") {
      return Object.freeze({ kind: "accepted", providerMessageId: v.providerMessageId, replayed: v.replayed });
    }
    if (keys === "conversationId,kind,provider,providerMessageId" && v.kind === "accepted" && v.provider === "hostaway" && typeof v.providerMessageId === "string"
        && /^[1-9][0-9]{0,15}$/.test(v.providerMessageId) && typeof v.conversationId === "string" && /^[1-9][0-9]{0,15}$/.test(v.conversationId)) {
      return Object.freeze({ kind: "accepted", providerMessageId: v.providerMessageId, conversationId: v.conversationId, replayed: false });
    }
    if ((keys === "code,kind" || keys === "code,httpStatus,kind") && v.kind === "unknown" && RESEND_UNKNOWN_CODES.includes(v.code)) return Object.freeze({ kind: "unknown", code: v.code });
    if (keys === "code,kind" && v.kind === "refused" && RESEND_REFUSAL_CODES.includes(v.code)) return Object.freeze({ kind: "unknown", code: "PROVIDER_REFUSED_NOT_INVOKED" });
    return Object.freeze({ kind: "unknown", code: "REPLY_SHAPE" });
  } catch { return Object.freeze({ kind: "unknown", code: "REPLY_UNREADABLE" }); }
}

/** the ONE bounded invocation, started synchronously by the caller; resolves to a code-only classification (never throws) */
function invoke(ctx, request, opId, hash) {
  const ac = new AbortController();
  const provider = ctx.basis.provider;
  let raw;
  try { raw = Promise.resolve(provider ? provider.send({ request, opId, contentHash: hash }) : ctx.basis.sendMessage(request, { signal: ac.signal })); } catch (e) { raw = Promise.reject(e); }
  const classify = provider ? classifyProvider : classifyReply;
  let timer;
  const outcome = new Promise((resolve) => {
    timer = setTimeout(() => { ac.abort(); resolve({ kind: "unknown", code: "SEND_TIMEOUT", timedOut: true }); }, NOTIFICATION_LIMITS.sendTimeoutMs);
    raw.then((v) => { clearTimeout(timer); resolve(classify(v)); }, () => { clearTimeout(timer); resolve({ kind: "unknown", code: "SEND_THREW" }); });
  });
  return { outcome, raw, classify };
}
/** a late reply after the timeout: observed IN MEMORY only, within a finite window; never a DB write; code-only */
function observeLate(raw, classify = classifyReply) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(NONE_LATE); } }, NOTIFICATION_LIMITS.lateWindowMs);
    raw.then((v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(Object.freeze({ kind: "late_reply", classified: classify(v).kind })); } },
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve(Object.freeze({ kind: "late_reply", classified: "rejected" })); } });
  });
}

// ---------------------------------------------------------------------------------------------

/**
 * runNotificationStep(pool, opts) → deep-frozen result:
 *   { ok:false, code }  gate refusals (OPTIONS_INVALID, ENV_REFUSED — ZERO queries) or DATABASE_NOT_TEST / CLOCK_SKEW;
 *   { ok:true, outcome, sends, ... } (contract §9.3 / §16.3; `protected` carries no ids) with outcome ∈ idle | accepted | unknown | latched | waiting | protected | not_claimable | lease_lost.
 * Throws ONLY the identical outer database error (no follow-up query) or a TypeError for an internal invariant break.
 */
export async function runNotificationStep(pool, opts) {
  const g = notificationWorkerGate(opts);
  if (!g.ok) return g;
  const b = g.basis;
  const monoStart = performance.now();
  const ctx = { pool, basis: b };
  // ONE explicit marker SELECT: only a successfully read non-'test' / absent marker is the structured refusal
  const marker = (await pool.query("SELECT environment FROM booking.instance")).rows[0]?.environment;
  if (marker !== b.mode) return refused("DATABASE_NOT_TEST");          // P2d: the marker must equal the configured run mode
  // JS clock vs DB clock (the database's own clocks stay authoritative)
  const m0 = performance.now(); const t0 = b.clock();
  const dbt = Date.parse((await pool.query("SELECT clock_timestamp() AS t")).rows[0].t.toISOString());
  const t1 = b.clock(); const m1 = performance.now();
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || m1 - m0 > NOTIFICATION_LIMITS.skewRoundTripMs
      || Math.abs(dbt - t0) > NOTIFICATION_LIMITS.maxSkewMs || Math.abs(dbt - t1) > NOTIFICATION_LIMITS.maxSkewMs) return refused("CLOCK_SKEW");

  // 1. bounded notification-scoped maintenance (never the generic helpers, never an inbox drain)
  await one(ctx, "SELECT booking.recover_expired_notifications($1, $2, $3) AS r", [b.listingIds, b.intentId, NOTIFICATION_LIMITS.maintenanceBatch]);
  // 2. at most ONE due work lease
  const wk = await one(ctx, "SELECT booking.claim_notification_work($1, $2, $3) AS r", [b.workerId, b.listingIds, b.intentId]);
  if (wk.status === "idle") return done({ outcome: "idle", sends: 0 });
  if (wk.status !== "acquired" || !UUID_RE.test(wk.opId) || !UUID_RE.test(wk.intentId)) throw new TypeError("notification worker: unexpected work result");
  const opId = wk.opId; const intentId = wk.intentId;

  // 3. initial observation (RR read-only) → pure request
  const s = await observe(ctx, "SELECT booking.guest_notification_snapshot($1) AS r", [opId], "snapshot");
  if (b.hooks.afterInitialObservation) await b.hooks.afterInitialObservation(opId);
  if (!SNAPSHOT_CLASSES.includes(s?.class)) throw new TypeError("notification worker: unexpected snapshot class");
  if (s.class === "PROTECTED") return done({ outcome: "protected", sends: 0 });               // zero writes; the work lease expires
  if (s.class !== "ELIGIBLE") {
    const rel = await releaseWork(ctx, intentId);
    return done({ outcome: CLASS_OUTCOME[s.class], sends: 0, opId, code: s.class, release: rel });
  }
  // ELIGIBLE: s.code is the SQL refusal at the snapshot (NULL = qualifies). A refused row still goes to the dedicated claim, which
  // records the exact SQL latch / waiting code (or claims legitimately if the row became qualified with the same facts / recipient).
  const template = s.template;
  const v2 = b.confirmationLocale !== null;
  if (v2 && template !== "booking_confirmed") {
    // the gn-v2 opt-in covers booking_confirmed ONLY: refused before any claim / latch / send (never a fallback to other copy)
    const rel = await releaseWork(ctx, intentId);
    return done({ outcome: "not_claimable", sends: 0, opId, code: "TEMPLATE_NOT_V2", release: rel });
  }
  let built;
  if (!v2) {
    built = (typeof s.email === "string" && typeof s.firstName === "string" && s.recipientHash === recipientHash(s.email, s.firstName))
      ? buildMessageRequest({ template, facts: s.facts, guest: { email: s.email, firstName: s.firstName }, sender: { ...b.sender }, opId })
      : Object.freeze({ ok: false, code: "RECIPIENT_INVALID" });
  } else {
    const facts7 = v2FactsOf(s.facts);
    if (!facts7) built = Object.freeze({ ok: false, code: "SNAPSHOT_FACTS_INVALID" });
    else if (typeof s.email !== "string" || typeof s.firstName !== "string") built = Object.freeze({ ok: false, code: "RECIPIENT_INVALID" });
    else {
      const bin = { template: "booking_confirmed", locale: b.confirmationLocale, facts: facts7,
        guest: { email: s.email, firstName: s.firstName }, sender: { ...b.sender }, opId };
      const bcc2 = b.copyContract === COPY_CONTRACTS[1];                                                                 // P2d-3: copy contract by option
      const bcc3 = b.copyContract === COPY_CONTRACTS[2];                                                                 // E3: + the home's name
      if (bcc3) built = b.mode === "live" ? buildLiveBookingConfirmationRequestBcc3({ ...bin, home: b.homeName }) : buildBookingConfirmationRequestBcc3({ ...bin, home: b.homeName });
      else built = b.mode === "live" ? (bcc2 ? buildLiveBookingConfirmationRequestBcc2(bin) : buildLiveBookingConfirmationRequest(bin))
        : (bcc2 ? buildBookingConfirmationRequestBcc2(bin) : buildBookingConfirmationRequest(bin));                     // P2d: recipient scope by run mode
      if (built.ok && built.recipientHash !== s.recipientHash) built = Object.freeze({ ok: false, code: "RECIPIENT_HASH_MISMATCH" });
    }
  }
  if (!built.ok) {
    // the authorized RENDER_FAILED latch; never a fabricated recipient / message to get past the claim
    const l = await one(ctx, "SELECT booking.latch_guest_notification($1, $2, 'RENDER_FAILED') AS r", [opId, b.workerId]);
    if (!LATCH_RESULTS.includes(l)) throw new TypeError("notification worker: unexpected latch result");
    if (l === "PROTECTED") return done({ outcome: "protected", sends: 0 });
    const rel = await releaseWork(ctx, intentId);
    return done({ outcome: l === "LATCHED" ? "latched" : "not_claimable", sends: 0, opId, code: l === "LATCHED" ? "RENDER_FAILED" : l, renderCode: built.code, release: rel });
  }
  const request = built.request;
  const hash = v2 ? built.contentHash : contentHash(request);       // gn-v2: the builder's own 'gn-v2-content' hash, never the gn-v1 one
  if (b.provider) {
    // C45: the provider executor's PURE validation of the frozen request + builder hash BEFORE any claim (no credential, no exchange)
    const pv = b.provider.prepare({ request, opId, contentHash: hash });
    if (!pv.ok) {
      const rel = await releaseWork(ctx, intentId);
      return done({ outcome: "not_claimable", sends: 0, opId, code: "PROVIDER_PREPARE_REFUSED", providerCode: pv.code, release: rel });
    }
  }

  // 4. dedicated claim with the exact hashes (gn-v2: the dedicated v2 claim with the explicit locale; fixed gn-v2 / bcc-v1 in SQL)
  const c = v2
    ? (b.copyContract !== COPY_CONTRACTS[0]      // P2d-3 / E3: bcc-v2 and bcc-v3 are claimed by the v3 claim (0031; 0033 admits bcc-v3), which stores the contract it is given
      ? await one(ctx, "SELECT booking.claim_guest_notification_v3($1, $2, $3, $4, $5, $6, $7) AS r", [opId, b.workerId, b.confirmationLocale, hash, s.factsHash, s.recipientHash, b.copyContract])
      : await one(ctx, "SELECT booking.claim_guest_notification_v2($1, $2, $3, $4, $5, $6) AS r", [opId, b.workerId, b.confirmationLocale, hash, s.factsHash, s.recipientHash]))
    : await one(ctx, "SELECT booking.claim_guest_notification($1, $2, $3, $4, $5, $6) AS r", [opId, b.workerId, TEMPLATE_VERSION, hash, s.factsHash, s.recipientHash]);
  if (!CLAIM_STATUSES.includes(c?.status)) throw new TypeError("notification worker: unexpected claim result");
  if (c.status === "protected") return done({ outcome: "protected", sends: 0 });
  if (c.status !== "claimed") {
    const rel = await releaseWork(ctx, intentId);
    return done({ outcome: c.status, sends: 0, opId, code: c.code, release: rel });            // latched | waiting | not_claimable
  }
  if (b.hooks.afterClaim) await b.hooks.afterClaim(opId);

  // 5. fresh pre-send observation (RR read-only); elapsed on the REAL monotonic clock from BEFORE the observation through its COMMIT
  const p0 = performance.now();
  const ps = await observe(ctx, "SELECT booking.guest_notification_presend($1, $2) AS r", [opId, b.workerId], "presend");
  const p1 = performance.now();
  if (typeof ps?.ok !== "boolean") throw new TypeError("notification worker: unexpected pre-send result");
  if (!ps.ok && ps.code === "PROTECTED") return done({ outcome: "protected", sends: 0 });      // zero writes; leases expire
  // 6. final SYNCHRONOUS checks: no await / hook / query from here to the invocation
  let abort = null;
  if (!ps.ok) abort = typeof ps.code === "string" ? ps.code : "PRESEND_REFUSED";
  else {
    const dbNow = Date.parse(ps.dbNow); const opUntil = Date.parse(ps.opLeaseUntil); const workUntil = Date.parse(ps.workLeaseUntil);
    const now = b.clock(); const mono = performance.now();
    const room = NOTIFICATION_LIMITS.sendTimeoutMs + NOTIFICATION_LIMITS.presendMarginMs;
    const sinceObs = mono - p0;                                       // already spent since BEFORE the observation (never negative)
    if (v2 ? (ps.contentHash !== hash || ps.templateVersion !== V2_REQUEST_VERSION || ps.templateVersion !== request.templateVersion || ps.messageRef !== request.messageRef
               || ps.locale !== request.locale || ps.copyContractVersion !== request.copyContractVersion)
           : (ps.contentHash !== hash || ps.templateVersion !== TEMPLATE_VERSION || ps.messageRef !== request.messageRef)) abort = "REQUEST_MISMATCH";
    else if (p1 - p0 > NOTIFICATION_LIMITS.observationBudgetMs) abort = "OBSERVATION_SLOW";
    else if (!Number.isFinite(dbNow) || !Number.isFinite(opUntil) || !Number.isFinite(workUntil)) abort = "PRESEND_SHAPE";
    else if (typeof now !== "number" || !Number.isFinite(now) || Math.abs(now - dbNow) > NOTIFICATION_LIMITS.maxSkewMs) abort = "CLOCK_SKEW";
    else if (!(opUntil - dbNow - sinceObs >= room) || !(workUntil - dbNow - sinceObs >= room)) abort = "LEASE_ROOM";
    else if (mono - monoStart + NOTIFICATION_LIMITS.sendTimeoutMs > NOTIFICATION_LIMITS.stepBudgetMs) abort = "STEP_BUDGET";
  }
  if (abort) {
    // safe unknown, NOT invoked (no outer DB failure occurred; protection not visible in the observation)
    const r = await settle(ctx, opId, "unknown", null, "PRESEND_ABORTED_NOT_INVOKED");
    if (!SETTLE_RESULTS.includes(r) || r === "succeeded") throw new TypeError("notification worker: unexpected settlement result");
    if (r === "PROTECTED") return done({ outcome: "protected", sends: 0, abort });
    const rel = await releaseWork(ctx, intentId);
    return done({ outcome: r === "outcome_unknown" ? "unknown" : "lease_lost", sends: 0, opId, code: r === "outcome_unknown" ? "PRESEND_ABORTED_NOT_INVOKED" : r, abort, release: rel });
  }
  // 7. the ONE invocation, started synchronously right after the decision above; never retried
  const call = invoke(ctx, request, opId, hash);
  const sends = 1;
  const cls = await call.outcome;
  const late = cls.timedOut ? observeLate(call.raw, call.classify) : Promise.resolve(NONE_LATE);
  if (b.hooks.afterSend) await b.hooks.afterSend(opId);
  // 8. dedicated settlement; an outer DB error propagates unchanged with NO further query (the in_flight row later becomes unknown)
  const r = b.provider ? await settleProvider(ctx, opId, cls)
    : cls.kind === "accepted" ? await settle(ctx, opId, "accepted", cls.providerMessageId, null) : await settle(ctx, opId, "unknown", null, cls.code);
  if (!SETTLE_RESULTS.includes(r) || (r === "succeeded" && cls.kind !== "accepted") || (r === "outcome_unknown" && cls.kind === "accepted")) {
    throw new TypeError("notification worker: unexpected settlement result");
  }
  if (r === "PROTECTED") return Object.freeze({ ok: true, outcome: "protected", sends, late });          // zero further writes
  // the acknowledged settlement is durable; a later release failure propagates but never reclassifies it (no try / finally)
  const rel = await releaseWork(ctx, intentId);
  if (r === "LEASE_LOST") return Object.freeze({ ok: true, outcome: "lease_lost", sends, opId, code: cls.kind === "accepted" ? "ACCEPTED_AFTER_LEASE" : cls.code, release: rel, late });
  const v2Out = v2 ? { requestVersion: V2_REQUEST_VERSION, locale: request.locale, ...(b.provider ? { provider: isHostawayConversationExecutor(b.provider) ? "hostaway" : "resend", providerReplay: cls.kind === "accepted" && cls.replayed === true } : {}) } : {};
  if (r === "succeeded") return Object.freeze({ ok: true, outcome: "accepted", sends, opId, template, contentHashPrefix: hash.slice(0, 8), ...v2Out, release: rel, late });
  return Object.freeze({ ok: true, outcome: "unknown", sends, opId, template, code: cls.code, release: rel, late });
}

export const _internal = Object.freeze({ observe, invoke, observeLate });
