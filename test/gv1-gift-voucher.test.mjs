// GV1: the $50 gift voucher sign-up (POST /api/gift/signup). Faked database and mail exchange only; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { readFileSync } from "node:fs";
import { createGiftSignupHandler, validateSignup, giftGate, voucherMessage, newCode, CODE_RE, CODE_ALPHABET, LIMITS, MAX_BODY_BYTES, VOUCHER } from "../lib/gift-voucher.js";

const ORIGIN = "https://guest.example.invalid";
const ENV = Object.freeze({ BOOKING_DATABASE_URL: "postgres://u:p@db.example.invalid/x", BOOKING_DATABASE_CA_PEM: "pem", MV_RATE_LIMIT_SALT: "s".repeat(40),
  BOOKING_UI_ORIGINS: ORIGIN, MV_GIFT_SIGNUP: "enabled", MV_HOST_INTEREST_RESEND_KEY: "re_test_key_12345", MV_GIFT_FROM: "hola@mail.example.invalid", MV_GIFT_REPLY_TO: "owner@example.invalid" });
const GOOD = { name: "Ana Guest", email: "Ana@Example.invalid" };
const J = { origin: ORIGIN, "content-type": "application/json" };
const call = (h, { method = "POST", url = "/api/gift/signup", headers = J, body = JSON.stringify(GOOD) } = {}) => {
  const req = Readable.from(body ? [Buffer.from(body)] : []); req.method = method; req.url = url; req.headers = headers;
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } };
  return h(req, res).then(() => res);
};
function fake({ allow = () => true, mail = 200, issued = "HOLA-ABCD-EF23", collide = 0, failIssue = false } = {}) {
  const seen = { sql: [], mail: [] }; let collisions = collide;
  const pool = { query: async (sql, params) => { seen.sql.push([sql, params]);
    if (/rate_limit_hit/.test(sql)) return { rows: [{ ok: allow(params[0].split(":")[0]) }] };
    if (/gift_voucher_issue/.test(sql)) {
      if (failIssue) throw new Error("db");
      if (collisions > 0) { collisions -= 1; throw Object.assign(new Error("dup"), { code: "23505" }); }
      return { rows: [{ code: issued }] };
    }
    return { rows: [] }; } };
  return { seen, deps: { createPool: () => pool, loadPoolLib: async () => ({}), log: () => {}, newCode: () => "HOLA-WXYZ-2345",
    fetch: async (url, init) => { seen.mail.push([url, init]); if (mail === "throw") throw new Error("net"); return { status: mail }; } } };
}
const withEnv = async (fn) => { const old = process.env.BOOKING_UI_ORIGINS; process.env.BOOKING_UI_ORIGINS = ORIGIN; try { return await fn(); } finally { if (old === undefined) delete process.env.BOOKING_UI_ORIGINS; else process.env.BOOKING_UI_ORIGINS = old; } };

test("rules are the owner's (revised 2026-12-05): USD 50, booked from 2026-12-05, stay starts by 2027-12-31, 2 nights", () => {
  assert.deepEqual({ ...VOUCHER }, { amountMinor: 5000, currency: "USD", bookFrom: "2026-12-05", bookUntil: "2027-12-31", checkinUntil: "2027-12-31", minNights: 2 });
});

test("codes: HOLA-XXXX-XXXX from an unambiguous alphabet", () => {
  for (let i = 0; i < 200; i += 1) assert.match(newCode(), CODE_RE);
  assert.ok(!/[01IO]/.test(CODE_ALPHABET));
  assert.equal(newCode(() => 0), "HOLA-AAAA-AAAA");
  for (const bad of ["HOLA-ABCD-EF0O", "hola-abcd-efgh", "HOLA-ABCDE-FGH", "XHOLA-ABCD-EFGH"]) assert.doesNotMatch(bad, CODE_RE);
});

test("validation: email required and lower-cased; name optional; the trap field is noticed; unknown fields refused", () => {
  assert.deepEqual(validateSignup(GOOD), { ok: true, trap: false, value: { name: "Ana Guest", email: "ana@example.invalid", lang: "en" } });
  assert.deepEqual(validateSignup({ email: "a@b.co", name: "" }).value, { name: null, email: "a@b.co", lang: "en" });
  assert.equal(validateSignup({ ...GOOD, lang: "es" }).value.lang, "es");   // ES3
  assert.equal(validateSignup({ ...GOOD, lang: "fr" }).ok, false);
  assert.equal(validateSignup({ ...GOOD, website: "x" }).trap, true);
  for (const bad of [null, [], { ...GOOD, extra: 1 }, { name: "x" }, { email: "nope" }, { ...GOOD, name: "x".repeat(121) }, { email: `${"x".repeat(250)}@b.co` }])
    assert.equal(validateSignup(bad).ok, false, JSON.stringify(bad).slice(0, 60));
});

test("gate: off unless enabled with database, salt, a key and both addresses; a dedicated key wins over the host-interest key", () => {
  assert.equal(giftGate(ENV).ok, true);
  for (const k of ["MV_GIFT_SIGNUP", "BOOKING_DATABASE_URL", "MV_RATE_LIMIT_SALT", "MV_HOST_INTEREST_RESEND_KEY", "MV_GIFT_FROM", "MV_GIFT_REPLY_TO"]) {
    const e = { ...ENV }; delete e[k]; assert.equal(giftGate(e).ok, false, k);
  }
  assert.equal(giftGate({ ...ENV, MV_GIFT_SIGNUP: "on" }).ok, false);
  assert.equal(giftGate({ ...ENV, MV_GIFT_RESEND_KEY: "re_dedicated_key_999" }).config.key, "re_dedicated_key_999");
});

test("happy path: limits incl. per recipient, one issue call with a fresh code, the voucher email, reply { ok: true }", () => withEnv(async () => {
  const f = fake();
  const r = await call(createGiftSignupHandler({ env: ENV, deps: f.deps }));
  assert.deepEqual([r.statusCode, r.body, r.headers["access-control-allow-origin"], r.headers["cache-control"]], [200, { ok: true }, ORIGIN, "no-store"]);
  assert.deepEqual(f.seen.sql.map(([s, p]) => (/rate_limit_hit/.test(s) ? p[0].split(":")[0] : s)), ["gift_shared", "gift_to", "gift_all", "SELECT code FROM booking.gift_voucher_issue($1, $2, $3)"]);
  assert.deepEqual(f.seen.sql[3][1], ["ana@example.invalid", "Ana Guest", "HOLA-WXYZ-2345"]);
  assert.equal(f.seen.mail.length, 1);
  const m = JSON.parse(f.seen.mail[0][1].body);
  assert.deepEqual([m.to, m.reply_to, m.subject], [["ana@example.invalid"], "owner@example.invalid", "Your $50 MiCasaDirect gift voucher"]);
  assert.ok(m.text.includes("HOLA-ABCD-EF23") && m.html.includes("HOLA-ABCD-EF23"), "the code returned by the database is the one sent");
  assert.ok(!m.text.includes("Ana Guest") && !m.html.includes("Ana Guest"), "nothing the visitor typed is put into the email");
  assert.deepEqual([LIMITS.perRecipient, MAX_BODY_BYTES], [[86400, 3], 2048]);
}));

test("a returning address gets the same reply (no enumeration); a code collision retries; repeated collisions are an outage", () => withEnv(async () => {
  const f1 = fake({ collide: 2 });
  assert.equal((await call(createGiftSignupHandler({ env: ENV, deps: f1.deps }))).statusCode, 200);
  assert.equal(f1.seen.sql.filter(([s]) => /gift_voucher_issue/.test(s)).length, 3);
  const f2 = fake({ collide: 3 });
  assert.equal((await call(createGiftSignupHandler({ env: ENV, deps: f2.deps }))).statusCode, 503);
  assert.equal(f2.seen.mail.length, 0);
}));

test("refusals: origin, method, query, content type, size, fields, trap, rate limits, disabled", () => withEnv(async () => {
  const h = (o = {}) => createGiftSignupHandler({ env: ENV, deps: fake(o).deps });
  assert.equal((await call(h(), { headers: { ...J, origin: "https://evil.example" } })).statusCode, 403);
  assert.equal((await call(h(), { method: "GET", body: "" })).statusCode, 405);
  assert.equal((await call(h(), { url: "/api/gift/signup?x=1" })).statusCode, 400);
  assert.equal((await call(h(), { headers: { ...J, "content-type": "text/plain" } })).statusCode, 415);
  assert.equal((await call(h(), { body: JSON.stringify({ email: "a@b.co", name: "x".repeat(3000) }) })).statusCode, 413);
  assert.equal((await call(h(), { body: JSON.stringify({ email: "nope" }) })).statusCode, 400);
  const t = fake();
  assert.deepEqual([(await call(createGiftSignupHandler({ env: ENV, deps: t.deps }), { body: JSON.stringify({ ...GOOD, website: "spam" }) })).statusCode, t.seen.sql.length, t.seen.mail.length], [200, 0, 0]);
  for (const scope of ["gift_shared", "gift_to", "gift_all"]) {
    const f = fake({ allow: (s) => s !== scope });
    const r = await call(createGiftSignupHandler({ env: ENV, deps: f.deps }));
    assert.deepEqual([r.statusCode, f.seen.sql.some(([s]) => /gift_voucher_issue/.test(s))], [429, false], scope);
  }
  assert.equal((await call(createGiftSignupHandler({ env: { ...ENV, MV_GIFT_SIGNUP: "" }, deps: fake().deps }))).statusCode, 404);
}));

test("mail failures are reported (the guest must know to try again); the database error is an outage", () => withEnv(async () => {
  for (const mail of [500, "throw"]) assert.equal((await call(createGiftSignupHandler({ env: ENV, deps: fake({ mail }).deps }))).statusCode, 502);
  assert.equal((await call(createGiftSignupHandler({ env: ENV, deps: fake({ failIssue: true }).deps }))).statusCode, 503);
}));

test("voucherMessage refuses a malformed code", () => {
  assert.throws(() => voucherMessage("a@b.co", "<script>", { from: "x@y.co", replyTo: "z@y.co" }));
});

test("migration 0039: new table + one function; runtime gets EXECUTE only; row security on; rules pinned by CHECKs; down drops both", () => {
  const up = readFileSync(new URL("../db/migrations/0039_gift_vouchers.up.sql", import.meta.url), "utf8");
  const down = readFileSync(new URL("../db/migrations/0039_gift_vouchers.down.sql", import.meta.url), "utf8");
  assert.match(up, /CREATE TABLE booking\.gift_voucher \(/);
  assert.match(up, /ENABLE ROW LEVEL SECURITY/);
  assert.match(up, /REVOKE ALL ON booking\.gift_voucher FROM PUBLIC/);
  assert.match(up, /GRANT EXECUTE ON FUNCTION booking\.gift_voucher_issue\(text, text, text\) TO mv_booking_app;/);
  assert.doesNotMatch(up, /GRANT (INSERT|UPDATE|DELETE|SELECT)[^;]*mv_booking_app/);
  assert.doesNotMatch(up, /ALTER TABLE booking\.(?!gift_voucher)/, "nothing existing is altered");
  for (const pin of ["amount_minor = 5000", "currency = 'USD'", "book_from = DATE '2026-12-05'", "book_until = DATE '2027-12-31'", "checkin_until = DATE '2027-12-31'", "min_nights = 2", "UNIQUE (email)", "UNIQUE (code)"])
    assert.ok(up.includes(pin), pin);
  assert.match(down, /DROP FUNCTION booking\.gift_voucher_issue\(text, text, text\);/);
  assert.match(down, /DROP TABLE booking\.gift_voucher;/);
});
