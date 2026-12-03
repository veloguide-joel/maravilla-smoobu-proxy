// DEP1 (owner decision 2026-12-02): 50% at checkout, balance 90 days before arrival. Pure tests.
import test from "node:test";
import assert from "node:assert/strict";
import { planChargeMinor, planBalanceMinor, balanceDueOn, daysUntil, depositEligible, planOffer, chargeNowMinor, planOf } from "../lib/checkout/pay-plan.js";
import { createIntent, transition, DEFAULT_CONFIG, captureKey } from "../lib/checkout/intent-state.js";

test("arithmetic: half rounded UP now, the rest later; full = the total; anything else null", () => {
  assert.equal(planChargeMinor(16940, "deposit"), 8470);
  assert.equal(planChargeMinor(16941, "deposit"), 8471);
  assert.equal(planBalanceMinor(16941, "deposit"), 8470);
  assert.equal(planChargeMinor(16941, "full"), 16941);
  assert.equal(planBalanceMinor(16941, "full"), 0);
  for (const bad of [0, -1, 1.5, null, "100"]) assert.equal(planChargeMinor(bad, "deposit"), null);
  assert.equal(planChargeMinor(100, "half"), null);
});

test("balance date is 90 days before arrival (calendar days, leap years)", () => {
  assert.equal(balanceDueOn("2027-03-03"), "2026-12-03");
  assert.equal(balanceDueOn("2028-05-29"), "2028-02-29");
  assert.equal(balanceDueOn("2027-02-30"), null);
  assert.equal(daysUntil("2026-12-02", "2027-03-02"), 90);
});

test("eligibility: arrival MORE than 90 days away (the balance date is in the future), both parts >= US$0.50", () => {
  const today = "2026-12-02";
  assert.equal(depositEligible({ today, arrival: "2027-03-02", totalMinor: 50000 }), false);   // exactly 90: balance would be due today
  assert.equal(depositEligible({ today, arrival: "2027-03-03", totalMinor: 50000 }), true);    // 91
  assert.equal(depositEligible({ today, arrival: "2026-12-20", totalMinor: 50000 }), false);
  assert.equal(depositEligible({ today, arrival: "2027-06-01", totalMinor: 99 }), false);      // 50 + 49
  assert.equal(depositEligible({ today, arrival: "2027-06-01", totalMinor: 100 }), true);
  assert.equal(depositEligible({ today: "bad", arrival: "2027-06-01", totalMinor: 100 }), false);
});

test("offer: what the page shows", () => {
  assert.deepEqual(planOffer({ today: "2026-12-02", arrival: "2027-03-03", totalMinor: 16941 }),
    { depositAvailable: true, full: { nowMinor: 16941 }, deposit: { nowMinor: 8471, balanceMinor: 8470, balanceDueOn: "2026-12-03" } });
  assert.deepEqual(planOffer({ today: "2026-12-02", arrival: "2027-01-03", totalMinor: 16941 }), { depositAvailable: false, full: { nowMinor: 16941 }, deposit: null });
});

// ---- state machine ----
const T0 = Date.UTC(2026, 11, 2, 18, 0, 0);
const PRICE = { listingId: 628375, from: "2027-04-10", to: "2027-04-14", guests: 2, currency: "USD", finalTotalMinor: 100001, quoteHash: "h", lines: [] };
function priced(plan) {
  let i = createIntent({ id: "11111111-1111-4111-8111-111111111111", ref: "MV-ABCDEF", listingId: 628375, from: "2027-04-10", to: "2027-04-14", guests: 2, now: T0 });
  i = transition(i, { type: "PRICE_CONFIRMED", price: PRICE }, { now: T0 }).intent;
  const r = transition(i, plan === undefined ? { type: "DETAILS_COLLECTED" } : { type: "DETAILS_COLLECTED", payPlan: plan }, { now: T0 + 1000 });
  return r;
}
function authorized(plan, amountMinor) {
  let i = priced(plan).intent;
  i = transition(i, { type: "CHECKOUT_PREPARED", sessionId: "cs_test_x" }, { now: T0 + 2000 }).intent;
  return transition(i, { type: "PAYMENT_AUTHORIZED", id: "evt_1", paymentIntentId: "pi_1", sessionId: "cs_test_x", amountMinor, currency: "usd", livemode: false,
    authorizationCreatedAt: T0 + 3000, captureBefore: T0 + 7 * 86400000 }, { now: T0 + 4000 });
}

test("DETAILS_COLLECTED: no plan = full (unchanged); deposit accepted; anything else refused", () => {
  assert.equal(priced(undefined).intent.payPlan, "full");
  assert.equal(priced("full").intent.payPlan, "full");
  assert.equal(priced("deposit").intent.payPlan, "deposit");
  assert.equal(priced("half").error, "INVALID_PAY_PLAN");
  assert.equal(planOf(priced("deposit").intent), "deposit");
  assert.equal(chargeNowMinor(priced("deposit").intent), 50001);
});

test("authorization must be the PLAN amount: deposit 50001 accepted; the full total on a deposit intent escalates (void)", () => {
  const ok = authorized("deposit", 50001);
  assert.equal(ok.ok, true); assert.equal(ok.intent.status, "payment_authorized");
  const wrong = authorized("deposit", 100001);
  assert.equal(wrong.intent.status, "reconciliation_required"); assert.equal(wrong.intent.reasonCode, "AUTHORIZATION_AMOUNT_MISMATCH");
  assert.equal(authorized("full", 100001).intent.status, "payment_authorized");
  assert.equal(authorized("full", 50001).intent.status, "reconciliation_required");
});

test("deposit: the reservation must carry the FULL total; the capture is the deposit", () => {
  let i = authorized("deposit", 50001).intent;
  i = transition(i, { type: "RESERVATION_STARTED", workerId: "w", recheck: { bookable: true, priceSame: true } }, { now: T0 + 5000 }).intent;
  i = transition(i, { type: "RESERVATION_DISPATCHED", workerId: "w" }, { now: T0 + 6000 }).intent;
  assert.equal(i.status, "reservation_pending");
  const half = transition(i, { type: "RESERVATION_SUCCEEDED", reservation: { reservationId: "9001", listingId: 628375, from: "2027-04-10", to: "2027-04-14", totalMinor: 50001, currency: "USD" } }, { now: T0 + 7000 });
  assert.notEqual(half.intent.status, "reservation_confirmed");
  const r = transition(i, { type: "RESERVATION_SUCCEEDED", reservation: { reservationId: "9001", listingId: 628375, from: "2027-04-10", to: "2027-04-14", totalMinor: 100001, currency: "USD" } }, { now: T0 + 7000 });
  assert.equal(r.intent.status, "reservation_confirmed");
  const cap = r.effects.find((e) => e.type === "stripe.capture_payment_intent");
  assert.equal(cap.amountMinor, 50001);
  assert.equal(cap.idempotencyKey, captureKey(i.id, "pi_1", 1));
  const c = transition(r.intent, { type: "CAPTURE_SUCCEEDED", amountMinor: 50001, currency: "USD" }, { now: T0 + 8000 });
  assert.equal(c.intent.status, "payment_captured"); assert.equal(c.intent.payment.capturedMinor, 50001);
  assert.equal(c.effects[0].amountMinor, 50001);
  assert.equal(transition(r.intent, { type: "CAPTURE_SUCCEEDED", amountMinor: 100001, currency: "USD" }, { now: T0 + 8000 }).intent.status, "reconciliation_required");
});

test("default config unchanged", () => { assert.equal(DEFAULT_CONFIG.expectedLivemode, false); });

// ---- confirmation e-mail (bcc-v3) ----
import { renderBookingConfirmationV3, renderBookingConfirmationV2 } from "../lib/checkout/booking-confirmation-copy.js";
const F7 = { ref: "MV-ABCDEF", checkIn: "2027-04-10", checkOut: "2027-04-14", nights: 4, guests: 2, totalMinor: 100001, currency: "USD" };
const DEP = { ...F7, paidNowMinor: 50001, balanceMinor: 50000, balanceDueOn: "2027-01-10" };
test("e-mail: a deposit booking states the total, the deposit paid today and the balance date (en + es); a full booking is unchanged", () => {
  const en = renderBookingConfirmationV3({ template: "booking_confirmed", locale: "en", facts: DEP, home: "Casa Victoria - Villa A" });
  assert.equal(en.ok, true);
  assert.match(en.copy.text, /Total for your stay: \$1,000\.01 USD \(taxes included\)/);
  assert.match(en.copy.text, /Payment received today: \$500\.01 USD \(50% deposit\)/);
  assert.match(en.copy.text, /Balance: \$500\.00 USD, charged automatically to the same card on Sunday, January 10, 2027\. We will send you a receipt\./);
  const es = renderBookingConfirmationV3({ template: "booking_confirmed", locale: "es", facts: DEP, home: "Casa Victoria - Villa A" });
  assert.match(es.copy.text, /Pago recibido hoy: \$500\.01 USD \(depósito del 50%\)/);
  const full = renderBookingConfirmationV3({ template: "booking_confirmed", locale: "en", facts: F7, home: "Casa Victoria - Villa A" });
  assert.match(full.copy.text, /Payment received: \$1,000\.01 USD \(taxes included\)/);
  assert.doesNotMatch(full.copy.text, /deposit|Balance/);
  // an inconsistent split is refused, and the older contracts never render deposit facts
  assert.equal(renderBookingConfirmationV3({ template: "booking_confirmed", locale: "en", facts: { ...DEP, paidNowMinor: 50000, balanceMinor: 50001 }, home: "X" }).code, "AMOUNT_INVALID");
  assert.equal(renderBookingConfirmationV3({ template: "booking_confirmed", locale: "en", facts: { ...DEP, balanceDueOn: "2027-01-11" }, home: "X" }).code, "DATE_INVALID");
  assert.equal(renderBookingConfirmationV2({ template: "booking_confirmed", locale: "en", facts: DEP }).code, "FACTS_SHAPE");
});
