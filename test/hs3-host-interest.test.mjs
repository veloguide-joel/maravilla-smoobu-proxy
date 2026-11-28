// HS3: the owner interest list (POST /api/hosts/interest). Faked database and mail exchange only; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { readFileSync } from "node:fs";
import { createHostInterestHandler, validateInterest, hostInterestGate, noticeMessage, confirmationMessage, CONFIRMATION_TEXT, LIMITS, MAX_BODY_BYTES } from "../lib/host-interest.js";

const ORIGIN = "https://guest.example.invalid";
const ENV = Object.freeze({ BOOKING_DATABASE_URL: "postgres://u:p@db.example.invalid/x", BOOKING_DATABASE_CA_PEM: "pem", MV_RATE_LIMIT_SALT: "s".repeat(40), BOOKING_UI_ORIGINS: ORIGIN });
const NOTICE = Object.freeze({ MV_HOST_INTEREST_RESEND_KEY: "re_test_key_12345", MV_HOST_INTEREST_FROM: "hosts@mail.example.invalid", MV_HOST_INTEREST_TO: "owner@example.invalid" });
const GOOD = { name: "Ana Host", email: "ana@example.invalid", where: "Bucerías", homes: "2-4", airbnb: "https://www.airbnb.com/rooms/123" };
const J = { origin: ORIGIN, "content-type": "application/json" };
const call = (h, { method = "POST", url = "/api/hosts/interest", headers = J, body = JSON.stringify(GOOD) } = {}) => {
  const req = Readable.from(body ? [Buffer.from(body)] : []); req.method = method; req.url = url; req.headers = headers;
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } };
  return h(req, res).then(() => res);
};
function fake({ allow = () => true, mail = 200, failAdd = false } = {}) {
  const seen = { sql: [], mail: [] };
  const pool = { query: async (sql, params) => { seen.sql.push([sql, params]);
    if (/rate_limit_hit/.test(sql)) return { rows: [{ ok: allow(params[0].split(":")[0]) }] };
    if (/host_interest_add/.test(sql)) { if (failAdd) throw new Error("db"); return { rows: [{ id: "id-1" }] }; }
    return { rows: [{ ok: true }] }; } };
  return { seen, deps: { createPool: () => pool, loadPoolLib: async () => ({}), log: () => {},
    fetch: async (url, init) => { seen.mail.push([url, init]); if (mail === "throw") throw new Error("net"); return { status: mail }; } } };
}
const withEnv = async (fn) => { const old = process.env.BOOKING_UI_ORIGINS; process.env.BOOKING_UI_ORIGINS = ORIGIN; try { return await fn(); } finally { if (old === undefined) delete process.env.BOOKING_UI_ORIGINS; else process.env.BOOKING_UI_ORIGINS = old; } };

test("validation: known fields only, bounded and shaped; optional fields may be empty; the trap field is noticed", () => {
  assert.deepEqual(validateInterest(GOOD), { ok: true, trap: false, value: GOOD });
  assert.deepEqual(validateInterest({ name: " Ana ", email: "a@b.co", homes: "1", where: "", airbnb: "" }).value, { name: "Ana", email: "a@b.co", where: null, homes: "1", airbnb: null });
  assert.equal(validateInterest({ ...GOOD, website: "http://spam" }).trap, true);
  for (const bad of [null, [], { ...GOOD, extra: 1 }, { ...GOOD, name: "" }, { ...GOOD, name: "x".repeat(121) }, { ...GOOD, email: "nope" }, { ...GOOD, homes: "9" }, { ...GOOD, homes: 1 },
    { ...GOOD, airbnb: "http://insecure.example/x" }, { ...GOOD, airbnb: "javascript:alert(1)" }, { ...GOOD, where: "x".repeat(201) }, { ...GOOD, email: `${"x".repeat(250)}@b.co` }])
    assert.equal(validateInterest(bad).ok, false, JSON.stringify(bad).slice(0, 60));
  assert.equal(validateInterest({ ...GOOD, name: "A\u0000\nB" }).value.name, "A B", "control characters never reach the database or the notice");
});

test("gate: database + salt required; the notice needs all three settings and a well-formed key, else it is simply off", () => {
  assert.equal(hostInterestGate({}).ok, false); assert.equal(hostInterestGate({ ...ENV, MV_RATE_LIMIT_SALT: "short" }).ok, false);
  assert.equal(hostInterestGate(ENV).config.notice, null);
  assert.deepEqual(hostInterestGate({ ...ENV, ...NOTICE }).config.notice, { key: NOTICE.MV_HOST_INTEREST_RESEND_KEY, from: NOTICE.MV_HOST_INTEREST_FROM, to: NOTICE.MV_HOST_INTEREST_TO });
  assert.equal(hostInterestGate({ ...ENV, ...NOTICE, MV_HOST_INTEREST_TO: "" }).config.notice, null);
  assert.equal(hostInterestGate({ ...ENV, ...NOTICE, MV_HOST_INTEREST_RESEND_KEY: "not-a-key" }).config.notice, null);
});

test("happy path without notice settings: limits, one parameterised insert, reply { ok: true }, no mail", () => withEnv(async () => {
  const f = fake();
  const r = await call(createHostInterestHandler({ env: ENV, deps: f.deps }));
  assert.deepEqual([r.statusCode, r.body, r.headers["access-control-allow-origin"], r.headers["cache-control"]], [200, { ok: true }, ORIGIN, "no-store"]);
  assert.deepEqual(f.seen.sql.map(([s, p]) => (/rate_limit_hit/.test(s) ? p[0].split(":")[0] : s)), ["hosts_shared", "hosts_all", "SELECT booking.host_interest_add($1, $2, $3, $4, $5) AS id"]);
  assert.deepEqual(f.seen.sql[2][1], ["Ana Host", "ana@example.invalid", "Bucerías", "2-4", "https://www.airbnb.com/rooms/123"]);
  assert.equal(f.seen.mail.length, 0);
  assert.deepEqual([LIMITS.perAddress, MAX_BODY_BYTES], [[3600, 5], 4096]);
}));

test("notice: sent to the configured owner address with the visitor as reply-to, then marked; a mail failure never fails the sign-up", () => withEnv(async () => {
  const f = fake();
  const r = await call(createHostInterestHandler({ env: { ...ENV, ...NOTICE }, deps: f.deps }));
  assert.equal(r.statusCode, 200);
  const [url, init] = f.seen.mail[0]; const m = JSON.parse(init.body);
  assert.deepEqual([url, init.headers.Authorization, m.to, m.reply_to, m.from, m.subject], ["https://api.resend.com/emails", `Bearer ${NOTICE.MV_HOST_INTEREST_RESEND_KEY}`, ["owner@example.invalid"],
    "ana@example.invalid", "MiCasaDirect <hosts@mail.example.invalid>", "New host interest sign-up"]);
  assert.ok(m.text.includes("Name: Ana Host") && m.text.includes("Homes to list: 2-4"));
  assert.match(f.seen.sql.at(-1)[0], /host_interest_notified/);
  for (const mail of [500, "throw"]) {
    const g = fake({ mail });
    const x = await call(createHostInterestHandler({ env: { ...ENV, ...NOTICE }, deps: g.deps }));
    assert.deepEqual([x.statusCode, x.body, g.seen.sql.some(([s]) => /host_interest_notified/.test(s))], [200, { ok: true }, false], String(mail));
  }
  assert.equal(noticeMessage({ ...GOOD, where: null, airbnb: null }, { from: "a@b.co", to: "c@d.co" }).text.includes("Property location: -"), true);
}));

test("confirmation to the person who signed up: off unless enabled AND the notice settings exist; fixed text with nothing the visitor typed; replies go to the owner", () => withEnv(async () => {
  assert.equal(hostInterestGate({ ...ENV, MV_HOST_INTEREST_CONFIRM: "enabled" }).config.confirm, false, "no sending settings, no confirmation");
  assert.equal(hostInterestGate({ ...ENV, ...NOTICE }).config.confirm, false); assert.equal(hostInterestGate({ ...ENV, ...NOTICE, MV_HOST_INTEREST_CONFIRM: "yes" }).config.confirm, false);
  const f = fake();
  const r = await call(createHostInterestHandler({ env: { ...ENV, ...NOTICE, MV_HOST_INTEREST_CONFIRM: "enabled" }, deps: f.deps }), { body: JSON.stringify({ ...GOOD, name: "Evil <b>Name</b> http://spam.example", where: "SPAMTOWN" }) });
  assert.deepEqual([r.statusCode, f.seen.mail.length], [200, 2]);
  const m = JSON.parse(f.seen.mail[1][1].body);
  assert.deepEqual([m.to, m.reply_to, m.from, m.subject, m.text], [["ana@example.invalid"], "owner@example.invalid", "MiCasaDirect <hosts@mail.example.invalid>", "You are on the MiCasaDirect host interest list", CONFIRMATION_TEXT]);
  for (const typed of ["Evil", "spam", "SPAMTOWN", "airbnb.com/rooms"]) assert.equal(JSON.stringify(m).includes(typed), false, typed);
  assert.deepEqual(Object.keys(confirmationMessage("a@b.co", { from: "x@y.co", to: "o@p.co" })).sort(), ["from", "reply_to", "subject", "text", "to"]);
  for (const mail of [500, "throw"]) {   // a failed confirmation never fails the sign-up
    const g = fake({ mail }); const x = await call(createHostInterestHandler({ env: { ...ENV, ...NOTICE, MV_HOST_INTEREST_CONFIRM: "enabled" }, deps: g.deps }));
    assert.deepEqual([x.statusCode, x.body], [200, { ok: true }], String(mail));
  }
}));

test("refusals: gate 404, origin 403, method 405, query 400, content type 415, bad JSON / fields 400, oversize 413 -- none touches the database or mail", () => withEnv(async () => {
  const f = fake(); const h = createHostInterestHandler({ env: ENV, deps: f.deps });
  const cases = [[createHostInterestHandler({ env: {}, deps: f.deps }), {}, 404], [h, { headers: { "content-type": "application/json" } }, 403], [h, { headers: { ...J, origin: "https://evil.example" } }, 403],
    [h, { method: "GET", body: "" }, 405], [h, { url: "/api/hosts/interest?x=1" }, 400], [h, { headers: { origin: ORIGIN, "content-type": "text/plain" } }, 415], [h, { body: "{" }, 400],
    [h, { body: JSON.stringify({ ...GOOD, email: "nope" }) }, 400], [h, { body: JSON.stringify({ ...GOOD, name: "x".repeat(5000) }) }, 413]];
  for (const [hd, req, st] of cases) assert.equal((await call(hd, req)).statusCode, st, JSON.stringify(req).slice(0, 80));
  const pre = await call(h, { method: "OPTIONS", body: "" });
  assert.deepEqual([pre.statusCode, pre.headers["access-control-allow-methods"]], [204, "POST, OPTIONS"]);
  assert.deepEqual([f.seen.sql.length, f.seen.mail.length], [0, 0]);
}));

test("trap field: answered 200 and dropped; rate limits answer 429 before the insert; a database failure answers 503 with no detail", () => withEnv(async () => {
  const t = fake(); const r = await call(createHostInterestHandler({ env: ENV, deps: t.deps }), { body: JSON.stringify({ ...GOOD, website: "x" }) });
  assert.deepEqual([r.statusCode, r.body, t.seen.sql.length], [200, { ok: true }, 0]);
  for (const blocked of ["hosts_shared", "hosts_all"]) {
    const f = fake({ allow: (s) => s !== blocked }); const x = await call(createHostInterestHandler({ env: ENV, deps: f.deps }));
    assert.deepEqual([x.statusCode, f.seen.sql.some(([s]) => /host_interest_add/.test(s))], [429, false], blocked);
  }
  const ip = fake(); await call(createHostInterestHandler({ env: { ...ENV, MV_CLIENT_ADDRESS_SOURCE: "x-real-ip" }, deps: ip.deps }), { headers: { ...J, "x-real-ip": "192.0.2.7" } });
  assert.equal(ip.seen.sql[0][1][0].split(":")[0], "hosts_ip");
  const d = fake({ failAdd: true }); const y = await call(createHostInterestHandler({ env: ENV, deps: d.deps }));
  assert.deepEqual([y.statusCode, y.body], [503, { code: "UNAVAILABLE" }]);
}));

test("migration 0032: the runtime role gets EXECUTE on the two functions only; row security on; nothing existing is altered", () => {
  const up = readFileSync(new URL("../db/migrations/0032_host_interest.up.sql", import.meta.url), "utf8");
  assert.match(up, /ALTER TABLE booking\.host_interest ENABLE ROW LEVEL SECURITY;/); assert.match(up, /REVOKE ALL ON booking\.host_interest FROM PUBLIC;/);
  assert.deepEqual(up.match(/GRANT [^;]+ TO mv_booking_app;/g), ["GRANT EXECUTE ON FUNCTION booking.host_interest_add(text, text, text, text, text) TO mv_booking_app;",
    "GRANT EXECUTE ON FUNCTION booking.host_interest_notified(uuid) TO mv_booking_app;"]);
  assert.doesNotMatch(up.replace(/^--.*$/gm, ""), /\b(DROP|ALTER (?!TABLE booking\.host_interest ENABLE)|CREATE OR REPLACE|UPDATE booking\.(?!host_interest)|DELETE)\b/);
  assert.equal((up.match(/SECURITY DEFINER SET search_path = pg_catalog, booking/g) || []).length, 2);
});
