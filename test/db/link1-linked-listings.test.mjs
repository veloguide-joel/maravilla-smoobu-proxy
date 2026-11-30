// LINK1 (0036): a direct booking on a linked unit blocks its partners for the same nights, in a real database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startMigratedDatabase } from "./harness.mjs";
import * as F from "./fixtures.mjs";
import { beginPayStep } from "../../db/lib/repo.js";

let db;
before(async () => {
  db = await startMigratedDatabase();
  await db.owner.query("INSERT INTO booking.listing_links (parent_listing_id, child_listing_id) VALUES (730001, 730002), (730001, 730003)");
});
after(async () => { await db.close(); });
const PARENT = 730001, ONE = 730002, STUDIO = 730003, OTHER = 730009;
const pay = async (listingId, from, to, minute = 2) => beginPayStep(db.app, await F.withDetails(db.app, { listingId, from, to }), { now: F.at(minute) });

test("LINK1 the four real links are seeded; a child has one parent and links never nest", async () => {
  const rows = (await db.owner.query("SELECT parent_listing_id AS p, child_listing_id AS c FROM booking.listing_links WHERE parent_listing_id IN (628396, 628393) ORDER BY c")).rows;
  assert.deepEqual(rows, [{ p: 628393, c: 628394 }, { p: 628393, c: 628395 }, { p: 628396, c: 628397 }, { p: 628396, c: 628398 }]);
  await assert.rejects(db.owner.query("INSERT INTO booking.listing_links (parent_listing_id, child_listing_id) VALUES (730002, 730050)"), /LINK_NESTING_NOT_ALLOWED/);
  await assert.rejects(db.owner.query("INSERT INTO booking.listing_links (parent_listing_id, child_listing_id) VALUES (730060, 730001)"), /LINK_NESTING_NOT_ALLOWED/);
  await assert.rejects(db.owner.query("INSERT INTO booking.listing_links (parent_listing_id, child_listing_id) VALUES (730070, 730002)"), /duplicate key/);
});

test("LINK1 a booked child blocks the parent, not its sibling; other dates and other listings are free", async () => {
  F.ok(await pay(ONE, "2027-10-01", "2027-10-05"));
  assert.equal((await pay(PARENT, "2027-10-03", "2027-10-08")).error, "DATES_CLAIMED");      // overlaps the one-bedroom's stay
  F.ok(await pay(STUDIO, "2027-10-01", "2027-10-05"));                                        // sibling, same nights: allowed
  F.ok(await pay(PARENT, "2027-10-05", "2027-10-08"));                                        // back-to-back with the children: allowed
  F.ok(await pay(OTHER, "2027-10-01", "2027-10-05"));
});

test("LINK1 a booked parent blocks both children; the same-listing rule is unchanged", async () => {
  F.ok(await pay(PARENT, "2027-11-10", "2027-11-15"));
  assert.equal((await pay(ONE, "2027-11-12", "2027-11-13")).error, "DATES_CLAIMED");
  assert.equal((await pay(STUDIO, "2027-11-14", "2027-11-20")).error, "DATES_CLAIMED");
  assert.equal((await pay(PARENT, "2027-11-11", "2027-11-12")).error, "DATES_CLAIMED");
  F.ok(await pay(STUDIO, "2027-11-15", "2027-11-20"));
});

test("LINK1 a released claim no longer blocks its partners", async () => {
  const id = await F.withDetails(db.app, { listingId: PARENT, from: "2027-12-01", to: "2027-12-05" });
  F.ok(await beginPayStep(db.app, id, { now: F.at(2) }));
  assert.equal((await pay(ONE, "2027-12-02", "2027-12-04")).error, "DATES_CLAIMED");
  await db.owner.query("ALTER TABLE booking.inventory_claims DISABLE TRIGGER USER");
  await db.owner.query("UPDATE booking.inventory_claims SET released_at = now(), release_reason = 'TEST_RELEASE' WHERE intent_id = $1", [id]);
  await db.owner.query("ALTER TABLE booking.inventory_claims ENABLE TRIGGER USER");
  F.ok(await pay(ONE, "2027-12-02", "2027-12-04"));
});

test("LINK1 simultaneous bookings in one group: exactly one side wins", async () => {
  for (let round = 0; round < 6; round++) {
    const from = `2028-01-${String(1 + round * 4).padStart(2, "0")}`, to = `2028-01-${String(4 + round * 4).padStart(2, "0")}`;
    const [a, b, c] = await Promise.all([pay(PARENT, from, to), pay(ONE, from, to), pay(STUDIO, from, to)]);
    const parentWon = a.ok === true, childWon = b.ok === true || c.ok === true;
    assert.ok(parentWon !== childWon, `round ${round}: parent=${a.ok ? "ok" : a.error} one=${b.ok ? "ok" : b.error} studio=${c.ok ? "ok" : c.error}`);
    if (parentWon) { assert.equal(b.error, "DATES_CLAIMED"); assert.equal(c.error, "DATES_CLAIMED"); }
  }
});
