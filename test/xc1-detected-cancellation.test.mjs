// XC1: the runner detects a reservation cancelled in Hostaway and records it (READ only towards Hostaway).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runPipelineOnce, cancelSlotOf, CANCEL_SLOTS, CANCEL_SLOT_MS, MAX_CANCEL_CHECKS } from "../scripts/mv-pipeline.mjs";
import { createWiring } from "../scripts/mv-pipeline-wiring.mjs";

const ID = (n) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const cfg = () => ({ mode: "test", workerId: "mv-pipeline", listings: new Map([[606998, { currency: "USD" }]]), notBefore: "2026-11-01T00:00:00.000Z" });

function fakePool({ upcoming = [], record = () => ({ status: "recorded" }) } = {}) {
  const calls = [];
  const client = {
    async query(sql, params) {
      if (sql.includes("booking.instance")) return { rows: [{ environment: "test" }] };
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ ok: true }] };
      if (sql.includes("pg_advisory_unlock")) return { rows: [] };
      if (sql.includes("record_detected_cancellation")) { calls.push(params); const r = record(params); if (r instanceof Error) throw r; return { rows: [{ r }] }; }
      if (sql.includes("external_cancellation_public")) return { rows: upcoming };
      return { rows: [] };
    },
    release() {},
  };
  return { pool: { connect: async () => client }, calls };
}
const at = (slot) => () => slot * CANCEL_SLOT_MS;
const deps = (extra) => ({ buildPhases: () => ({ ok: false, code: "UNUSED" }), ...extra });

test("XC1 a cancelled reservation is recorded once, by the database function, and the run is DONE", async () => {
  const row = { id: ID(6), listing_id: 606998, rid: "123456" };
  const { pool, calls } = fakePool({ upcoming: [row] });
  const seen = [];
  const r = await runPipelineOnce(pool, cfg(), deps({ now: at(cancelSlotOf(row.id)), readReservationStatus: async (rid) => { seen.push(rid); return { kind: "cancelled" }; } }));
  assert.deepEqual(seen, ["123456"]);
  assert.deepEqual(calls, [[row.id, "123456", "mv-pipeline"]]);
  assert.equal(r.outcome, "OK"); assert.equal(r.code, "DONE");
  assert.deepEqual({ ...r.cancellations }, { code: "DONE", upcoming: 1, checked: 1, recorded: 1, unknown: 0, attention: 0 });
});

test("XC1 active and unknown replies write nothing; a failed read is unknown", async () => {
  for (const reply of [async () => ({ kind: "active" }), async () => ({ kind: "unknown" }), async () => { throw new Error("x"); }, async () => null]) {
    const row = { id: ID(0), listing_id: 606998, rid: "5" };
    const { pool, calls } = fakePool({ upcoming: [row] });
    const r = await runPipelineOnce(pool, cfg(), deps({ now: at(0), readReservationStatus: reply }));
    assert.equal(calls.length, 0);
    assert.equal(r.outcome, "OK"); assert.equal(r.code, "NOTHING_TO_DO"); assert.equal(r.cancellations.recorded, 0);
  }
});

test("XC1 each booking is read in exactly one slot, at most MAX_CANCEL_CHECKS per run", async () => {
  const rows = Array.from({ length: 60 }, (_, n) => ({ id: ID(n), listing_id: 606998, rid: String(1000 + n) }));
  const read = new Map();
  for (let slot = 0; slot < CANCEL_SLOTS; slot += 1) {
    const { pool } = fakePool({ upcoming: rows });
    const r = await runPipelineOnce(pool, cfg(), deps({ now: at(slot), readReservationStatus: async (rid) => { read.set(rid, (read.get(rid) || 0) + 1); return { kind: "active" }; } }));
    assert.ok(r.cancellations.checked <= MAX_CANCEL_CHECKS);
  }
  assert.equal(read.size, 60); assert.ok([...read.values()].every((n) => n === 1));
});

test("XC1 refusals: already = quiet, a held booking = read again later, a rule refusal or failure = a person looks", async () => {
  const row = { id: ID(0), listing_id: 606998, rid: "5" };
  const run = async (record) => { const { pool } = fakePool({ upcoming: [row], record }); return runPipelineOnce(pool, cfg(), deps({ now: at(0), readReservationStatus: async () => ({ kind: "cancelled" }) })); };
  let r = await run(() => ({ status: "already" })); assert.equal(r.outcome, "OK"); assert.equal(r.cancellations.attention, 0);
  r = await run(() => ({ status: "refused", code: "INTENT_LEASE_PRESENT" })); assert.equal(r.outcome, "OK"); assert.equal(r.cancellations.unknown, 1);
  r = await run(() => ({ status: "refused", code: "OPEN_CASE" })); assert.equal(r.outcome, "ATTENTION"); assert.equal(r.cancellations.code, "NEEDS_REVIEW");
  r = await run(() => new Error("db")); assert.equal(r.outcome, "ATTENTION"); assert.equal(r.cancellations.attention, 1);
});

test("XC1 not wired = the check is skipped and says so", async () => {
  const { pool, calls } = fakePool({ upcoming: [{ id: ID(0), listing_id: 606998, rid: "5" }] });
  const r = await runPipelineOnce(pool, cfg(), deps({}));
  assert.equal(r.cancellations.code, "CANCELLATION_CHECK_NOT_WIRED"); assert.equal(calls.length, 0);
});

test("XC1 wiring: one GET of that reservation; only Hostaway's own 'cancelled' counts", async () => {
  const sent = [];
  const W = { mode: "test", pool: { query: async () => ({ rows: [] }) }, stripeKey: `sk_test_${"a".repeat(24)}`, hostawayToken: "token-placeholder", stripeAccountId: "acct_1PlaceholderAccount",
    refFieldId: 105433, timeZone: "America/Mexico_City", accountRef: "hostaway-e7-test", runId: "123-1" };
  const bytes = (o) => new TextEncoder().encode(JSON.stringify(o));
  const mk = (reply) => createWiring({ ...W, exchanges: { stripe: async () => { throw new Error("no"); }, hostaway: async (req) => { sent.push(req); return reply(); } } });
  const status = async (reply, rid = "12") => ({ ...(await mk(reply).readReservationStatus(rid)) }).kind;
  const ok = (result) => () => ({ status: 200, contentType: "application/json", bytes: bytes({ status: "success", result }) });
  assert.equal(await status(ok({ id: 12, status: "cancelled" })), "cancelled");
  assert.equal(sent.length, 1); assert.equal(sent[0].method, "GET"); assert.equal(sent[0].body, null); assert.ok(sent[0].url.endsWith("/v1/reservations/12"));
  assert.equal(await status(ok({ id: 12, status: "modified" })), "active");
  assert.equal(await status(ok({ id: 13, status: "cancelled" })), "unknown");                     // another reservation's reply
  assert.equal(await status(ok({ id: 12 })), "unknown");
  assert.equal(await status(() => ({ status: 404, contentType: "application/json", bytes: bytes({ status: "fail" }) })), "unknown");
  assert.equal(await status(() => ({ status: 500, contentType: null, bytes: new Uint8Array() })), "unknown");
  assert.equal(await status(() => { throw new Error("x"); }), "unknown");
  const before = sent.length;
  assert.equal(await status(ok({ id: 12, status: "cancelled" }), "12; DROP"), "unknown"); assert.equal(sent.length, before);
});

test("XC1 source: the status read is a GET with no body, and the migration grants only the runner", () => {
  const w = readFileSync(new URL("../scripts/mv-pipeline-wiring.mjs", import.meta.url), "utf8");
  const fn = w.slice(w.indexOf("async function readReservationStatus"), w.indexOf("return freeze({ buildPhases, readReservationStatus })"));
  assert.match(fn, /method: "GET", path: `\/v1\/reservations\/\$\{reservationId\}`, query: \{\} \}/);
  assert.ok(!/POST|PUT|DELETE|body/.test(fn));
  assert.match(fn, /j\.result\.status === "cancelled" \? "cancelled" : "active"/);
  const up = readFileSync(new URL("../db/migrations/0034_detected_external_cancellation.up.sql", import.meta.url), "utf8");
  assert.match(up, /'pending', NULL, NULL, 'system'/);
  assert.equal((up.match(/GRANT /g) || []).length, 1);
  assert.match(up, /GRANT EXECUTE ON FUNCTION booking\.record_detected_cancellation\(uuid, text, text\) TO mv_booking_app;/);
  assert.ok(!/UPDATE |DELETE |ALTER |DROP /.test(up.replace(/^--.*$/gm, "")));
});
