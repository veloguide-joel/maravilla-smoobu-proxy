// public/checkout.js -- the guest checkout page (P4-1). Same-origin static page; talks only to /api/checkout/* on its own origin.
//
// The booking logic is NOT duplicated: the controller, API client and tab store are the ones in checkout-test.js (create -> details ->
// pay -> status, the single-intent rule, uncertainty latches, bounded polling). This file supplies what a guest page needs on top:
//   * the stay comes from the link the guest followed: ?listing=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD&guests=<n>[&name=<property name>]
//     (strictly validated; the server prices and decides everything, these values only start the request);
//   * guest wording for every screen (no test wording), the price with its Taxes line, and the cancellation policy shown before payment --
//     the same sentences as the confirmation email (CANCELLATION_POLICY below must equal lib/checkout/booking-confirmation-copy.js; a test
//     compares them);
//   * no release / operator controls.
// Nothing here is proof of a payment or a booking: every status shown comes from the server's reply.
import { createApi, createController, createStore, announcementFor, stopLine, supportCode } from "./checkout-test.js";

export const BRAND = "MiCasaDirect";
export const CANCELLATION_CONTACT = "info@micasadirect.com";
export const CANCELLATION_POLICY = Object.freeze([
  `To cancel, email ${CANCELLATION_CONTACT} with your booking reference.`,
  "90 days or more before arrival: we refund the amount you paid, including taxes, less a cancellation fee of US$250 plus 16% IVA (US$290 in total).",
  "89 days or fewer before arrival: no refund. The amount you paid, less the same US$290 fee, becomes a credit toward a new stay at the same property. The new stay must begin within one year of your original arrival date. The credit cannot be used at any other property."
]);
export const CONFIG_PATH = "/api/checkout/config";
export const RETURN_HINTS = Object.freeze(["?checkout=complete", "?checkout=cancelled"]);
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;
const BOOKING_REF_RE = /Booking reference: (MV-[A-Z0-9]{6,10})\b/;

const dayMs = (s) => {
  const m = typeof s === "string" ? DATE_RE.exec(s) : null;
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(t);
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? t : null;
};

/** Parse the stay link. -> { ok:true, stay:{ listingId, from, to, guests, nights, name|null } } | { ok:false, code } | null (no stay parameters). */
export function parseStayQuery(search) {
  if (typeof search !== "string" || search.length > 600 || search === "" || RETURN_HINTS.includes(search)) return null;
  let q; try { q = new URLSearchParams(search); } catch { return { ok: false, code: "LINK_INVALID" }; }
  const keys = [...q.keys()];
  if (keys.some((k) => !["listing", "from", "to", "guests", "name"].includes(k)) || new Set(keys).size !== keys.length) return { ok: false, code: "LINK_INVALID" };
  const listing = q.get("listing") || ""; const guests = q.get("guests") || "";
  if (!/^[1-9]\d{0,11}$/.test(listing)) return { ok: false, code: "LISTING_INVALID" };
  const a = dayMs(q.get("from")); const b = dayMs(q.get("to"));
  if (a === null || b === null || !(b > a) || (b - a) / DAY_MS > 365) return { ok: false, code: "DATES_INVALID" };
  if (!/^[1-9]\d?$/.test(guests) || Number(guests) > 50) return { ok: false, code: "GUESTS_INVALID" };
  const rawName = q.get("name");
  const name = typeof rawName === "string" && /^[^\u0000-\u001f\u007f<>]{1,80}$/.test(rawName.trim()) ? rawName.trim() : null;
  return { ok: true, stay: Object.freeze({ listingId: Number(listing), from: q.get("from"), to: q.get("to"), guests: Number(guests), nights: (b - a) / DAY_MS, name }) };
}

/** Guest wording for a controller view. The controller's own (test-worded) title / text are never shown. -> { title, text } */
export function guestCopy(v) {
  const ref = typeof v.text === "string" && BOOKING_REF_RE.test(v.text) ? BOOKING_REF_RE.exec(v.text)[1] : null;
  switch (v.screen) {
    case "create": return { title: "Your stay", text: "Check the details below, then continue to see the total price." };
    case "loading": return { title: "One moment…", text: "" };
    case "details": return { title: "Your details", text: "Check your stay and total, then enter your details. Nothing is charged at this step." };
    case "pay": return { title: "Ready for payment", text: "Continue to our secure payment page (Stripe) to pay by card." };
    case "redirecting": return { title: "Opening the secure payment page…", text: "" };
    case "payWait": return { title: "Checking your payment", text: "You are back from the payment page. We are confirming the result with our system. Please do not pay again. This page updates by itself." };
    case "authorized": case "confirming": return { title: "Your Bucerías stay is almost ready",
      text: "Payment approved. We are reserving your dates and making a final check. This usually takes less than a minute. Please do not pay again. This page updates by itself, and we email you as soon as it is confirmed." };
    case "finalizing": return { title: "Almost there — finishing your booking", text: "Your payment was received and your dates are reserved. We are finishing the booking now. Please do not pay again. This page updates by itself." };
    case "complete": return { title: "You're going to Bucerías!", text: `Your booking is confirmed and your payment was received.${ref ? ` Booking reference: ${ref}.` : ""} A confirmation email is on its way.` };
    case "terminal": return { title: "This booking was not completed", text: "This booking request is closed. If a payment was not completed, you were not charged. You can start again from the property page." };
    case "review": return { title: "We need to check this booking", text: `We could not confirm this booking automatically. Please do not pay again. Our team will review it; you can write to ${CANCELLATION_CONTACT} with the support code shown below.` };
    case "lost": return { title: "This page can no longer check this booking", text: `If you completed a payment, you will receive an email from us. If in doubt, write to ${CANCELLATION_CONTACT}.` };
    case "unreadable": case "notChecked": case "unexpected": return { title: "Status not confirmed", text: "We could not read the current status. Please wait a moment, then check again below." };
    case "createUncertain": return { title: "We could not confirm your request", text: "Your request may or may not have reached us. Before starting again, wait a moment so that two requests are not made." };
    default: return { title: "Status not confirmed", text: "Please check again below." };
  }
}
/** P4-1b: the guest followed a Book now link while this tab still shows an earlier, FINISHED booking (confirmed or closed). Only then
 *  is "Book this new stay" offered; a booking that is still in progress is never replaced from here. */
export const FINISHED_SCREENS = Object.freeze(["complete", "terminal"]);
export const offerNewStay = (screen, stay) => !!stay && FINISHED_SCREENS.includes(screen);

/** rare technical notices come from the shared controller: drop its test wording, keep the meaning */
// P4-6: the controller's refusal notices are written for an operator; the guest reads these instead (the support code line is unchanged).
const HELP = "If it keeps happening, email info@micasadirect.com with the support code below.";
export const GUEST_REFUSALS = Object.freeze({
  "The server refused the request (a definite refusal).": `We couldn't continue with this booking. Please try again in a moment. ${HELP}`,
  "The server refused the details (a definite refusal).": `We couldn't save your details. Please check them and try again. ${HELP}`,
  "The server refused to start payment (a definite refusal).": `We couldn't open the payment page. Nothing was charged. Please try again in a moment. ${HELP}`,
  "The server refused the release request (a definite refusal).": `We couldn't release this booking request. ${HELP}`
});
// P4-7: refusals that trying again cannot fix (the listing or these dates cannot be booked online). The price button is hidden for them.
export const UNBOOKABLE_CODES = Object.freeze(["LISTING_NOT_AVAILABLE", "LISTING_NOT_CONFIGURED", "NOT_AVAILABLE"]);
export const UNBOOKABLE_TEXT = "This stay can't be booked online right now. Please go back and choose different dates or another property, or email info@micasadirect.com.";
export const isUnbookable = (notice) => !!notice && UNBOOKABLE_CODES.includes(notice.code);
// P4-8: coming back from the payment page. The screen title already says what is happening, so "complete" shows no extra notice
// and no support code; "cancelled" gets one plain line.
export const RETURN_NOTICES = Object.freeze({ RETURNED_COMPLETE: "", RETURNED_CANCELLED: "You left the payment page before paying. You can continue below when you are ready." });
const isReturn = (notice) => !!notice && Object.prototype.hasOwnProperty.call(RETURN_NOTICES, notice.code);
/** The guest's wording for a controller notice ({ text, code }); "" means show no notice. */
export const guestNoticeFor = (notice) => (!notice ? "" : isReturn(notice) ? RETURN_NOTICES[notice.code] : isUnbookable(notice) ? UNBOOKABLE_TEXT : guestNotice(notice.text));
/** Support codes are for refusals and problems, not for the ordinary return from the payment page. */
export const showsSupportCode = (notice) => !!notice && !isReturn(notice);
export const guestNotice = (text) => (typeof text !== "string" ? "" : Object.prototype.hasOwnProperty.call(GUEST_REFUSALS, text) ? GUEST_REFUSALS[text] : text.replace(/\bStripe TEST Checkout\b/g, "the payment page").replace(/\bTEST intent\b/g, "booking request").replace(/\bTEST /g, ""));

/** GV2: the guest's wording for a refused gift voucher code (the stay is priced again without it) */
export const VOUCHER_TEXT = Object.freeze({
  VOUCHER_NOT_FOUND: "We couldn't find that gift voucher code. Please check it and try again.",
  VOUCHER_IN_USE: "That gift voucher has already been used for another booking.",
  VOUCHER_MIN_NIGHTS: "Gift vouchers are for stays of 2 nights or more.",
  VOUCHER_STAY_TOO_LATE: "Gift vouchers are for stays that start by December 31, 2027.",
  VOUCHER_EXCEEDS_PRICE: "The gift voucher can't be used on this stay.",
  VOUCHER_CURRENCY: "The gift voucher can't be used on this stay.",
  VOUCHER_NOT_ACCEPTED: "Gift vouchers can't be used just yet. Please try again soon.",
  VOUCHER_NOT_YET_VALID: "Gift vouchers can't be used just yet. Please try again soon."
});
export const VOUCHER_APPLIED = "Gift voucher applied: $50 off your stay.";
export const voucherTextFor = (code) => (Object.prototype.hasOwnProperty.call(VOUCHER_TEXT, code) ? VOUCHER_TEXT[code] : "We couldn't apply that gift voucher just now. Please try again in a moment.");
export const hasVoucherLine = (price) => !!price && Array.isArray(price.lines) && price.lines.some((l) => l && l.label === "Gift voucher");

/** DEP1: a balance date in words (UTC calendar date, never shifted by the browser's time zone) */
export function planDate(iso) {
  if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "";
  const d = new Date(`${iso}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(globalThis.MV_LANG === "es" ? "es-MX" : "en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
}
/** DEP1: the three plan sentences (pure; amounts already server-computed) */
export function planCopy(kind, x, currency) {
  if (!x) return "";
  if (kind === "offer-deposit") return `Pay 50% today (${formatMoney(x.nowMinor, currency)}), and the balance of ${formatMoney(x.balanceMinor, currency)} on ${planDate(x.balanceDueOn)}`;
  if (kind === "offer-full") return `Pay the full amount today (${formatMoney(x, currency)})`;
  if (kind === "pay") return `Today you pay ${formatMoney(x.paidNowMinor, currency)}. The balance of ${formatMoney(x.balanceMinor, currency)} is charged to the same card on ${planDate(x.balanceDueOn)}.`;
  if (kind === "paid") return `Paid today: ${formatMoney(x.paidNowMinor, currency)}. The balance of ${formatMoney(x.balanceMinor, currency)} will be charged to the same card on ${planDate(x.balanceDueOn)}. We will email you a receipt.`;
  return "";
}
export function formatMoney(minor, currency) {
  try { const s = new Intl.NumberFormat("en-US", { style: "currency", currency }).format(minor / 100); return globalThis.MV_LANG === "es" && currency === "USD" ? s.replace("$", "US$") : s; } catch { return `${(minor / 100).toFixed(2)} ${currency}`; }
}
export const longDate = (iso) => { try { return new Intl.DateTimeFormat(globalThis.MV_LANG === "es" ? "es-MX" : "en-US", { weekday: "short", year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`)); } catch { return iso; } };

// P7-1: while a paid booking is being confirmed the page checks by itself; the guest never has to press Refresh status.
// The server allows 40 status reads per booking per 10 minutes; one read every 30 s stays well inside that, next to the controller's own reads.
export const AUTO_CHECK = Object.freeze({ intervalMs: 30 * 1000, totalMs: 25 * 60 * 1000 });
// W3: a booking now normally confirms within about half a minute of payment, so the page looks often at first and then eases off:
// every 8 s for the first 40 s, every 20 s to 2 minutes, every 30 s to 3 minutes, then once a minute. Reads in any 10 minutes stay
// at or below 20, as before (the server allows 40 per booking; the controller may use up to 24 right after the payment page).
export const CHECK_STEPS = Object.freeze([[40 * 1000, 8 * 1000], [120 * 1000, 20 * 1000], [180 * 1000, 30 * 1000]].map((x) => Object.freeze(x)));
export const CHECK_AFTER_MS = 60 * 1000;
export const autoCheckDelay = (elapsedMs) => { if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return AUTO_CHECK.intervalMs; const st = CHECK_STEPS.find(([until]) => elapsedMs < until); return st ? st[1] : CHECK_AFTER_MS; };
export const WAITING_SCREENS = Object.freeze(["payWait", "authorized", "confirming", "finalizing"]);
/** screens where a read did not succeed; while waiting, the page simply tries again at the next interval */
export const RETRY_SCREENS = Object.freeze(["notChecked", "unreadable"]);
/** screens where "Refresh status" has nothing left to do */
export const SETTLED_SCREENS = Object.freeze(["complete", "terminal"]);
/** screens before any payment: there is no status to refresh yet (P7-1b) */
// EM1 (owner, 2026-12-01): the guest types the email twice. A mistyped address means no confirmation email, so the form does not continue
// until both entries are the same address (compared without surrounding spaces or letter case).
export const EMAIL_MISMATCH = "The two email addresses do not match. Please check them.";
export const emailsMatch = (a, b) => typeof a === "string" && typeof b === "string" && a.trim() !== "" && a.trim().toLowerCase() === b.trim().toLowerCase();
// EM2 (owner, 2026-12-01): after payment the page names the address the confirmation goes to, so a guest who typed it wrong (in both
// boxes) sees it at once. The address is kept only in this tab's session storage, apart from the booking state, and is cleared with it.
export const SENT_TO_KEY = "mv.checkout.sentTo";
// SPLIT2: a split stay started on split.html. After home 1 is paid, this page offers home 2's payment (already priced, details sent,
// payment page open and holding the dates). Stage "a" = home 1 in this tab; "b" = home 2 in this tab.
export const SPLIT_KEY = "mv.split.v1";
export const SPLIT_NEXT_SCREENS = Object.freeze(["authorized", "confirming", "finalizing", "complete"]);
export function readSplit(storage) {
  try {
    const v = JSON.parse(storage.getItem(SPLIT_KEY) || "null");
    const tok = /^[A-Za-z0-9_-]{43}$/;
    if (!v || !tok.test(v.a || "") || !tok.test(v.b || "") || !["a", "b", "c"].includes(v.stage)) return null;
    // COMBO1: an optional third home (a "stay together" group of three homes on the same dates)
    const c = tok.test(v.c || "") ? v.c : null;
    if (v.stage === "c" && !c) return null;
    const link = (x) => typeof x === "string" && x.startsWith("checkout.html?") ? x : "https://www.micasadirect.com/";
    return { a: v.a, b: v.b, stage: v.stage, bName: typeof v.bName === "string" && v.bName ? v.bName.slice(0, 80) : "your second home", bLink: link(v.bLink),
      ...(c ? { c, cName: typeof v.cName === "string" && v.cName ? v.cName.slice(0, 80) : "your third home", cLink: link(v.cLink) } : {}) };
  } catch { return null; }
}
export function writeSplit(storage, v) { try { storage.setItem(SPLIT_KEY, JSON.stringify(v)); return storage.getItem(SPLIT_KEY) !== null; } catch { return false; } }
/** SPLIT2: what the page shows for a split stay on this screen: "next" (offer the next home), "done" (all paid) or null.
 *  COMBO1: with a third home, home 2's approved payment offers home 3, and "done" comes after home 3. */
export function splitStep(sp, token, screen) {
  if (!sp || !token) return null;
  if (sp.stage === "a" && token === sp.a && SPLIT_NEXT_SCREENS.includes(screen)) return "next";
  if (sp.stage === "b" && token === sp.b && sp.c && SPLIT_NEXT_SCREENS.includes(screen)) return "next";
  if (sp.stage === "b" && token === sp.b && !sp.c && screen === "complete") return "done";
  if (sp.stage === "c" && token === sp.c && screen === "complete") return "done";
  return null;
}
/** COMBO1: the home the "next" step offers: its token, name, booking link, the stage it moves to and the button's words. */
export function splitNext(sp) {
  if (!sp) return null;
  if (sp.stage === "a") return { token: sp.b, name: sp.bName, link: sp.bLink, stage: "b", button: "Pay for my second home" };
  if (sp.stage === "b" && sp.c) return { token: sp.c, name: sp.cName, link: sp.cLink, stage: "c", button: "Pay for my third home" };
  return null;
}
export const SPLIT_LATE_TEXT_3 = "The hold on your third home has run out, so it needs to be booked again. Your other bookings are not affected.";
export const SPLIT_LATE_TEXT = "The hold on your second home has run out, so it needs to be booked again. Your first booking is not affected.";
export const sentToText = (email, done) => {
  const e = typeof email === "string" ? email.trim() : "";
  if (e.length < 3 || e.length > 254 || !/^[^\s@<>\u0000-\u001f\u007f]+@[^\s@<>\u0000-\u001f\u007f]+$/.test(e)) return "";
  return `${done ? "We sent your confirmation to" : "We will send your confirmation to"} ${e}. If that address is not right, write to ${CANCELLATION_CONTACT} with your booking reference.`;
};
export const NO_REFRESH_SCREENS = Object.freeze(["create", "details", "pay", "loading", "redirecting"]);
/** W2: "clear this page" is offered only where something went wrong or stopped; never while paying, waiting or once confirmed */
export const RESET_SCREENS = Object.freeze(["terminal", "review", "lost", "unreadable", "notChecked", "unexpected"]);
/** W2: the journey. Each step is "done" | "now" | "todo"; only what the server has reported is ever ticked. */
export const JOURNEY_STEPS = Object.freeze(["Payment approved", "Dates reserved", "Final check", "Confirmed"]);
const STEP_PLAN = Object.freeze({ payWait: 0, authorized: 1, confirming: 2, finalizing: 3, complete: 4 });
export function journeyFor(screen) {
  if (!Object.prototype.hasOwnProperty.call(STEP_PLAN, screen)) return null;
  const now = STEP_PLAN[screen];
  return Object.freeze(JOURNEY_STEPS.map((label, i) => Object.freeze({ label, state: i < now ? "done" : i === now ? "now" : "todo" })));
}
/** W2: what the guest saved against the Airbnb total, taxes included (the discount line plus the tax that was not charged on it). -> minor units | null */
/** SAVE1: 16% IVA + 5% lodging tax, as stated on the property page. */
export const SITE_TAX_RATE = 0.21;
export function savingOf(price) {
  if (!price || !Array.isArray(price.lines) || !Number.isSafeInteger(price.totalMinor)) return null;
  const d = price.lines.find((l) => l && typeof l.label === "string" && /^Book Direct discount\b.*Airbnb/.test(l.label) && Number.isSafeInteger(l.amountMinor) && l.amountMinor < 0);
  if (!d) return null;
  const tax = price.lines.filter((l) => l && l.label === "Taxes" && Number.isSafeInteger(l.amountMinor)).reduce((n, l) => n + l.amountMinor, 0);
  const preTax = price.totalMinor - tax;
  if (!(preTax > 0) || tax < 0) return null;
  // SAVE1: the property page states Airbnb total (pre-tax x 1.21, rounded) minus the direct total; say the same number to the cent
  if (Math.abs(tax / preTax - SITE_TAX_RATE) < 0.0005) return Math.round((preTax - d.amountMinor) * (1 + SITE_TAX_RATE)) - price.totalMinor;
  return Math.round(-d.amountMinor * (price.totalMinor / preTax));
}
/** W2: shown one at a time while the guest waits. Every line is from our own Bucerías guide. */
export const WAIT_TIPS = Object.freeze([
  ["The beach", "One long, wide sandy beach on the bay. The water is generally calm: good for swimming, paddleboarding and long walks."],
  ["Sunsets", "Sunsets over the bay are the daily event."],
  ["Getting here", "Fly into Puerto Vallarta (PVR). Bucerías is roughly half an hour north of the airport by road."],
  ["Getting around", "Most things are a walk away. Taxis are easy to find, and local buses run to the neighbouring towns."],
  ["The town", "The centro has the plaza, the church and the market stalls. Across the footbridge is the Zona Dorada, with galleries, cafés and restaurants."],
  ["Whale season", "December to March, humpback whales come into Banderas Bay and can often be seen from shore."],
  ["Good to know", "The currency is the Mexican peso. Cards are widely accepted, but small shops, taxis and market stalls prefer cash."],
  ["Ask us", "We live here, and we are glad to suggest where to eat and what to do for your dates."]
].map((t) => Object.freeze(t)));
export const TIP_MS = 20 * 1000;
/**
 * What the waiting area shows. waiting = a waiting screen was seen and nothing has settled since; startedAt = when waiting began.
 * -> { mode: "off" | "auto" | "paused", again: boolean }   auto: animation + automatic reads; paused: the time budget is used up
 */
export function autoCheckPlan({ screen, waiting, startedAt, now }) {
  if (!waiting || !(WAITING_SCREENS.includes(screen) || RETRY_SCREENS.includes(screen))) return Object.freeze({ mode: "off", again: false });
  if (!Number.isFinite(startedAt) || !Number.isFinite(now) || now - startedAt >= AUTO_CHECK.totalMs) return Object.freeze({ mode: "paused", again: false });
  return Object.freeze({ mode: "auto", again: true });
}
export const WAIT_TEXT = Object.freeze({
  auto: "You can keep this page open or close it: we will email your confirmation either way.",
  paused: "This is taking longer than usual. Your booking is still being processed and we will email you. You can also check again below."
});

/** GET /api/checkout/config -> { mode, termsVersion } | null (unavailable / unexpected). Same origin; nothing is sent. */
export async function readCheckoutConfig(fetchFn) {
  try {
    const r = await fetchFn(CONFIG_PATH, { method: "GET", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", redirect: "error", mode: "same-origin" });
    if (r.status !== 200) return null;
    const j = await r.json();
    if (!j || typeof j !== "object" || (j.mode !== "test" && j.mode !== "live") || typeof j.termsVersion !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(j.termsVersion)) return null;
    return { mode: j.mode, termsVersion: j.termsVersion };
  } catch { return null; }
}

/** LOOK1: name, tagline and photo of one home from the public catalog (same origin, no personal data). Only Hostaway's photo host. -> object | null */
export const PHOTO_HOST = "https://hostaway-platform.s3.us-west-2.amazonaws.com/";
export async function summaryHome(fetchFn, listingId) {
  try {
    const r = await fetchFn("/api/booking/listings", { method: "GET", credentials: "omit", cache: "default", referrerPolicy: "no-referrer", redirect: "error", mode: "same-origin" });
    if (r.status !== 200) return null;
    const j = await r.json();
    const list = Array.isArray(j) ? j : (j && Array.isArray(j.listings) ? j.listings : []);
    const h = list.find((x) => x && Number(x.id) === listingId);
    if (!h) return null;
    const txt = (v, n) => (typeof v === "string" && v.length <= n && !/[<>\u0000-\u001f]/.test(v) ? v : null);
    return Object.freeze({ name: txt(h.name, 80), tagline: txt(h.tagline, 80), img: typeof h.img === "string" && h.img.startsWith(PHOTO_HOST) && h.img.length < 400 ? h.img : null });
  } catch { return null; }
}

export async function startApp(doc, win) {
  const $ = (id) => doc.getElementById(id);
  const show = (id, on) => { $(id).hidden = !on; };
  const realSearch = win.location.search;
  const parsed = parseStayQuery(realSearch);
  const stay = parsed && parsed.ok ? parsed.stay : null;
  const server = await readCheckoutConfig(win.fetch.bind(win));
  const termsVersion = server ? server.termsVersion : "";
  show("mv-test-banner", !!server && server.mode === "test");
  const pol = $("mv-policy-list"); pol.replaceChildren();
  for (const line of CANCELLATION_POLICY) { const li = doc.createElement("li"); li.textContent = line; pol.append(li); }
  const stayLine = stay ? `${stay.name || `Property ${stay.listingId}`} · ${longDate(stay.from)} to ${longDate(stay.to)} · ${stay.nights} night${stay.nights === 1 ? "" : "s"} · ${stay.guests} guest${stay.guests === 1 ? "" : "s"}` : "";
  // LOOK1: the stay summary card (photo / name from the public catalog, same origin; dates and guests from the link)
  if (stay) {
    doc.body.classList.add("has-summary"); show("mv-summary", true);
    $("mv-sum-name").textContent = stay.name || `Property ${stay.listingId}`;
    $("mv-sum-dates").textContent = `${longDate(stay.from)} – ${longDate(stay.to)} · ${stay.nights} night${stay.nights === 1 ? "" : "s"}`;
    $("mv-sum-guests").textContent = `${stay.guests} guest${stay.guests === 1 ? "" : "s"}`;
    summaryHome(win.fetch.bind(win), stay.listingId).then((h) => {
      if (!h) return;
      if (h.name) $("mv-sum-name").textContent = h.name;
      if (h.tagline) $("mv-sum-tag").textContent = h.tagline;
      if (h.img) { $("mv-sum-img").src = h.img; show("mv-sum-img", true); }
    });
  }
  let announced = null; let autoStarted = false; let ctl = null; let lastScreen = null; let lastNotice = null; let lastPrice = null;   // GV2
  let waiting = false; let waitStartedAt = null; let autoTimer = null;   // P7-1 automatic checking
  let tipTimer = null; let tipAt = 0;                                    // W2 "while you wait"
  const showTip = () => { const t = WAIT_TIPS[tipAt % WAIT_TIPS.length]; $("mv-tip-title").textContent = t[0]; $("mv-tip-text").textContent = t[1]; };
  const ui = {
    render(v) {
      const c = guestCopy(v);
      const noStay = v.screen === "create" && !stay;
      $("mv-title").textContent = noStay ? "Choose your stay first" : c.title;
      $("mv-text").textContent = noStay ? (parsed && !parsed.ok ? "This booking link is not complete. Please go back to the property page and choose your dates again." : "Please choose a property and dates on our site, then use Book now.") : c.text;
      lastScreen = v.screen; lastNotice = v.notice || null; lastPrice = v.price || null;
      show("mv-voucher", v.screen === "details" && !hasVoucherLine(v.price));   // GV2
      const newStay = offerNewStay(v.screen, stay);
      $("mv-stay").textContent = stayLine; show("mv-stay", !!stay && (newStay || ["create", "details", "pay", "loading"].includes(v.screen)));
      show("mv-new", newStay);
      const n = $("mv-notice");
      n.textContent = guestNoticeFor(v.notice); n.dataset.level = v.notice ? v.notice.level : ""; n.hidden = !guestNoticeFor(v.notice);
      const codes = [...new Set([showsSupportCode(v.notice) ? v.notice.code : null, waiting && v.pollStopped === "BUDGET" ? null : v.pollStopped].filter((x) => x != null).map(supportCode))];
      $("mv-diag").textContent = codes.length ? `Support code: ${codes.join(", ")}` : ""; $("mv-diag").hidden = !codes.length;
      const p = $("mv-price"); p.replaceChildren();
      if (v.price) {
        const row = (label, amount, cls) => { const li = doc.createElement("li"); if (cls) li.className = cls; const a = doc.createElement("span"); a.textContent = label; const b = doc.createElement("span"); b.textContent = amount; li.append(a, b); p.append(li); };
        for (const l of v.price.lines) row(l.label, formatMoney(l.amountMinor, v.price.currency));
        row(`Total (${v.price.currency})`, formatMoney(v.price.totalMinor, v.price.currency), "total");
      }
      // PRICE1: on the steps before payment, what booking direct saves (taxes included) and a way to ask before booking
      const before = ["details", "pay"].includes(v.screen);
      const save = before && v.price ? savingOf(v.price) : null;
      $("mv-save").textContent = save ? `You save ${formatMoney(save, v.price.currency)} compared with booking this home on Airbnb (taxes included).` : ""; show("mv-save", !!save);
      $("mv-ask-wa").href = `https://wa.me/523221377495?text=${encodeURIComponent(`Hi! I have a question about booking ${stayLine || "a stay"}.`)}`;
      show("mv-ask", before || (v.screen === "create" && !!stay));
      show("mv-sum-price", !!v.price);
      show("mv-create", v.screen === "create" && !!stay && !isUnbookable(v.notice)); show("mv-details", v.screen === "details"); show("mv-pay", v.screen === "pay" || (v.retry === "details" && v.canPay));
      show("mv-policy", ["create", "details", "pay"].includes(v.screen) && !noStay);
      show("mv-ack-create", v.screen === "createUncertain");
      // (the reset zone is decided below, once the waiting plan is known)
      const rb = $("mv-retry-btn"); rb.hidden = v.retry !== "details"; rb.textContent = v.retry === "details" ? "Send my details again" : "";
      $("mv-terms-label").textContent = v.termsVersion ? `I have read and accept the cancellation policy above and the booking terms (version ${v.termsVersion}).` : "Booking is not available right now.";
      $("mv-terms").disabled = !v.termsVersion;
      const latched = { "mv-details-submit": "details", "mv-pay-btn": "pay", "mv-create-submit": "create" };
      for (const b of doc.querySelectorAll("button")) {
        b.disabled = v.busy || (b.id === "mv-details-submit" && !v.termsVersion) || (latched[b.id] !== undefined && v.latch === latched[b.id]) || (b.id === "mv-pay-btn" && !v.canPay);
      }
      // P7-1: automatic checking while the booking is being confirmed
      if (WAITING_SCREENS.includes(v.screen)) { if (!waiting) { waiting = true; waitStartedAt = Date.now(); } }
      else if (!RETRY_SCREENS.includes(v.screen) && v.screen !== "loading") { waiting = false; waitStartedAt = null; }
      const plan = autoCheckPlan({ screen: v.screen, waiting, startedAt: waitStartedAt, now: Date.now() });
      if (plan.mode !== "auto" && autoTimer !== null) { win.clearTimeout(autoTimer); autoTimer = null; }
      if (plan.again && autoTimer === null && !v.busy && !v.polling && ctl) {
        autoTimer = win.setTimeout(() => { autoTimer = null; if (ctl && !ctl.state.busy) ctl.refresh(); }, autoCheckDelay(Date.now() - waitStartedAt));
      }
      // W2: the journey (boat, steps, saving, tips), the arrival and the site navigation
      const done = v.screen === "complete";
      const steps = journeyFor(v.screen);
      show("mv-wait", plan.mode === "auto" || done); $("mv-wait").dataset.arrived = done ? "true" : "false";
      const ol = $("mv-steps"); ol.replaceChildren();
      if (steps && (plan.mode === "auto" || done)) for (const st of steps) { const li = doc.createElement("li"); li.textContent = st.label; li.dataset.state = st.state; if (st.state === "now") li.setAttribute("aria-current", "step"); ol.append(li); }
      show("mv-steps", ol.childElementCount > 0);
      const badge = done ? "Confirmed" : plan.mode === "auto" ? "Booking in progress" : "";
      $("mv-badge").textContent = badge; $("mv-badge").dataset.done = done ? "true" : "false"; show("mv-badge", !!badge);
      const saved = (plan.mode === "auto" || done) && v.price ? savingOf(v.price) : null;
      $("mv-saved").textContent = saved ? `You saved ${formatMoney(saved, v.price.currency)} by booking direct instead of Airbnb.` : ""; show("mv-saved", !!saved);
      // DEP1: the deposit offer in the details form, the split before payment, and the balance date after
      const offer = v.screen === "details" && v.payOptions && v.price ? v.payOptions.deposit : null;
      show("mv-plan", !!offer);
      $("mv-plan-deposit").textContent = offer ? planCopy("offer-deposit", offer, v.price.currency) : "";
      $("mv-plan-full").textContent = offer ? planCopy("offer-full", v.price.totalMinor, v.price.currency) : "";
      const chosen = v.payPlan && v.price ? v.payPlan : null;
      $("mv-plan-pay").textContent = chosen ? planCopy("pay", chosen, v.price.currency) : ""; show("mv-plan-pay", !!chosen && (v.screen === "pay" || v.screen === "details"));
      $("mv-balance").textContent = chosen && (done || plan.mode === "auto") ? planCopy("paid", chosen, v.price.currency) : ""; show("mv-balance", !!chosen && (done || plan.mode === "auto"));
      let sentTo = ""; if (done || plan.mode === "auto") { try { sentTo = sentToText(win.sessionStorage.getItem(SENT_TO_KEY), done); } catch { sentTo = ""; } }
      $("mv-sentto").textContent = sentTo; show("mv-sentto", !!sentTo);
      const tips = plan.mode === "auto" && v.screen !== "payWait";
      if (tips && tipTimer === null) { showTip(); tipTimer = win.setInterval(() => { tipAt += 1; showTip(); }, TIP_MS); }
      if (!tips && tipTimer !== null) { win.clearInterval(tipTimer); tipTimer = null; }
      show("mv-tip", tips);
      // SPLIT2: offer home 2 as soon as home 1's payment is approved; say so when both are done
      const sp = storage ? readSplit(storage) : null;
      const sstep = splitStep(sp, ctl && ctl.state && ctl.state.st ? ctl.state.st.token : null, v.screen);
      show("mv-split-next", sstep === "next"); show("mv-split-done", sstep === "done");
      if (sstep === "next") {
        const nx = splitNext(sp); $("mv-split-name").textContent = nx.name; $("mv-split-btn").textContent = nx.button;
        $("mv-split-kicker").textContent = sp.c ? (nx.stage === "c" ? "Step 3 of 3" : "Step 2 of 3") : "Step 2 of 2";
        $("mv-split-lead").textContent = nx.stage === "c" ? "Your second home's payment is approved. Your third home is held for you, with your details already filled in." : "Your first home's payment is approved. Your second home is held for you, with your details already filled in.";
      }
      if (sstep === "done" && sp.c) $("mv-split-done").textContent = "All three homes are booked. You'll receive a confirmation email for each one.";
      const ref = BOOKING_REF_RE.test(c.text) ? BOOKING_REF_RE.exec(c.text)[1] : null;
      $("mv-done-manage").setAttribute("href", ref ? `manage.html#${ref}` : "manage.html"); show("mv-done", done);
      show("mv-nav", plan.mode !== "off" || SETTLED_SCREENS.includes(v.screen) || RESET_SCREENS.includes(v.screen)); show("mv-brand-note", $("mv-nav").hidden);
      show("mv-reset", RESET_SCREENS.includes(v.screen) || plan.mode === "paused");
      $("mv-refresh").hidden = (!v.canRefresh && !v.busy) || plan.mode === "auto" || SETTLED_SCREENS.includes(v.screen) || NO_REFRESH_SCREENS.includes(v.screen);
      const refreshOffered = !$("mv-refresh").hidden;
      $("mv-polling").textContent = plan.mode === "auto" ? WAIT_TEXT.auto : plan.mode === "paused" ? WAIT_TEXT.paused
        : v.polling ? "Checking automatically…" : v.pollStopped && !(v.notice && v.notice.level !== "info") ? stopLine(v.pollStopped, refreshOffered) : "";
      $("mv-restart").textContent = v.reset === "startNew" ? "Start a new booking…" : "Leave this booking on this device…";
      $("mv-reset-warn").textContent = v.reset === "startNew" ? "This clears this page only." : "This only clears this page. It does not cancel a booking or a payment, and this page will no longer be able to show its status.";
      const a = announcementFor({ ...v, title: c.title, notice: v.notice ? { ...v.notice, text: guestNoticeFor(v.notice) } : null }, announced);
      if (a) { announced = a.key; if (a.key !== null || $("mv-announce").textContent !== "") $("mv-announce").textContent = a.text; }
      // the guest already chose the stay on the property page: ask the server for the price once, without another click
      // GA1: one analytics event per checkout step (no guest details), so the owners can see how many start and finish
      if (typeof win.gtag === "function" && v.screen !== win.__mvGaStep) { win.__mvGaStep = v.screen; try { win.gtag("event", v.screen === "complete" ? "booking_complete" : "checkout_step", { step: v.screen, listing_id: stay ? stay.listingId : 0 }); } catch { /* analytics only */ } }
      if (v.screen === "create" && stay && !autoStarted && !v.busy && ctl) { autoStarted = true; win.setTimeout(() => ctl.create({ from: stay.from, to: stay.to, guests: stay.guests }), 0); }
    }
  };
  // the stay link is NOT a Stripe return hint: the controller sees a query only when it is one of the two hints (and strips only that)
  const nav = { assign: (u) => win.location.assign(u), search: () => (RETURN_HINTS.includes(realSearch) ? realSearch : ""), stripQuery: () => win.history.replaceState(null, "", win.location.pathname) };
  let storage; try { storage = win.sessionStorage; } catch { storage = null; }
  const store = createStore(storage || { getItem() { throw new Error("x"); }, setItem() { throw new Error("x"); }, removeItem() { throw new Error("x"); } });
  const config = { listingId: stay ? stay.listingId : 0, currency: "USD", termsVersion };
  const c = createController({ api: createApi(win.fetch.bind(win)), store, ui, timers: { setTimeout: win.setTimeout.bind(win), clearTimeout: win.clearTimeout.bind(win) }, nav, config });
  ctl = c;
  const form = (id) => new FormData($(id));
  const details = () => { const f = form("mv-details"); return { firstName: String(f.get("firstName")), lastName: String(f.get("lastName")), email: String(f.get("email")), phone: String(f.get("phone") || ""), accepted: $("mv-terms").checked,
    ...(!$("mv-plan").hidden && f.get("payPlan") === "deposit" ? { payPlan: "deposit" } : {}) }; };   // DEP1: only when the offer is shown and chosen
  $("mv-create").addEventListener("submit", (e) => { e.preventDefault(); if (stay) c.create({ from: stay.from, to: stay.to, guests: stay.guests }); });
  const emailEl = $("mv-details").querySelector('[name="email"]'), confirmEl = $("mv-details").querySelector('[name="emailConfirm"]');
  const checkEmails = () => { const ok = !confirmEl || emailsMatch(emailEl.value, confirmEl.value); if (confirmEl && typeof confirmEl.setCustomValidity === "function") confirmEl.setCustomValidity(ok || confirmEl.value === "" ? "" : EMAIL_MISMATCH); return ok; };
  const rememberEmail = () => { try { storage.setItem(SENT_TO_KEY, String(emailEl.value).trim()); } catch { /* shown only when it could be kept */ } };
  const forgetEmail = () => { try { storage.removeItem(SENT_TO_KEY); } catch { /* nothing kept */ } };
  const emailsOk = () => { if (checkEmails()) return true; if (typeof $("mv-details").reportValidity === "function") $("mv-details").reportValidity(); return false; };
  if (emailEl && confirmEl) { emailEl.addEventListener("input", checkEmails); confirmEl.addEventListener("input", checkEmails); }
  $("mv-details").addEventListener("submit", (e) => { e.preventDefault(); if (!emailsOk()) return; rememberEmail(); c.details(details()); });
  $("mv-pay-btn").addEventListener("click", () => c.pay());
  // SPLIT2: pay for home 2 (its payment page was opened before the guest left, so its dates are held; asking again reuses it)
  $("mv-split-btn").addEventListener("click", async () => {
    const sp = storage ? readSplit(storage) : null;
    const nx = splitNext(sp);
    if (!nx) return;
    const btn = $("mv-split-btn"); btn.disabled = true; $("mv-split-note").hidden = true;
    const r = await createApi(win.fetch.bind(win)).pay(nx.token);
    const url = r.kind === "reply" && r.http === 200 && r.body && typeof r.body.checkoutUrl === "string" && /^https:\/\/checkout\.stripe\.com\//.test(r.body.checkoutUrl) ? r.body.checkoutUrl : null;
    if (!url) {
      btn.disabled = false;
      const late = r.kind === "reply" && r.body && ["QUOTE_EXPIRED", "SESSION_EXPIRED_NOT_REUSABLE", "SESSION_NOT_REUSABLE", "NOT_READY_FOR_PAYMENT", "DATES_CLAIMED"].includes(r.body.code);
      $("mv-split-note").textContent = late ? (nx.stage === "c" ? SPLIT_LATE_TEXT_3 : SPLIT_LATE_TEXT) : (nx.stage === "c" ? "We couldn't open the payment page for your third home just now. Please try again in a moment." : "We couldn't open the payment page for your second home just now. Please try again in a moment.");
      $("mv-split-again").href = nx.link; $("mv-split-again").hidden = !late; $("mv-split-note").hidden = false; return;
    }
    if (!store.save({ token: nx.token, releaseRequested: false, detailsSaved: true, polls: [], uncertain: null }) || !writeSplit(storage, { ...sp, stage: nx.stage, at: Date.now() })) { btn.disabled = false; return; }
    win.location.assign(url);
  });
  // GV2: apply a gift voucher = price the same stay again with the code. A refused code: say why, and price the stay again without it.
  const vNote = (t) => { $("mv-voucher-note").textContent = t; $("mv-voucher-note").hidden = !t; };
  $("mv-voucher").addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = String(form("mv-voucher").get("voucherCode") || "").trim();
    if (!stay || !code || lastScreen !== "details") return;
    vNote(""); autoStarted = true; c.startOver();
    await c.create({ from: stay.from, to: stay.to, guests: stay.guests, voucherCode: code });
    const refused = lastNotice && typeof lastNotice.code === "string" && /^VOUCHER_/.test(lastNotice.code) ? lastNotice.code : null;
    if (refused) { await c.create({ from: stay.from, to: stay.to, guests: stay.guests }); vNote(voucherTextFor(refused)); }
    else if (hasVoucherLine(lastPrice)) vNote(VOUCHER_APPLIED);
  });
  $("mv-retry-btn").addEventListener("click", () => { if (c.state.retry === "details" && typeof $("mv-details").reportValidity === "function" && !$("mv-details").reportValidity()) return; if (c.state.retry === "details" && !emailsOk()) return; if (c.state.retry === "details") rememberEmail(); c.retryUncertain(details()); });
  $("mv-ack-create-btn").addEventListener("click", () => { if (win.confirm(globalThis.MV_LANG === "es" ? "Puede que exista una solicitud anterior. ¿Empezar una nueva solicitud de reserva de todos modos?" : "An earlier request may exist. Start a new booking request anyway?")) c.acknowledgeUncertainCreate(); });
  $("mv-refresh").addEventListener("click", () => c.refresh());
  // P4-1b: clear the finished booking from this tab (nothing is sent), then ask for the new stay's price
  $("mv-new-btn").addEventListener("click", () => { if (!stay || !offerNewStay(lastScreen, stay)) return; autoStarted = true; forgetEmail(); c.startOver(); c.create({ from: stay.from, to: stay.to, guests: stay.guests }); });
  $("mv-restart").addEventListener("click", () => { if (win.confirm(globalThis.MV_LANG === "es" ? "¿Quitar esta reserva de esta página? Esto no cancela ninguna reserva ni pago." : "Clear this booking from this page? This does not cancel a booking or a payment.")) { autoStarted = true; forgetEmail(); c.startOver(); } });
  c.init();
  return c;
}

if (typeof document !== "undefined" && document.getElementById("mv-app")) startApp(document, window).catch(() => {});
