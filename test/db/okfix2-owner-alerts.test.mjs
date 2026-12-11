// OKFIX2 (migration 0044): one owner e-mail per open reconciliation case, against DISPOSABLE local PostgreSQL. The e-mail transport is a fake.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { startMigratedDatabase } from "./harness.mjs";
import * as F from "./fixtures.mjs";
import { migrateDown, migrateUp } from "../../db/lib/migrate.js";
import { createAlertWiring, renderOwnerAlert } from "../../scripts/mv-pipeline-wiring.mjs";

let db;
before(async () => { db = await startMigratedDatabase(); });
after(async () => { await db.close(); });
const openCase = async (intentId, kind) => { const id = randomUUID();
  await db.owner.query("INSERT INTO booking.reconciliation_cases (id, intent_id, kind, status, opened_at, opened_by) VALUES ($1, $2, $3, 'open', now(), 'test')", [id, intentId, kind]); return id; };

test("due → sent once; the app role cannot read the table; a second record is refused; resolved / alerted cases are not due", async () => {
  const c = await F.captured(db.app, { from: "2027-06-01", to: "2027-06-05" });
  const caseId = await openCase(c.id, "OFFLINE_CHARGE_OUTCOME_UNKNOWN");
  const due = (await db.app.query("SELECT * FROM booking.owner_alerts_due(5)")).rows;
  assert.deepEqual(due.map((r) => [r.case_id, r.kind]), [[caseId, "OFFLINE_CHARGE_OUTCOME_UNKNOWN"]]);
  assert.match(due[0].ref, /^MV-/);
  await assert.rejects(db.app.query("SELECT * FROM booking.owner_alerts"), /permission denied/);
  assert.equal((await db.app.query("SELECT booking.owner_alert_sent($1, 'msg-1') AS ok", [caseId])).rows[0].ok, true);
  assert.equal((await db.app.query("SELECT booking.owner_alert_sent($1, 'msg-2') AS ok", [caseId])).rows[0].ok, false);
  assert.equal((await db.app.query("SELECT * FROM booking.owner_alerts_due(5)")).rows.length, 0);
});

test("alert wiring: one POST to the owner address with a per-case idempotency key; plain, specific copy", async () => {
  const sent = [];
  const fetch = async (url, init) => { sent.push({ url, init }); return { status: 200, json: async () => ({ id: "re-123" }) }; };
  const w = createAlertWiring({ mode: "test", resendKey: "re_" + "x".repeat(30), fetch });
  const id = await w.sendOwnerAlert({ case_id: "11111111-1111-4111-8111-111111111111", kind: "OFFLINE_CHARGE_OUTCOME_UNKNOWN", ref: "MV-ABC123", listing_id: 628389,
    from_date: new Date("2027-01-09T00:00:00Z"), to_date: new Date("2027-01-20T00:00:00Z") });
  assert.equal(id, "re-123");
  const body = JSON.parse(sent[0].init.body);
  assert.deepEqual([body.to, body.subject, sent[0].init.headers["Idempotency-Key"]], [["delivered@resend.dev"], "Booking MV-ABC123 needs a look", "owner-alert-11111111-1111-4111-8111-111111111111"]);
  assert.match(body.text, /2027-01-09 to 2027-01-20/);
  assert.match(body.text, /guest has paid/);
  assert.match(renderOwnerAlert({ kind: "SOMETHING_NEW", ref: "MV-X", home: "H", from: "a", to: "b" }).text, /code SOMETHING_NEW/);
});

test("0044 down then up round-trips; cases already open at install are recorded 'preexisting' (no e-mail for the past)", async () => {
  const c = await F.captured(db.app, { from: "2027-06-10", to: "2027-06-14" });
  const admin = new pg.Client({ connectionString: db.adminUrl }); await admin.connect();
  try {
    await migrateDown(admin, { env: "test", to: 43 });
    const caseId = await openCase(c.id, "CAPTURE_OUTCOME_UNKNOWN");
    await migrateUp(admin, { env: "test" });
    assert.equal((await admin.query("SELECT provider_id FROM booking.owner_alerts WHERE case_id = $1", [caseId])).rows[0].provider_id, "preexisting");
  } finally { await admin.end(); }
  assert.equal((await db.app.query("SELECT * FROM booking.owner_alerts_due(5)")).rows.length, 0);
});
