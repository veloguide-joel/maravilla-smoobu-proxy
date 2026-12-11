// E3 (owner-approved wording 2026-11-28): the "bcc-v3" booking-confirmation copy -- home name, readable dates, Manage my booking link --
// its request binding, the worker option that carries the home name, the fixed name list, the runner's choice, and migration 0033.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderBookingConfirmationV2, renderBookingConfirmationV3, COPY_CONTRACT_VERSION_V3, INPUT_KEYS_V3, MANAGE_URL, longDate } from "../lib/checkout/booking-confirmation-copy.js";
import { buildBookingConfirmationRequestBcc2, buildBookingConfirmationRequestBcc3, buildLiveBookingConfirmationRequestBcc3, INPUT_KEYS_BCC3, COPY_CONTRACTS, contentHashV2 } from "../lib/checkout/booking-confirmation-request.js";
import { notificationWorkerGate, NOTIFICATION_HOME_OPTION_KEY } from "../lib/booking-db/notification-worker.js";
import { HOME_NAMES, TEST_HOME_NAMES, homeNameOf, homeNameFor } from "../lib/checkout/home-names.js";
import { CONFIRMATION_COPY_CONTRACT, CONFIRMATION_COPY_CONTRACT_FALLBACK } from "../scripts/mv-pipeline-wiring.mjs";

const facts = () => ({ ref: "MV-ABCDEF12", checkIn: "2027-05-18", checkOut: "2027-05-20", nights: 2, guests: 2, totalMinor: 16335, currency: "USD" });
const HOME = "Hacienda 5 de Mayo – Small Studio";
const OP = "11111111-2222-4333-8444-555555555555";
const SENDER = Object.freeze({ fromAddress: "bookings@sender.mv-test.invalid", fromName: "maraVilla Test" });
const input = (over = {}) => ({ template: "booking_confirmed", locale: "en", facts: facts(), home: HOME, ...over });

test("E3 copy en: the owner-approved text, line for line", () => {
  const r = renderBookingConfirmationV3(input());
  assert.equal(r.ok, true);
  assert.deepEqual([r.copy.contractVersion, COPY_CONTRACT_VERSION_V3, [...INPUT_KEYS_V3], MANAGE_URL], ["bcc-v3", "bcc-v3", ["facts", "home", "locale", "template"], "https://book.micasadirect.com/manage.html"]);
  assert.equal(r.copy.subject, "Your MiCasaDirect booking MV-ABCDEF12 is confirmed");
  const L = r.copy.text.split("\n");
  assert.match(L[8], /^Payment received: .*163\.35.* \(taxes included\)$/);
  assert.deepEqual(L, ["Your MiCasaDirect booking is confirmed.", "", "Home: Hacienda 5 de Mayo – Small Studio", "Booking reference: MV-ABCDEF12",
    "Check-in: Tuesday, May 18, 2027", "Check-out: Thursday, May 20, 2027", "Nights: 2", "Guests: 2", L[8], "",
    "View your booking, or ask to change or cancel it:", "https://book.micasadirect.com/manage.html#MV-ABCDEF12",
    "You will need this booking reference and the email address you booked with.", "",
    "Cancellation policy", "To cancel, email info@micasadirect.com with your booking reference.",
    "90 days or more before arrival: we refund the amount you paid, including taxes, less a cancellation fee of US$250 plus 16% IVA (US$290 in total).",
    "89 days or fewer before arrival: no refund. The amount you paid, less the same US$290 fee, becomes a credit toward a new stay at the same property. The new stay must begin within one year of your original arrival date. The credit cannot be used at any other property.",
    "", "Questions? Write to info@micasadirect.com.", "", "MiCasaDirect"]);
});

test("E3 copy es: the same structure; the policy lines are the bcc-v2 ones, byte for byte", () => {
  const r = renderBookingConfirmationV3(input({ locale: "es" }));
  assert.equal(r.ok, true);
  const L = r.copy.text.split("\n"), v2 = renderBookingConfirmationV2({ template: "booking_confirmed", locale: "es", facts: facts() }).copy.text.split("\n");
  assert.deepEqual(L.slice(0, 8), ["Tu reservación de MiCasaDirect está confirmada.", "", `Propiedad: ${HOME}`, "Referencia de la reservación: MV-ABCDEF12",
    "Llegada (check-in): martes, 18 de mayo de 2027", "Salida (check-out): jueves, 20 de mayo de 2027", "Noches: 2", "Huéspedes: 2"]);
  assert.deepEqual(L.slice(10, 13), ["Consulta tu reservación, o solicita un cambio o una cancelación:", "https://book.micasadirect.com/manage.html?lang=es#MV-ABCDEF12",
    "Necesitarás esta referencia de reservación y el correo electrónico con el que reservaste."]);
  assert.deepEqual(L.slice(14, 18), v2.slice(8, 12), "cancellation policy: identical to bcc-v2");
  assert.deepEqual(L.slice(-3), ["¿Preguntas? Escribe a info@micasadirect.com.", "", "MiCasaDirect"]);
  const en2 = renderBookingConfirmationV2({ template: "booking_confirmed", locale: "en", facts: facts() }).copy.text.split("\n"), en3 = renderBookingConfirmationV3(input()).copy.text.split("\n");
  assert.deepEqual(en3.slice(14, 18), en2.slice(8, 12));
});

test("E3 dates and refusals: fixed tables (leap day, year edges); a bad home name, shape or fact refuses with a code and no text", () => {
  assert.deepEqual([longDate("en", "2028-02-29"), longDate("es", "2028-02-29"), longDate("en", "2026-12-31"), longDate("es", "2027-01-01"), longDate("en", "2027-02-30"), longDate("fr", "2027-01-01")],
    ["Tuesday, February 29, 2028", "martes, 29 de febrero de 2028", "Thursday, December 31, 2026", "viernes, 1 de enero de 2027", null, null]);
  for (const home of ["", " padded ", "x".repeat(121), "two\nlines", "<b>bold</b>", 5, null, undefined]) assert.deepEqual(renderBookingConfirmationV3(input({ home })), { ok: false, code: "HOME_INVALID" }, String(home));
  const { home: _h, ...noHome } = input();
  assert.equal(renderBookingConfirmationV3(noHome).code, "INPUT_INVALID"); assert.equal(renderBookingConfirmationV3({ ...input(), extra: 1 }).code, "INPUT_INVALID");
  assert.equal(renderBookingConfirmationV3(input({ facts: { ...facts(), nights: 3 } })).code, "NIGHTS_MISMATCH"); assert.equal(renderBookingConfirmationV3(input({ locale: "fr" })).code, "LOCALE_INVALID");
});

test("E3 request: the Bcc3 builders need the home, bind bcc-v3 and the name into the hash; recipient scope is unchanged", () => {
  const bin = { template: "booking_confirmed", locale: "en", facts: facts(), guest: { email: "guest@example.invalid", firstName: "Ana" }, sender: { ...SENDER }, opId: OP };
  assert.deepEqual([...INPUT_KEYS_BCC3], ["facts", "guest", "home", "locale", "opId", "sender", "template"]);
  assert.deepEqual([...COPY_CONTRACTS], ["bcc-v1", "bcc-v2", "bcc-v3"]);
  const t = buildBookingConfirmationRequestBcc3({ ...bin, home: HOME });
  assert.equal(t.ok, true); assert.equal(t.request.copyContractVersion, "bcc-v3"); assert.equal(t.contentHash, contentHashV2(t.request)); assert.ok(t.request.text.includes(`Home: ${HOME}`));
  const other = buildBookingConfirmationRequestBcc3({ ...bin, home: "Victoria House - Villa A" });
  assert.notEqual(other.contentHash, t.contentHash, "a different home is a different message");
  assert.notEqual(buildBookingConfirmationRequestBcc2(bin).contentHash, t.contentHash);
  assert.equal(buildBookingConfirmationRequestBcc3(bin).code, "INPUT_INVALID", "the home is required");
  assert.equal(buildBookingConfirmationRequestBcc3({ ...bin, home: "" }).code, "HOME_INVALID");
  assert.equal(buildLiveBookingConfirmationRequestBcc3({ ...bin, home: HOME }).code, "RECIPIENT_INVALID", "live never sends to .invalid");
  assert.equal(buildLiveBookingConfirmationRequestBcc3({ ...bin, home: HOME, guest: { email: "ana@gmail.com", firstName: "Ana" }, sender: { fromAddress: "bookings@mail.micasadirect.com", fromName: "MiCasaDirect" } }).request.copyContractVersion, "bcc-v3");
});

test("E3 worker options: homeName is required with bcc-v3 and refused with any other contract", () => {
  const ENV = Object.freeze({ VERCEL_ENV: "development", MV_E7_NOTIFICATION_WORKER: "enabled" });
  const base = (over) => ({ env: ENV, workerId: "gn-w1", listingIds: [891001], sender: { ...SENDER }, executors: { sendMessage: () => ({}), label: "mock-sink" }, clock: Date.now,
    confirmationLocale: "en", intentId: OP, ...over });
  assert.equal(NOTIFICATION_HOME_OPTION_KEY, "homeName");
  const ok = notificationWorkerGate(base({ copyContract: "bcc-v3", homeName: HOME }));
  assert.deepEqual([ok.ok, ok.basis.copyContract, ok.basis.homeName], [true, "bcc-v3", HOME]);
  assert.deepEqual([notificationWorkerGate(base({ copyContract: "bcc-v2" })).basis.homeName, notificationWorkerGate(base({})).basis.homeName], [null, null]);
  for (const bad of [{ copyContract: "bcc-v3" }, { copyContract: "bcc-v2", homeName: HOME }, { homeName: HOME }, { copyContract: "bcc-v3", homeName: "" }, { copyContract: "bcc-v3", homeName: "a\nb" },
    { copyContract: "bcc-v3", homeName: 7 }, { copyContract: "bcc-v4", homeName: HOME }])
    assert.equal(notificationWorkerGate(base(bad)).ok, false, JSON.stringify(bad));
});

test("E3 home names: the 28 launch homes, each a valid name; the runner sends bcc-v3 and falls back to bcc-v2 for an unlisted home", () => {
  assert.equal(HOME_NAMES.size, 28);
  for (const [id, name] of HOME_NAMES) { assert.ok(Number.isSafeInteger(id) && id >= 628346 && id <= 628400, String(id)); assert.equal(renderBookingConfirmationV3(input({ home: name })).ok, true, name); }
  assert.deepEqual([homeNameOf(628392), homeNameOf(628377), homeNameOf(603566), homeNameOf("628392"), homeNameOf(null)], [HOME, "Victoria House - Villa A", null, null, null]);
  assert.deepEqual([CONFIRMATION_COPY_CONTRACT, CONFIRMATION_COPY_CONTRACT_FALLBACK], ["bcc-v3", "bcc-v2"]);
  // E3b: the pilot test listing is named in test mode only, and is not one of the launch homes
  assert.deepEqual([[...TEST_HOME_NAMES.keys()], HOME_NAMES.has(606998), homeNameFor("test", 606998), homeNameFor("live", 606998), homeNameFor("live", 628392), homeNameFor("test", 628392), homeNameFor("test", 1)],
    [[606998], false, "MiCasaDirect test home", null, HOME, HOME, null]);
  assert.equal(renderBookingConfirmationV3(input({ home: TEST_HOME_NAMES.get(606998) })).ok, true);
  const wiring = readFileSync(new URL("../scripts/mv-pipeline-wiring.mjs", import.meta.url), "utf8");
  assert.match(wiring, /home === null \? \{ \[NOTIFICATION_COPY_OPTION_KEY\]: CONFIRMATION_COPY_CONTRACT_FALLBACK \}/);
  assert.match(wiring, /const home = homeNameFor\(mode, intentRef\.listingId\);/);
});

test("E3 migration 0033: 0031's statements with 'bcc-v3' added to the admitted list and CREATE OR REPLACE; nothing else", () => {
  const body = (f) => { const t = readFileSync(new URL(`../db/migrations/${f}`, import.meta.url), "utf8"); return t.slice(t.indexOf("SET LOCAL lock_timeout")); };
  const v2 = body("0031_gn_copy_contract_v2.up.sql"), v3 = body("0033_gn_copy_contract_v3.up.sql");
  assert.equal(v3, v2.replaceAll("IN ('bcc-v1', 'bcc-v2')", "IN ('bcc-v1', 'bcc-v2', 'bcc-v3')").replace("CREATE FUNCTION booking.claim_guest_notification_v3", "CREATE OR REPLACE FUNCTION booking.claim_guest_notification_v3"));
  assert.equal((v3.match(/'bcc-v3'/g) || []).length, 2);
  assert.equal(body("0033_gn_copy_contract_v3.down.sql"), v2.replace("CREATE FUNCTION booking.claim_guest_notification_v3", "CREATE OR REPLACE FUNCTION booking.claim_guest_notification_v3"));
});
