// Packaging regression (2026-11-02): the gated E5a webhook bundles only runtime code from lib/; /db stays excluded.
// Evidence here is from an APPROXIMATE static tracer (test/helpers/import-closure.mjs). It is not proof of what Vercel
// builds, bundles or loads; that is the later platform validation gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { importClosure } from "./helpers/import-closure.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const walk = (d) => (existsSync(join(ROOT, d)) ? readdirSync(join(ROOT, d)).flatMap((n) => (statSync(join(ROOT, d, n)).isDirectory() ? walk(`${d}/${n}`) : [`${d}/${n}`])) : []);
const MOVED = ["codec", "config", "operations", "pool", "repo", "webhooks"];
const BOOKING_DB_FILES = [...MOVED, "intent-access", "recovery", "reservation-worker", "capture-worker", "compensation-worker", "recording-worker", "recording-inbox", "notification-worker", "test-abort", "test-cleanup", "cleanup-worker", "test-cleanup-recorded", "mirror-worker", "mirror-transport", "test-pipeline-coordinator", "pipeline-kickoff", "pipeline-dispatch-transport"].sort(); // + C109 CLOSED, UNWIRED GitHub workflow_dispatch transport (not imported anywhere; fake-HTTP tests only); + C107 CLOSED pipeline kickoff consumer (fake-dispatch only; not route-reachable); + C83 TEST-only pipeline coordinator over the accepted workers (not route-reachable); + E7 recorded cleanup MIRROR worker + isolated transport (not route-reachable); + 0021 recorded TEST cleanup request (not route-reachable); + E6 bearer-token lookup and shared rate limits; + E7.1 recovery; + E7.2/E7.3b/E7.4a/E7.4b/E7 guest-notification offline workers; + E7 TEST abort/cleanup transactions + the TEST cleanup worker (not route-reachable)
const WEBHOOK = "api/checkout/stripe-webhook.js";
const INTENT_ROUTES = ["api/checkout/intents.js", "api/checkout/intent-step.js"];
const CARE_ROUTE = "api/care/request.js";   // CARE1: CasaSure care requests; like HS3, reaches the booking pool only (lazily)
const GIFT_ROUTE = "api/gift/signup.js";   // GV1: gift voucher sign-up; like HS3, reaches the booking pool only (lazily), nothing of checkout
const SITE_EVENT_ROUTE = "api/site/event.js";   // TRACK1: anonymous split-stay events; like GV1, reaches the booking pool only (lazily), nothing of checkout
const HOST_INTEREST_ROUTE = "api/hosts/interest.js";   // HS3: owner interest list; reaches the booking pool only (lazily), nothing of checkout
const CONFIG_ROUTE = "api/checkout/config.js";   // P4-1: GET { mode, termsVersion }; shares the intent API gate, adds nothing else
// E6 intent API closure (identical for both routes apart from the entry file); everything after the HTTP layer is lazy.
const INTENT_CLOSURE_STATIC = ["lib/checkout/intent-api-http.js", "lib/checkout/stripe-test-mode.js", "lib/checkout/stripe-webhook-http.js"];
const INTENT_CLOSURE_DYNAMIC = ["lib/bookability.js", "lib/booking-db/codec.js", "lib/booking-db/config.js", "lib/booking-db/intent-access.js",
  "lib/booking-db/operations.js", "lib/booking-db/pool.js", "lib/booking-db/repo.js", "lib/booking-db/webhooks.js", "lib/checkout/final-price.js",
  "lib/checkout/intent-api-core.js", "lib/checkout/intent-state.js", "lib/checkout/pay-plan.js", "lib/checkout/server-pricer.js", "lib/checkout/tax-policy.js", "lib/checkout/stripe-test-webhook.js",
  "lib/direct-policy.js", "lib/direct-pricing.js", "lib/hostaway-calendar.js", "lib/hostaway.js", "lib/monthly-from-28.js", "lib/public-api.js", "lib/quote-public.js"];

const WEBHOOK_CLOSURE = Object.freeze([
  "api/checkout/stripe-webhook.js",
  "lib/booking-db/codec.js", "lib/booking-db/config.js", "lib/booking-db/operations.js", "lib/booking-db/pool.js",
  "lib/booking-db/repo.js", "lib/booking-db/webhooks.js",
  "lib/checkout/intent-state.js", "lib/checkout/stripe-test-mode.js", "lib/checkout/stripe-test-webhook.js", "lib/checkout/stripe-webhook-http.js"
]);

// Closures of every other api/ file at the accepted base 0c94b17 (tracer output; must not change).
const OTHER_API = Object.freeze({
  "api/_db.js": { files: ["api/_db.js"], packages: ["pg"] },
  "api/booking/calendar.js": { files: ["api/booking/calendar.js", "lib/bookability.js", "lib/calendar-public.js", "lib/hostaway-calendar.js", "lib/hostaway.js", "lib/listing-content.js", "lib/listing-public.js", "lib/public-api.js", "lib/public-catalog.js"], packages: [] },
  "api/booking/flexible.js": { files: ["api/booking/flexible.js", "lib/bookability.js", "lib/flexible-search.js", "lib/hostaway-calendar.js", "lib/hostaway.js", "lib/listing-content.js", "lib/listing-public.js", "lib/public-api.js", "lib/public-catalog.js"], packages: [] },   // FLEX1
  "api/booking/split.js": { files: ["api/booking/split.js", "lib/bookability.js", "lib/hostaway-calendar.js", "lib/hostaway.js", "lib/listing-content.js", "lib/listing-public.js", "lib/public-api.js", "lib/public-catalog.js", "lib/split-search.js"], packages: [] },   // SPLIT1
  "api/booking/listings.js": { files: ["api/booking/listings.js", "lib/hostaway.js", "lib/listing-content.js", "lib/listing-public.js", "lib/public-api.js", "lib/public-catalog.js"], packages: [] },
  "api/booking/quote.js": { files: ["api/booking/quote.js", "lib/bookability.js", "lib/direct-policy.js", "lib/direct-pricing.js", "lib/direct-public.js", "lib/hostaway-calendar.js", "lib/hostaway.js", "lib/listing-content.js", "lib/listing-public.js", "lib/monthly-from-28.js", "lib/public-api.js", "lib/public-catalog.js", "lib/quote-public.js"], packages: [] },
  "api/health.js": { files: ["api/health.js"], packages: [] },
  "api/hostaway/calendar.js": { files: ["api/hostaway/calendar.js", "lib/diag-auth.js", "lib/hostaway.js"], packages: ["node:crypto"] },
  "api/hostaway/listing.js": { files: ["api/hostaway/listing.js", "lib/diag-auth.js", "lib/hostaway.js", "lib/listing-content.js", "lib/listing-public.js"], packages: ["node:crypto"] },
  "api/hostaway/listings.js": { files: ["api/hostaway/listings.js", "lib/hostaway.js"], packages: ["node:crypto"] },
  "api/hostaway/quote.js": { files: ["api/hostaway/quote.js", "lib/diag-auth.js", "lib/hostaway.js"], packages: ["node:crypto"] }
});

// anything that must never be reachable from a deployable function
const EXCLUDED = [/^db\//, /^scripts\//, /^test\//, /^docs?\//, /^public\//, /\.sql$/, /(^|\/)(migrate|admin|index)\.js$/, /README/i];

test("webhook closure (static + literal dynamic) is exactly the runtime set under lib/; packages pg/stripe/node:crypto only; no non-literal import()", () => {
  const c = importClosure(ROOT, WEBHOOK);
  assert.deepEqual([...c.files.keys()].sort(), [...WEBHOOK_CLOSURE].sort());
  assert.deepEqual([...c.packages].sort(), ["node:crypto", "pg", "stripe"]);
  assert.deepEqual(c.nonLiteralDynamic, []);
  for (const f of c.files.keys()) for (const re of EXCLUDED) assert.doesNotMatch(f, re, f);
  // the DB layer and the SDK are reached only lazily (after the route's gate), never at module load
  for (const f of ["lib/booking-db/pool.js", "lib/booking-db/repo.js", "lib/checkout/stripe-test-webhook.js"]) assert.equal(c.files.get(f), "dynamic", f);
  for (const f of ["api/checkout/stripe-webhook.js", "lib/checkout/stripe-webhook-http.js", "lib/checkout/stripe-test-mode.js"]) assert.equal(c.files.get(f), "static", f);
  // the operations -> repo edge is a literal dynamic import inside the DB layer; it must stay literal (traceable)
  assert.match(readFileSync(join(ROOT, "lib/booking-db/operations.js"), "utf8"), /await import\("\.\/repo\.js"\)/);
});

test("E6 intent routes: exact closure (static HTTP layer; DB, core, pricer, Hostaway client and SDK only lazy); same exclusions", () => {
  for (const r of INTENT_ROUTES) {
    const c = importClosure(ROOT, r);
    const want = Object.fromEntries([[r, "static"], ...INTENT_CLOSURE_STATIC.map((f) => [f, "static"]), ...INTENT_CLOSURE_DYNAMIC.map((f) => [f, "dynamic"])]);
    assert.deepEqual(Object.fromEntries([...c.files].sort()), Object.fromEntries(Object.entries(want).sort()), r);
    assert.deepEqual([...c.packages].sort(), ["node:crypto", "node:net", "pg", "stripe"], r);   // node:net: isIP for the trusted-address policy
    assert.deepEqual(c.nonLiteralDynamic, [], r);
    for (const f of c.files.keys()) for (const re of EXCLUDED) assert.doesNotMatch(f, re, `${r}: ${f}`);
    for (const f of c.files.keys()) {
      const src = readFileSync(join(ROOT, f), "utf8");
      assert.doesNotMatch(src, /from\s+["'](node:)?fs(\/promises)?["']|import\s*\(\s*["'](node:)?fs/, f);
    }
  }
});

test("P4-1 config route: its closure is the intent route's closure plus its own two files; nothing new is reachable", () => {
  const c = importClosure(ROOT, CONFIG_ROUTE); const base = importClosure(ROOT, INTENT_ROUTES[0]);
  const own = [CONFIG_ROUTE, "lib/checkout/checkout-config-http.js"];
  for (const f of own) assert.equal(c.files.get(f), "static", f);
  for (const f of c.files.keys()) if (!own.includes(f)) assert.ok(base.files.has(f), `${f} is not in the intent route closure`);
  for (const pkg of c.packages) assert.ok(base.packages.has(pkg), pkg);
  assert.deepEqual(c.nonLiteralDynamic, []);
  for (const f of c.files.keys()) for (const re of EXCLUDED) assert.doesNotMatch(f, re, f);
});

test("no runtime module in the closure reads files or migrations", () => {
  for (const f of WEBHOOK_CLOSURE) {
    const src = readFileSync(join(ROOT, f), "utf8");
    assert.doesNotMatch(src, /from\s+["'](node:)?fs(\/promises)?["']|import\(\s*["'](node:)?fs/, f);
    assert.doesNotMatch(src, /readFileSync|readdirSync|createReadStream/, f);
  }
});

test("every other api/ file keeps its exact base closure: no DB, payment or Stripe reachability gained", () => {
  const apiFiles = walk("api").filter((f) => f.endsWith(".js") && f !== WEBHOOK && !INTENT_ROUTES.includes(f) && f !== CONFIG_ROUTE && f !== HOST_INTEREST_ROUTE && f !== GIFT_ROUTE && f !== SITE_EVENT_ROUTE && f !== CARE_ROUTE).sort();
  assert.deepEqual(apiFiles, Object.keys(OTHER_API).sort(), "api/ file set");
  for (const f of apiFiles) {
    const c = importClosure(ROOT, f);
    assert.deepEqual({ files: [...c.files.keys()].sort(), packages: [...c.packages].sort() }, OTHER_API[f], f);
    assert.deepEqual(c.nonLiteralDynamic, [], f);
    for (const x of c.files.keys()) assert.doesNotMatch(x, /^lib\/(booking-db|checkout)\//, `${f} reaches ${x}`);
    assert.ok(![...c.packages].includes("stripe"), f);
  }
});

test("HS3 host-interest route: exact closure (its own module, the public CORS list and the lazily loaded pool); no checkout, payment or Stripe code", () => {
  const c = importClosure(ROOT, HOST_INTEREST_ROUTE);
  assert.deepEqual([...c.files.keys()].sort(), ["api/hosts/interest.js", "lib/booking-db/pool.js", "lib/host-interest.js", "lib/notify/guest-copy.js", "lib/public-api.js"]);
  assert.deepEqual([...c.packages].sort(), ["node:crypto", "node:net", "pg"]);
  assert.deepEqual(c.nonLiteralDynamic, []);
});

test("CARE1 care-request route: exact closure (its own module, the HS3 settings gate, the public CORS list and the lazily loaded pool); no checkout, payment or Stripe code", () => {
  const c = importClosure(ROOT, CARE_ROUTE);
  assert.deepEqual([...c.files.keys()].sort(), ["api/care/request.js", "lib/booking-db/pool.js", "lib/care-request.js", "lib/host-interest.js", "lib/notify/guest-copy.js", "lib/public-api.js"]);
  assert.deepEqual([...c.packages].sort(), ["node:crypto", "node:net", "pg"]);
  assert.deepEqual(c.nonLiteralDynamic, []);
});

test("GV1 gift-voucher route: exact closure (its own module, the public CORS list and the lazily loaded pool); no checkout, payment or Stripe code", () => {
  const c = importClosure(ROOT, GIFT_ROUTE);
  assert.deepEqual([...c.files.keys()].sort(), ["api/gift/signup.js", "lib/booking-db/pool.js", "lib/gift-voucher.js", "lib/notify/guest-copy.js", "lib/public-api.js"]);
  assert.deepEqual([...c.packages].sort(), ["node:crypto", "node:net", "pg"]);
  assert.deepEqual(c.nonLiteralDynamic, []);
});

test("TRACK1 site-event route: exact closure (its own module, the public CORS list and the lazily loaded pool); no checkout, payment or Stripe code", () => {
  const c = importClosure(ROOT, SITE_EVENT_ROUTE);
  assert.deepEqual([...c.files.keys()].sort(), ["api/site/event.js", "lib/booking-db/pool.js", "lib/public-api.js", "lib/site-events.js"]);
  assert.deepEqual([...c.packages].sort(), ["node:crypto", "node:net", "pg"]);
  assert.deepEqual(c.nonLiteralDynamic, []);
});

test("db/lib shims: identical export names and identical function/object identities; db/lib keeps only shims + migrate/admin/index", async () => {
  for (const m of MOVED) {
    const shim = await import(pathToFileURL(join(ROOT, `db/lib/${m}.js`)).href);
    const real = await import(pathToFileURL(join(ROOT, `lib/booking-db/${m}.js`)).href);
    assert.deepEqual(Object.keys(shim).sort(), Object.keys(real).sort(), m);
    assert.ok(Object.keys(real).length > 0, m);
    for (const k of Object.keys(real)) assert.equal(shim[k], real[k], `${m}.${k} identity`);
    assert.equal("default" in real, false, `${m} has no default export to lose`);
    const code = readFileSync(join(ROOT, `db/lib/${m}.js`), "utf8").replace(/^\s*\/\/.*$/gm, "").trim();
    assert.equal(code, `export * from "../../lib/booking-db/${m}.js";`, `${m} shim is a pure re-export`);
  }
  assert.deepEqual(walk("db/lib").sort(), ["admin", "codec", "config", "index", "migrate", "operations", "pool", "repo", "webhooks"].map((n) => `db/lib/${n}.js`));
  assert.deepEqual(walk("lib/booking-db").sort(), BOOKING_DB_FILES.map((n) => `lib/booking-db/${n}.js`).sort());   // 0021: sorted as paths ("-" < ".")
  // the public DB surface (db/lib/index.js: migrations + admin + runtime) still exports everything it did
  const idx = await import(pathToFileURL(join(ROOT, "db/lib/index.js")).href);
  for (const n of ["migrateUp", "migrateDown", "loadMigrations", "createBookingPool", "assertEnvironment", "applyEvent", "recordStripeEvent", "claimNextOperation", "DB_CONFIG"]) assert.equal(typeof idx[n] === "undefined", false, n);
  const repo = await import(pathToFileURL(join(ROOT, "lib/booking-db/repo.js")).href);
  assert.equal(idx.applyEvent, repo.applyEvent);
});

test("only the E5a/E6 checkout modules import the booking DB layer; nothing in lib/ imports db/", () => {
  for (const f of walk("lib").filter((x) => x.endsWith(".js"))) {
    const src = readFileSync(join(ROOT, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(src, /["'][./]*db\/(lib|migrations)\//, `${f} imports from db/`);
    if (/booking-db\//.test(src) && !f.startsWith("lib/booking-db/")) assert.ok(["lib/checkout/stripe-test-webhook.js", "lib/checkout/stripe-webhook-http.js",
      "lib/checkout/intent-api-core.js", "lib/checkout/intent-api-http.js", "lib/host-interest.js" /* HS3: pool only */, "lib/gift-voucher.js" /* GV1: pool only */, "lib/care-request.js" /* CARE1: pool only */, "lib/site-events.js" /* TRACK1: pool only */].includes(f), f);
  }
});

test(".vercelignore and public/ containment are unchanged", () => {
  assert.equal(readFileSync(join(ROOT, ".vercelignore"), "utf8"),
    "# C8: never upload internal-only trees to Vercel (defence in depth; outputDirectory \"public\" already keeps\n# everything else out of static serving). NEVER list api/ or lib/: API functions bundle their lib/ imports.\n/db\n/test\n/scripts\n");
  assert.deepEqual(readdirSync(join(ROOT, "public")).sort(), ["checkout-test.css", "checkout-test.html", "checkout-test.js", "checkout.css", "checkout.html", "checkout.js", "manage.html", "manage.js", "robots.txt", "split.html", "split.js"].concat("i18n.js", "ga.js").sort());   // exact allowlist (E7 TEST page; SPLIT2 split.html / split.js; ES3 i18n.js)
  // P6-2: the operator test page is not served on the production hosts (it redirects to the guest checkout); previews keep it
  assert.deepEqual(JSON.parse(readFileSync(join(ROOT, "vercel.json"), "utf8")), { outputDirectory: "public", redirects: ["book.micasadirect.com", "maravilla-smoobu-proxy.vercel.app"]
    .map((value) => ({ source: "/checkout-test.html", has: [{ type: "host", value }], destination: "/checkout.html", permanent: false })),
    // SEC1 (security review 2026-11-28): no page or API reply may be shown inside another site's frame; no MIME sniffing; no referrer.
    headers: [{ source: "/(.*)", headers: [{ key: "X-Frame-Options", value: "DENY" }, { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "X-Content-Type-Options", value: "nosniff" }, { key: "Referrer-Policy", value: "no-referrer" }] }] });
});

test("E7.1/E7.2: no api/ route's import closure reaches the recovery modules, the reservation worker or the Hostaway adapter", () => {
  const OFFLINE_ONLY = ["lib/booking-db/reservation-worker.js", "lib/booking-db/recording-worker.js", "lib/booking-db/recovery.js", "lib/checkout/recovery-plan.js", "lib/hostaway-reservations.js",
    "lib/checkout/capture-proof.js", "lib/booking-db/capture-worker.js", "lib/checkout/compensation-proof.js", "lib/booking-db/compensation-worker.js",
    "lib/checkout/offline-charge-proof.js", "lib/booking-db/recording-inbox.js", "lib/checkout/guest-notification.js", "lib/booking-db/notification-worker.js",
    "lib/booking-db/test-cleanup.js", "lib/booking-db/cleanup-worker.js", "lib/checkout/test-cleanup-proof.js"];   // + E7.3a pure capture proof, E7.3b capture worker, E7.4a-0 pure compensation proof, E7.4b-0 pure offline-charge proof, E7 guest-notification Stage 2; TEST cleanup (request, worker, pure proof) stays offline
  const routes = walk("api").filter((f) => /\.m?js$/.test(f));
  assert.ok(routes.length >= 10);
  for (const r of routes) {
    const c = importClosure(ROOT, r);
    for (const f of OFFLINE_ONLY) assert.equal(c.files.has(f), false, `${r} reaches ${f}`);
    assert.deepEqual(c.nonLiteralDynamic, [], r);
  }
});
