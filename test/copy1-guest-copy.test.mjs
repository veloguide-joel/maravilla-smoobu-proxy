// COPY1: live guest e-mails carry a hidden copy (bcc) to the owners' inbox; TEST sends never do.
import test from "node:test";
import assert from "node:assert/strict";
import { GUEST_EMAIL_COPY, guestCopy, isLiveDeployment } from "../lib/notify/guest-copy.js";
import { confirmationMessage } from "../lib/host-interest.js";
import { giftGate } from "../lib/gift-voucher.js";

test("guestCopy: bcc only for a live send", () => {
  assert.equal(GUEST_EMAIL_COPY, "info@maravillanayarit.com");
  assert.deepEqual(guestCopy(true), { bcc: ["info@maravillanayarit.com"] });
  assert.deepEqual(guestCopy(false), {});
  assert.deepEqual(guestCopy("yes"), {});
  assert.equal(isLiveDeployment({ VERCEL_ENV: "production" }), true);
  assert.equal(isLiveDeployment({ VERCEL_ENV: "preview" }), false);
  assert.equal(isLiveDeployment(undefined), false);
});

test("host-interest confirmation: bcc on live, none on test", () => {
  const cfg = { from: "hola@mail.micasadirect.com", to: "info@micasadirect.com" };
  assert.deepEqual(confirmationMessage("a@example.com", cfg, true).bcc, ["info@maravillanayarit.com"]);
  assert.equal("bcc" in confirmationMessage("a@example.com", cfg), false);
});

test("gift gate: live only on the production deployment", () => {
  const base = { MV_GIFT_SIGNUP: "enabled", BOOKING_DATABASE_URL: "postgres://x", BOOKING_DATABASE_CA_PEM: "pem", MV_RATE_LIMIT_SALT: "s".repeat(40),
    MV_HOST_INTEREST_RESEND_KEY: "re_" + "a".repeat(30), MV_GIFT_FROM: "hola@mail.micasadirect.com", MV_GIFT_REPLY_TO: "info@maravillanayarit.com" };
  const g1 = giftGate({ ...base, VERCEL_ENV: "production" });
  const g2 = giftGate({ ...base, VERCEL_ENV: "preview" });
  if (g1.ok) { assert.equal(g1.config.live, true); assert.equal(g2.config.live, false); }
});
