// direct-v2: a channel-referenced price (standard = channel price, incl. markup) passes the database's own price rules
// (0029 price_arithmetic / price_bounds / snapshot agreement) and round-trips with its markup fields.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startMigratedDatabase } from "./harness.mjs";
import * as F from "./fixtures.mjs";
import { applyEvent } from "../../db/lib/repo.js";
import { computeFinalPrice } from "../../lib/checkout/final-price.js";
import { readDirectPolicyForListing } from "../../lib/direct-policy.js";
import { TAX_POLICIES } from "../../lib/checkout/tax-policy.js";

let db;
before(async () => { db = await startMigratedDatabase(); });
after(async () => { await db.close(); });

const comp = (type, name, total) => ({ type, name, total, isIncludedInTotalPrice: 1 });

test("V2-DB a direct-v2 price with fee and tax is accepted and read back intact", async () => {
  const stay = { listingId: 628372, from: "2027-09-06", to: "2027-09-13", guests: 2 };
  const fp = computeFinalPrice({ request: stay, bookability: { bookable: true, stay },
    priceDetails: { status: "success", result: { totalPrice: 1292.5, components: [comp("accommodation", "baseRate", 1750), comp("discount", "weeklyDiscount", -507.5), comp("fee", "cleaningFee", 50)] } },
    currency: "USD", allowedCurrencies: ["USD"], policy: readDirectPolicyForListing({}, 628372).policy, taxPolicy: TAX_POLICIES["mx-iva16-ish5-v1"] });
  assert.equal(fp.ok, true);
  const intent = { id: await F.newIntent(db.app, stay) };
  const r = await applyEvent(db.app, intent.id, { type: "PRICE_CONFIRMED", id: `price:${intent.id}`, price: fp.price }, { now: F.at(1), actor: "guest" });
  F.ok(r);
  const row = (await db.owner.query("SELECT standard_total_minor::int s, eligible_minor::int e, discount_minor::int d, final_total_minor::int f, policy_version pv, rate_bps rb, price_snapshot ps FROM booking.intents WHERE id = $1", [intent.id])).rows[0];
  assert.deepEqual([row.s, row.e, row.d, row.pv, row.rb], [154100, 154100, 23115, "direct-v2", 1500]);
  assert.equal(row.f, fp.price.finalTotalMinor);
  assert.deepEqual([row.ps.markupBps, row.ps.markupMinor, row.ps.pmsTotalMinor, row.ps.preTaxTotalMinor, row.ps.feesInDiscountMinor, row.ps.discountFees], [2000, 24850, 129250, 130985, 5000, true]);
  assert.equal(r.intent.price.markupBps, 2000);
});
