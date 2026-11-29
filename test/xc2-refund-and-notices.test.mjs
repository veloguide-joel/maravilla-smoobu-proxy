// XC2: refunds seen in Stripe are recorded, and the guest gets one "cancelled" and one "refunded" e-mail, each on a provider-verified fact.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runPipelineOnce, cancelSlotOf, CANCEL_SLOT_MS, MAX_FOLLOWUPS } from "../scripts/mv-pipeline.mjs";
import { createWiring, createNoticeWiring, NOTICE_OWNER_TO } from "../scripts/mv-pipeline-wiring.mjs";
import { renderCancellationNotice, renderOwnerNote, usd } from "../lib/checkout/cancellation-notice-copy.js";

const ID = (n) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const cfg = () => ({ mode: "test", workerId: "mv-pipeline", listings: new Map([[606998, { currency: "USD" }]]), notBefore: "2026-11-01T00:00:00.000Z" });
const row = (n, o = {}) => ({ id: ID(n), pi: "pi_1", rid: "77", refund_status: "pending", cancel_notice_due: false, refund_notice_due: false, listing_id: 606998, ...o });
function fakePool({ followups = [], record = () => ({ status: "recorded" }), followupError = false } = {}) {
  const recorded = [];
  const client = { async query(sql, params) {
    if (sql.includes("booking.instance")) return { rows: [{ environment: "test" }] };
    if (sql.includes("pg_try_advisory_lock")) return { rows: [{ ok: true }] };
    if (sql.includes("cancellation_followups")) { if (followupError) throw new Error("undefined function"); return { rows: followups }; }
    if (sql.includes("record_detected_refund")) { recorded.push(params); return { rows: [{ r: record(params) }] }; }
    return { rows: [] };
  }, release() {} };
  return { pool: { connect: async () => client }, recorded };
}
const base = (extra) => ({ buildPhases: () => ({ ok: false }), readReservationStatus: async () => ({ kind: "cancelled" }), readRefund: async () => ({ kind: "none" }), sendNotice: async () => ({ outcome: "sent" }), now: () => 0, ...extra });

test("XC2 a refund seen in Stripe is recorded once and the refund e-mail carries the amount just read", async () => {
  const r0 = row(0); const { pool, recorded } = fakePool({ followups: [r0] }); const sent = [];
  const r = await runPipelineOnce(pool, cfg(), base({ now: () => cancelSlotOf(r0.id) * CANCEL_SLOT_MS, readRefund: async () => ({ kind: "refunded", amountMinor: 5000, chargeRef: "ch_1" }),
    sendNotice: async (...a) => { sent.push(a); return { outcome: "sent" }; } }));
  assert.deepEqual(recorded, [[r0.id, 5000, "ch_1", "mv-pipeline"]]);
  assert.deepEqual(sent, [["refunded", r0.id, 606998, 5000]]);
  assert.deepEqual({ ...r.followups }, { code: "DONE", open: 1, refundsChecked: 1, refundsRecorded: 1, emailsSent: 1, held: 0, unknown: 0, attention: 0 });
  assert.equal(r.outcome, "OK"); assert.equal(r.code, "DONE");
});

test("XC2 no refund yet / Stripe unclear: nothing recorded, nothing sent; a pending booking is only looked up in its slot", async () => {
  for (const reply of [{ kind: "none" }, { kind: "unknown" }]) {
    const r0 = row(0); const { pool, recorded } = fakePool({ followups: [r0] }); let sends = 0;
    const r = await runPipelineOnce(pool, cfg(), base({ readRefund: async () => reply, sendNotice: async () => { sends += 1; return { outcome: "sent" }; } }));
    assert.equal(recorded.length, 0); assert.equal(sends, 0); assert.equal(r.outcome, "OK"); assert.equal(r.code, "NOTHING_TO_DO");
  }
  const r1 = row(1); const { pool } = fakePool({ followups: [r1] }); let reads = 0;
  const r = await runPipelineOnce(pool, cfg(), base({ now: () => 0, readRefund: async () => { reads += 1; return { kind: "none" }; } }));
  assert.equal(reads, 0); assert.equal(r.followups.refundsChecked, 0);
});

test("XC2 the cancellation e-mail waits for Hostaway to confirm in this run; 'active' is a person's job", async () => {
  const run = async (status) => { const { pool } = fakePool({ followups: [row(3, { refund_status: "none", cancel_notice_due: true })] }); const sent = [];
    const r = await runPipelineOnce(pool, cfg(), base({ readReservationStatus: async () => status, sendNotice: async (...a) => { sent.push(a); return { outcome: "sent" }; } })); return { r, sent }; };
  let x = await run({ kind: "cancelled" }); assert.deepEqual(x.sent, [["cancelled", ID(3), 606998]]); assert.equal(x.r.followups.emailsSent, 1);
  x = await run({ kind: "unknown" }); assert.equal(x.sent.length, 0); assert.equal(x.r.outcome, "OK"); assert.equal(x.r.followups.unknown, 1);
  x = await run({ kind: "active" }); assert.equal(x.sent.length, 0); assert.equal(x.r.outcome, "ATTENTION");
});

test("XC2 a recorded refund that Stripe does not show is never e-mailed", async () => {
  const { pool } = fakePool({ followups: [row(4, { refund_status: "full", refund_notice_due: true })] }); let sends = 0;
  const r = await runPipelineOnce(pool, cfg(), base({ readRefund: async () => ({ kind: "none" }), sendNotice: async () => { sends += 1; return { outcome: "sent" }; } }));
  assert.equal(sends, 0); assert.equal(r.outcome, "ATTENTION"); assert.equal(r.followups.code, "NEEDS_REVIEW");
});

test("XC2 held is quiet, a failed send needs a person, at most MAX_FOLLOWUPS bookings a run, not installed / not wired say so", async () => {
  let p = fakePool({ followups: [row(5, { refund_status: "none", cancel_notice_due: true })] });
  let r = await runPipelineOnce(p.pool, cfg(), base({ sendNotice: async () => ({ outcome: "held", code: "RECIPIENT_OUT_OF_SCOPE" }) }));
  assert.equal(r.outcome, "OK"); assert.equal(r.followups.held, 1);
  p = fakePool({ followups: [row(5, { refund_status: "none", cancel_notice_due: true })] });
  r = await runPipelineOnce(p.pool, cfg(), base({ sendNotice: async () => { throw new Error("x"); } })); assert.equal(r.outcome, "ATTENTION");
  p = fakePool({ followups: Array.from({ length: 30 }, (_, n) => row(n, { refund_status: "none", cancel_notice_due: true })) }); let sends = 0;
  r = await runPipelineOnce(p.pool, cfg(), base({ sendNotice: async () => { sends += 1; return { outcome: "sent" }; } })); assert.equal(sends, MAX_FOLLOWUPS);
  p = fakePool({ followupError: true }); r = await runPipelineOnce(p.pool, cfg(), base({})); assert.equal(r.followups.code, "FOLLOWUP_NOT_INSTALLED"); assert.equal(r.outcome, "OK");
  p = fakePool({}); r = await runPipelineOnce(p.pool, cfg(), { buildPhases: () => ({}) }); assert.equal(r.followups.code, "FOLLOWUP_NOT_WIRED");
});

const W = { mode: "test", pool: { query: async () => ({ rows: [] }) }, stripeKey: `sk_test_${"a".repeat(24)}`, hostawayToken: "token-placeholder", stripeAccountId: "acct_1PlaceholderAccount",
  refFieldId: 105433, timeZone: "America/Mexico_City", accountRef: "hostaway-e7-test", runId: "123-1" };
test("XC2 wiring: the Stripe read is one GET of the PaymentIntent; only a clean charge counts", async () => {
  const sent = []; const bytes = (o) => new TextEncoder().encode(JSON.stringify(o));
  const mk = (reply) => createWiring({ ...W, exchanges: { hostaway: async () => { throw new Error("no"); }, stripe: async (req) => { sent.push(req); return reply(); } } });
  const pi = (charge) => () => ({ status: 200, contentType: "application/json", bytes: bytes({ object: "payment_intent", id: "pi_1", livemode: false, latest_charge: charge }) });
  const read = async (reply, id = "pi_1") => ({ ...(await mk(reply).readRefund(id)) });
  assert.deepEqual(await read(pi({ id: "ch_1", currency: "usd", amount_refunded: 0 })), { kind: "none" });
  assert.equal(sent.length, 1); assert.equal(sent[0].method, "GET"); assert.ok(sent[0].url.includes("/v1/payment_intents/pi_1")); assert.ok(sent[0].url.includes("latest_charge"));
  assert.deepEqual(await read(pi({ id: "ch_1", currency: "usd", amount_refunded: 16335 })), { kind: "refunded", amountMinor: 16335, chargeRef: "ch_1" });
  for (const bad of [null, "ch_1", { id: "ch_1", currency: "mxn", amount_refunded: 5 }, { id: "ch_1", currency: "usd", amount_refunded: -1 }, { id: "ch_1", currency: "usd", amount_refunded: 1.5 }, { id: "x", currency: "usd", amount_refunded: 5 }])
    assert.deepEqual(await read(pi(bad)), { kind: "unknown" });
  assert.deepEqual(await read(() => ({ status: 500, contentType: null, bytes: new Uint8Array() })), { kind: "unknown" });
  assert.deepEqual(await read(() => { throw new Error("x"); }), { kind: "unknown" });
  const before = sent.length; assert.deepEqual(await read(pi({}), "nope"), { kind: "unknown" }); assert.equal(sent.length, before);
});

function noticeHarness(claim, { status = 200, done = true } = {}) {
  const posts = []; const queries = [];
  const pool = { query: async (sql, params) => { queries.push([sql, params]); if (sql.includes("cancellation_notice_claim")) return { rows: [{ r: claim }] }; if (sql.includes("cancellation_notice_done")) return { rows: [{ ok: done }] }; return { rows: [] }; } };
  const fetch = async (url, init) => { posts.push({ url, key: init.headers["Idempotency-Key"], auth: init.headers.Authorization, body: JSON.parse(init.body) }); return { status, json: async () => ({ id: "abc-123" }) }; };
  return { posts, queries, w: createNoticeWiring({ mode: "test", pool, resendKey: "re_test_12345678", workerId: "mv-pipeline", fetch }) };
}
const CLAIM = { status: "claimed", id: "11111111-1111-4111-8111-111111111111", email: "delivered@resend.dev", firstName: "Joel", ref: "MV-ABC1234", from: "2027-06-08", to: "2027-06-10", listingId: 606998, refundedMinor: null, currency: "USD" };

test("XC2 sendNotice: one guest e-mail to the database's address, idempotent, receipt recorded, then the owner note", async () => {
  const h = noticeHarness(CLAIM);
  assert.deepEqual({ ...(await h.w.sendNotice("cancelled", ID(1), 606998)) }, { outcome: "sent" });
  assert.equal(h.posts.length, 2);
  assert.deepEqual(h.posts[0].body.to, ["delivered@resend.dev"]); assert.equal(h.posts[0].key, `xcn-${CLAIM.id}`); assert.equal(h.posts[0].body.reply_to, "info@micasadirect.com");
  assert.equal(h.posts[0].body.subject, "Your MiCasaDirect booking has been cancelled"); assert.match(h.posts[0].body.text, /Home: MiCasaDirect test home/);
  assert.ok(!/\$|refunded/i.test(h.posts[0].body.text.replace("If a refund applies under the cancellation policy", "")));       // no amount in the cancellation e-mail
  assert.deepEqual(h.posts[1].body.to, [NOTICE_OWNER_TO.test]); assert.equal(h.posts[1].key, `xcn-owner-${CLAIM.id}`); assert.ok(!h.posts[1].body.text.includes("delivered@"));
  assert.deepEqual(h.queries.find(([s]) => s.includes("cancellation_notice_done"))[1], [CLAIM.id, "mv-pipeline", "abc-123"]);
});

test("XC2 sendNotice: refund amount must equal what Stripe said; done / busy / held / refused / failed send never e-mail twice", async () => {
  const refund = { ...CLAIM, refundedMinor: 16335 };
  let h = noticeHarness(refund); assert.equal((await h.w.sendNotice("refunded", ID(1), 606998, 16335)).outcome, "sent"); assert.match(h.posts[0].body.text, /We have refunded \$163\.35 USD/);
  h = noticeHarness(refund); assert.deepEqual({ ...(await h.w.sendNotice("refunded", ID(1), 606998, 999)) }, { outcome: "attention", code: "REFUND_AMOUNT_NOT_VERIFIED" }); assert.equal(h.posts.length, 0);
  h = noticeHarness(refund); assert.equal((await h.w.sendNotice("refunded", ID(1), 606998)).outcome, "attention"); assert.equal(h.posts.length, 0);
  for (const [c, want] of [[{ status: "done", state: "sent" }, "skipped"], [{ status: "busy" }, "skipped"], [{ status: "held", code: "RECIPIENT_OUT_OF_SCOPE" }, "held"], [{ status: "refused", code: "NOT_CANCELLED" }, "attention"], [null, "attention"]]) {
    h = noticeHarness(c); assert.equal((await h.w.sendNotice("cancelled", ID(1), 606998)).outcome, want); assert.equal(h.posts.length, 0);
  }
  h = noticeHarness(CLAIM, { status: 500 }); assert.deepEqual({ ...(await h.w.sendNotice("cancelled", ID(1), 606998)) }, { outcome: "attention", code: "SEND_NOT_CONFIRMED" });
  assert.equal(h.posts.length, 1); assert.equal(h.queries.filter(([s]) => s.includes("cancellation_notice_done")).length, 0);
  h = noticeHarness(CLAIM, { done: false }); assert.equal((await h.w.sendNotice("cancelled", ID(1), 606998)).code, "RECEIPT_NOT_RECORDED"); assert.equal(h.posts.length, 1);
});

test("XC2 copy: approved wording, amounts, refusals; the owner note carries no guest details", () => {
  const b = { firstName: "Joel", home: "Casa Victoria - Villa C", from: "2027-06-08", to: "2027-06-10", ref: "MV-ABC1234" };
  const c = renderCancellationNotice({ kind: "cancelled", ...b });
  assert.equal(c.text, ["Hello Joel,", "", "Your booking has been cancelled.", "", "Home: Casa Victoria - Villa C", "Dates: Tuesday, June 8, 2027 to Thursday, June 10, 2027", "Booking reference: MV-ABC1234", "",
    "If a refund applies under the cancellation policy, we will email you separately once it has been issued.", "", "Questions? Reply to this email or write to info@micasadirect.com.", "", "MiCasaDirect"].join("\n"));
  const r = renderCancellationNotice({ kind: "refunded", ...b, refundedMinor: 123456, currency: "USD" });
  assert.equal(r.subject, "Your MiCasaDirect refund has been issued"); assert.match(r.text, /We have refunded \$1,234\.56 USD to the card you paid with\. Banks usually take 5 to 10 business days to show it\./);
  assert.equal(usd(5), "$0.05 USD"); assert.equal(usd(0), null); assert.equal(usd(1.5), null);
  for (const bad of [{ kind: "x", ...b }, { kind: "cancelled", ...b, firstName: "a\nb" }, { kind: "cancelled", ...b, ref: "nope" }, { kind: "cancelled", ...b, from: "June" }, { kind: "refunded", ...b, refundedMinor: 0, currency: "USD" }, { kind: "refunded", ...b, refundedMinor: 5, currency: "MXN" }, null])
    assert.equal(renderCancellationNotice(bad).ok, false);
  const n = renderOwnerNote({ kind: "refunded", ref: "MV-ABC1234", refundedMinor: 16335 }); assert.match(n.subject, /MV-ABC1234: refund of \$163\.35 USD/); assert.ok(!/Joel|@(?!micasadirect)/.test(n.text + renderOwnerNote({ kind: "cancelled", ref: "MV-ABC1234" }).text));
});

test("XC2 migration: additive only, runtime role only, past live cancellations are held", () => {
  const up = readFileSync(new URL("../db/migrations/0035_cancellation_notices.up.sql", import.meta.url), "utf8").replace(/^--.*$/gm, "");
  assert.ok(!/\b(DROP|ALTER FUNCTION|CREATE OR REPLACE|DELETE|TRUNCATE)\b/.test(up));
  assert.match(up, /'held', 0, 'PREDATES_NOTICES'/); assert.match(up, /min\(environment\) = 'live'/);
  assert.match(up, /booking\.gn_recipient_in_scope\(g\.email\)/); assert.match(up, /interval '15 minutes'/);
  assert.match(up, /booking\.admin_attest_external_refund\(x\.id, st, p_refunded_minor/);
  assert.equal((up.match(/GRANT EXECUTE/g) || []).length, 1); assert.ok(/TO mv_booking_app;/.test(up));
});
