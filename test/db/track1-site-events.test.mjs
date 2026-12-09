// TRACK1 (migration 0043): anonymous site events, against DISPOSABLE local PostgreSQL. The runtime role can only INSERT through
// booking.site_event_record (no direct table access); the admin login can read; the row checks refuse malformed events; down/up round-trips.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { startMigratedDatabase } from "./harness.mjs";
import { migrateDown, migrateUp } from "../../db/lib/migrate.js";

let db;
before(async () => { db = await startMigratedDatabase(); });
after(async () => { await db.close(); });
const REC = "SELECT booking.site_event_record($1, $2::date, $3::date, $4, $5, $6, $7)";

test("app role records through the function only; admin reads; row checks refuse malformed events", async () => {
  await db.app.query(REC, ["split_shown", "2027-06-01", "2027-06-15", 2, 4, null, null]);
  await db.app.query(REC, ["split_click", "2027-06-01", "2027-06-15", 2, null, 1, 628398]);
  await assert.rejects(db.app.query("SELECT * FROM booking.site_events"), /permission denied/);
  await assert.rejects(db.app.query("INSERT INTO booking.site_events (event, from_date, to_date, guests, pairs) VALUES ('split_shown','2027-06-01','2027-06-02',1,1)"), /permission denied/);
  await assert.rejects(db.app.query(REC, ["split_shown", "2027-06-01", "2027-06-15", 2, null, 1, 5]), /check constraint/);
  await assert.rejects(db.app.query(REC, ["other", "2027-06-01", "2027-06-15", 2, 1, null, null]), /check constraint/);
  await assert.rejects(db.app.query(REC, ["split_shown", "2027-06-15", "2027-06-01", 2, 1, null, null]), /check constraint/);
  const { rows } = await db.reconciler.query("SELECT event, guests, pairs, part, listing_id::int AS l FROM booking.site_events ORDER BY id");
  assert.deepEqual(rows, [{ event: "split_shown", guests: 2, pairs: 4, part: null, l: null }, { event: "split_click", guests: 2, pairs: null, part: 1, l: 628398 }]);
});

test("0043 down then up round-trips", async () => {
  const admin = new pg.Client({ connectionString: db.adminUrl }); await admin.connect();
  try {
    await migrateDown(admin, { env: "test", to: 42 });
    assert.equal((await admin.query("SELECT to_regclass('booking.site_events') AS t")).rows[0].t, null);
    await migrateUp(admin, { env: "test" });
    assert.equal((await admin.query("SELECT to_regclass('booking.site_events') AS t")).rows[0].t, "booking.site_events");
  } finally { await admin.end(); }
});
