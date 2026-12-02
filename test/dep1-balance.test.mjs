// DEP1 stage 2: balance e-mails and the provider calls of the balance step (fake fetch / Hostaway; no network).
import test from "node:test";
import assert from "node:assert/strict";
import { renderBalanceEmail } from "../lib/checkout/balance-copy.js";
import { createBalanceWiring, balanceTitle } from "../scripts/balance-wiring.mjs";

const ID = "11111111-2222-4333-8444-555555555555";
const ROW = { intentId: ID, ref: "MV-ABCDEF12", listingId: 628375, from: "2027-04-10", to: "2027-04-14", dueOn: "2027-01-10", amountMinor: 50000,
  reservationId: "71234567", email: "guest@example.invalid", firstName: "Ana", recipientOk: true, linkSessionId: null };
const CLAIM = { amountMinor: 50000, depositPi: "pi_dep1", idempotencyKey: `bal:${ID}:1` };

test("e-mails: receipt / failure / reminder / owner; invalid facts refused", () => {
  const r = renderBalanceEmail("receipt", { ...ROW, home: "Cuatro Estaciones - Unit #1" });
  assert.equal(r.ok, true); assert.match(r.text, /We received the balance of \$500\.00 USD/); assert.match(r.text, /paid in full/);
  const f = renderBalanceEmail("failure", ROW);
  assert.match(f.subject, /Action needed/); assert.match(f.text, /did not go through/); assert.match(f.text, /manage\.html#MV-ABCDEF12/);
  assert.match(renderBalanceEmail("reminder", ROW).text, /still unpaid/);
  assert.match(renderBalanceEmail("owner", ROW).text, /Nothing has been cancelled/);
  assert.equal(renderBalanceEmail("receipt", { ...ROW, ref: "x" }).code, "REF_INVALID");
  assert.equal(renderBalanceEmail("receipt", { ...ROW, amountMinor: 10 }).code, "AMOUNT_INVALID");
  assert.equal(renderBalanceEmail("spam", ROW).code, "KIND_INVALID");
});

function stripeFake(createReply) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, method: init.method, idem: init.headers["Idempotency-Key"] || null, body: init.body || null });
    if (url.endsWith("/v1/payment_intents/pi_dep1")) return { status: 200, json: async () => ({ object: "payment_intent", id: "pi_dep1", livemode: false, metadata: { mv_intent_id: ID }, customer: "cus_1", payment_method: "pm_1" }) };
    if (url.endsWith("/v1/payment_intents")) return createReply();
    return { status: 404, json: async () => ({}) };
  };
  return { calls, fetch };
}
const wiring = (fetch) => createBalanceWiring({ mode: "test", stripeKey: "sk_test_abc123", resendKey: null, hostawaySend: async () => ({}), fetch });

test("charge: off-session with the saved card and the ONE idempotency key; paid / declined / no answer", async () => {
  const ok = stripeFake(() => ({ status: 200, json: async () => ({ object: "payment_intent", id: "pi_bal1", livemode: false, currency: "usd", status: "succeeded", amount_received: 50000,
    metadata: { mv_intent_id: ID }, latest_charge: { id: "ch_3abc" } }) }));
  assert.deepEqual(await wiring(ok.fetch).chargeBalance(ROW, CLAIM), { outcome: "paid", pi: "pi_bal1", chargeRef: "ch_3abc", amountMinor: 50000 });
  const post = ok.calls.find((c) => c.method === "POST");
  assert.equal(post.idem, `bal:${ID}:1`);
  const p = new URLSearchParams(post.body);
  assert.deepEqual([p.get("amount"), p.get("customer"), p.get("payment_method"), p.get("off_session"), p.get("confirm"), p.get("metadata[mv_balance]")], ["50000", "cus_1", "pm_1", "true", "true", "1"]);
  const declined = stripeFake(() => ({ status: 402, json: async () => ({ error: { code: "card_declined", payment_intent: { id: "pi_bal2" } } }) }));
  assert.deepEqual(await wiring(declined.fetch).chargeBalance(ROW, CLAIM), { outcome: "failed", code: "CARD_DECLINED", pi: "pi_bal2" });
  const down = stripeFake(() => ({ status: 503, json: async () => ({}) }));
  assert.equal((await wiring(down.fetch).chargeBalance(ROW, CLAIM)).outcome, "unknown");
  assert.equal((await wiring(ok.fetch).chargeBalance(ROW, { ...CLAIM, idempotencyKey: "bal:other:1" })).outcome, "unknown", "a key not bound to this booking is never sent");
  assert.throws(() => createBalanceWiring({ mode: "live", stripeKey: "sk_test_abc123", hostawaySend: async () => ({}) }), /CREDENTIAL_INVALID/);
});

test("Hostaway: listed first; created once with the balance title; an existing record is reused", async () => {
  const sent = [];
  let charges = [];
  const hostawaySend = async (req) => {
    sent.push([req.method, req.path]);
    if (req.method === "GET") return { httpStatus: 200, json: { status: "success", result: charges } };
    charges = [{ id: 9001, title: req.body.title, amount: req.body.amount }];
    return { httpStatus: 201, json: { status: "success", result: { id: 9001 } } };
  };
  const w = createBalanceWiring({ mode: "test", stripeKey: "sk_test_abc123", hostawaySend, fetch: async () => ({ status: 500 }) });
  assert.deepEqual(await w.recordInHostaway(ROW), { id: "9001" });
  assert.equal(charges[0].title, balanceTitle(ID)); assert.equal(charges[0].amount, 500);
  assert.deepEqual(await w.recordInHostaway(ROW), { id: "9001" });
  assert.deepEqual(sent, [["GET", "/v1/guestPayments/charges"], ["POST", "/v1/guestPayments/charges/71234567"], ["GET", "/v1/guestPayments/charges"]]);
});

import { viewOf } from "../public/manage.js";
test("Manage booking: deposit bookings show the total for the stay, the deposit and the balance state; Pay the balance only when due", () => {
  const base = { ref: "MV-ABCDEF12", stage: "complete", from: "2027-04-10", to: "2027-04-14", guests: 2, listingId: 1,
    price: { currency: "USD", totalMinor: 100001, lines: [] }, payPlan: { plan: "deposit", paidNowMinor: 50001, balanceMinor: 50000, balanceDueOn: "2027-01-10" } };
  const sched = viewOf({ ...base, balance: { status: "scheduled", amountMinor: 50000, dueOn: "2027-01-10" } }, "Casa");
  assert.match(sched.total, /^Total for your stay: \$1,000\.01/); assert.match(sched.balance, /will be charged to the same card on Sunday, January 10, 2027/);
  assert.equal(sched.canPayBalance, false);
  const due = viewOf({ ...base, balance: { status: "due", amountMinor: 50000, dueOn: "2027-01-10" } }, "Casa");
  assert.match(due.balance, /is due/); assert.equal(due.canPayBalance, true);
  assert.match(viewOf({ ...base, balance: { status: "paid", amountMinor: 50000, dueOn: "2027-01-10" } }, "Casa").balance, /paid in full/);
  const full = viewOf({ ...base, payPlan: undefined }, "Casa");
  assert.match(full.total, /^Total paid:/); assert.equal(full.balance, null); assert.equal(full.canPayBalance, false);
});

import { validateGuest } from "../lib/booking-db/repo.js";
import { detailsProblem } from "../public/checkout-test.js";
test("NAME1: the checkout refuses names / e-mails the Hostaway reservation step would refuse (no paid booking can stall on them)", () => {
  const ok = { firstName: "José-María", lastName: "O'Neil Núñez", email: "ana.prueba+1@example.com" };
  assert.equal(validateGuest(ok), null);
  assert.equal(detailsProblem({ ...ok, accepted: true }), null);
  for (const [k, v] of [["firstName", "Ana2"], ["lastName", "Prueba 2"], ["firstName", "J&K"], ["lastName", "😀"], ["email", "ñ@example.com"]]) {
    assert.notEqual(validateGuest({ ...ok, [k]: v }), null, `${k}=${v}`);
    assert.notEqual(detailsProblem({ ...ok, [k]: v, accepted: true }), null, `${k}=${v}`);
  }
});
