// public/checkout-test.js — maraVilla direct-booking TEST checkout page (Stripe TEST mode only). The page itself never creates a
// reservation, captures or records anything: the server-side TEST pipeline runs separately on the server (scheduled TEST processing; never from
// this page). C98: the page shows "TEST booking confirmed" ONLY when the server's additive bookingProgress projection says "complete"
// together with status "confirmed"; a missing / malformed projection (e.g. an older server) fails closed to "not yet confirmed".
// Plain ES module, no dependency, no third-party resource. Talks ONLY to the same-origin intent API:
//   POST /api/checkout/intents            create (server prices the stay; returns a one-time bearer token)
//   POST /api/checkout/intent-step        {step:"details"|"pay"|"release"|"status"} with Authorization: Bearer <token>
// Rules: the token travels only in the Authorization header and is kept per tab in sessionStorage (with the minimum resume state);
// never in a URL, console, analytics or localStorage; no guest details are stored. One explicit click per write; an uncertain write
// is never retried. Automatic status reads are bounded (<= 24 per 10 minutes per tab + token, one request at a time) and stop on 429.
// Server strings are rendered as text only. The Stripe return query (?checkout=complete|cancelled) is a display hint, never evidence.

export const STORE_KEY = "mv-checkout-test-v1";
export const API = Object.freeze({ intents: "/api/checkout/intents", step: "/api/checkout/intent-step" });
export const POLL = Object.freeze({ windowMs: 10 * 60 * 1000, maxAuto: 24, intervalMs: 5000 });
export const REQUEST_TIMEOUT_MS = 15000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const STATUS_RE = /^[a-z_]{1,40}$/;
const CODE_RE = /^[A-Z0-9_]{1,64}$/;
const BOOKING_REF_RE = /^MV-[A-Z0-9]{6,10}$/;
/** C98: the server's closed bookingProgress stages (lib/checkout/intent-api-core.js BOOKING_STAGES); anything else is no projection */
export const PROGRESS_STAGES = Object.freeze(["not_paid", "processing", "payment_received_finalizing", "complete", "needs_review", "ended", "cancelled"]);
/** C118: the host's refund labels after a cancellation (a label only; the page never claims money arrived) */
export const REFUND_LABELS = Object.freeze(["pending", "none", "partial", "full"]);
/** a SAFE copy of the projection or null: a known stage; a booking ref ONLY with "complete" (and then required) */
export function safeProgress(p) {
  if (!p || typeof p !== "object" || Array.isArray(p) || typeof p.stage !== "string" || !PROGRESS_STAGES.includes(p.stage)) return null;
  if (p.stage === "complete") return typeof p.bookingRef === "string" && BOOKING_REF_RE.test(p.bookingRef) ? { stage: "complete", bookingRef: p.bookingRef } : null;
  if (p.stage === "cancelled") return REFUND_LABELS.includes(p.refundStatus)
    ? { stage: "cancelled", bookingRef: typeof p.bookingRef === "string" && BOOKING_REF_RE.test(p.bookingRef) ? p.bookingRef : null, refundStatus: p.refundStatus } : null;
  return { stage: p.stage, bookingRef: null };
}
export const UNCERTAIN_ACTIONS = Object.freeze(["create", "details", "pay", "release"]);

// ---------------------------------------------------------------------------------------------------------------------------------
// pure helpers

/** The pay step's redirect target: only an https URL on checkout.stripe.com (no credentials, no port). Else null. */
export function validateCheckoutUrl(u) {
  if (typeof u !== "string" || u.length > 2048) return null;
  let x; try { x = new URL(u); } catch { return null; }
  if (x.protocol !== "https:" || x.hostname !== "checkout.stripe.com" || x.port !== "" || x.username !== "" || x.password !== "") return null;
  return x.href;
}
/** the public statuses the accepted API can return (lib/checkout/intent-state.js publicStatus + "release_requested"); anything else is unreadable */
export const KNOWN_STATUSES = Object.freeze(["awaiting_details", "awaiting_payment", "processing", "release_requested", "unavailable_not_charged", "under_review",
  "expired", "payment_failed", "unavailable", "not_completed_not_charged", "confirmed", "booking_cancelled"]);
const safeStatus = (s) => (typeof s === "string" && STATUS_RE.test(s) && KNOWN_STATUSES.includes(s) ? s : null);
const safeCode = (c) => (typeof c === "string" && CODE_RE.test(c) ? c : "UNEXPECTED_REPLY");

/** Guest-facing description of a server status. `released` = this tab asked for a release earlier. "TEST booking confirmed" ONLY for status
 *  "confirmed" WITH a safe "complete" projection (C98); "confirmed" alone (payment captured or an older server) is never shown as complete. */
export function describe(status, { releaseRequested = false, progress = null } = {}) {
  switch (status) {
    case "awaiting_details": return { kind: "details", title: "Enter guest details", text: "Review the total below, then enter your guest details. Nothing is held yet." };
    case "awaiting_payment": return { kind: "pay", title: "Ready for TEST payment", text: "Next: continue to Stripe TEST Checkout and use a TEST card. If you have already returned from Stripe, use Refresh status instead of making another payment." };
    // "processing" is a COARSE public status (payment_authorized, reservation_pending, capture_unknown, ... all map to it): no positive
    // authorization / uncaptured claim can be made from it
    case "processing": return { kind: "authorized", title: "Processing — not a booking",
      text: "Still processing: this TEST booking is not confirmed yet. Keep this tab open. The remaining steps run on the server on a schedule, not from this page; use Refresh status to check again. Do not make another TEST payment. A TEST card authorization may be held; this status cannot show whether it has been captured or released. This page does not create a reservation or confirm a booking." };
    case "release_requested": return { kind: "releaseQueued", title: "Release requested — not released yet",
      text: "Your release request is queued, not finished. Next: wait for the test operator to run cleanup. Refresh status checks the result; it does not release the hold. The TEST hold stays until cleanup verifies the release." };
    case "unavailable_not_charged": return releaseRequested
      ? { kind: "released", title: "Release verified — not charged", text: "The server reports the TEST authorization released. A bank may still show a temporary hold for a while." }
      : { kind: "terminal", title: "Not charged", text: "The server reports this TEST intent closed without a charge." };
    case "under_review": return { kind: "review", title: "Owner review required — not confirmed",
      text: "The server could not prove the outcome, so this TEST booking is not confirmed (for example the release could not be verified). The TEST hold may still exist. Nothing more is sent from this page." };
    case "expired": return { kind: "terminal", title: "Expired", text: "This TEST intent or its Checkout session expired. No charge was made. You may start a new TEST booking." };
    case "payment_failed": return { kind: "terminal", title: "Payment failed", text: "Stripe did not authorize the TEST payment. You may start a new TEST booking." };
    case "unavailable": return { kind: "terminal", title: "Not available", text: "The server could not price or hold these dates." };
    case "not_completed_not_charged": return { kind: "terminal", title: "Not completed — not charged", text: "The server reports this TEST intent closed without a charge." };
    // C98: publicStatus "confirmed" covers BOTH payment_captured and confirmed; only the complete projection proves the booking finished
    case "confirmed": {
      const pg = safeProgress(progress);
      if (pg && pg.stage === "complete") return { kind: "complete", title: "TEST booking confirmed",
        text: `The server reports this TEST booking complete: the reservation is recorded and the TEST payment is received. Booking reference: ${pg.bookingRef}. This is a TEST booking; nothing more is needed from this page.` };
      if (pg && pg.stage === "payment_received_finalizing") return { kind: "finalizing", title: "TEST payment received — finalizing",
        text: "The server reports the TEST payment received, but the booking is not complete yet. Do not make another TEST payment. The remaining step runs on the server on a schedule, not from this page; use Refresh status to check again." };
      return { kind: "confirming", title: "Not yet confirmed — still processing",
        text: "The server has not reported this TEST booking as complete. Do not make another TEST payment. The remaining steps run on the server on a schedule, not from this page; use Refresh status later to check again." };
    }
    // C118: the host cancelled this booking (manually, in the property system). The refund is a SEPARATE label the host records; the page never
    // says money was returned unless the host recorded a refund, and never says when money arrives.
    case "booking_cancelled": {
      const pg = safeProgress(progress);
      if (!pg || pg.stage !== "cancelled") return { kind: "review", title: "Cancelled — details unavailable",
        text: "The server reports this TEST booking cancelled, but the details could not be read. Nothing more is sent from this page." };
      const refund = { pending: "Refund: not decided yet. The host reviews it under the cancellation policy; no refund has been recorded.",
        none: "Refund: the host recorded that no refund applies.", partial: "Refund: the host recorded a partial refund.",
        full: "Refund: the host recorded a full refund." }[pg.refundStatus];
      return { kind: "terminal", title: "TEST booking cancelled",
        text: `The host has cancelled this TEST booking${pg.bookingRef ? ` (booking reference ${pg.bookingRef})` : ""}. ${refund} Refunds are made by the host outside this page; this page cannot show when money arrives.` };
    }
    default: return { kind: "unexpected", title: "Unknown status", text: "The server returned a status this page does not know. Nothing more is sent automatically." };
  }
}
/** F3: client copy of the server's guest-details contract (lib/booking-db/repo.js validateGuest) + accepted terms. Checked BEFORE any
 *  details write (ordinary and explicit resend): an invalid form sends NOTHING. Returns null or a code. Guest data is never stored. */
// NAME1: the same rules as the server and the Hostaway reservation step (letters, spaces, . ' - ; e-mail in plain ASCII)
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M} .'-]{0,59}$/u;
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const PHONE_RE = /^[+0-9 ()-]{6,32}$/;
export function detailsProblem(f) {
  if (!f || typeof f !== "object") return "DETAILS_INVALID";
  if (typeof f.firstName !== "string" || !NAME_RE.test(f.firstName.trim())) return "FIRST_NAME_INVALID";
  if (typeof f.lastName !== "string" || !NAME_RE.test(f.lastName.trim())) return "LAST_NAME_INVALID";
  if (typeof f.email !== "string" || f.email.length > 254 || !EMAIL_RE.test(f.email.trim())) return "EMAIL_INVALID";
  if (f.phone && (typeof f.phone !== "string" || !PHONE_RE.test(f.phone.trim()))) return "PHONE_INVALID";
  if (f.accepted !== true) return "TERMS_NOT_ACCEPTED";
  return null;
}
const DETAILS_PROBLEM_TEXT = { FIRST_NAME_INVALID: "Enter your first name using letters only (spaces, hyphens and apostrophes are fine).", LAST_NAME_INVALID: "Enter your last name using letters only (spaces, hyphens and apostrophes are fine).", EMAIL_INVALID: "Enter a valid email address.",
  PHONE_INVALID: "Enter a valid phone number or leave it empty.", TERMS_NOT_ACCEPTED: "Accept the TEST terms first.", DETAILS_INVALID: "Complete the guest details." };
/** W2: "start new" wording ONLY when the rendered screen is exactly one where the server itself reports this TEST intent closed (terminal)
 *  or the release verified (released). Every other screen (lost, unreadable, review, unexpected, payWait, processing, releaseQueued, ...)
 *  keeps the explicit Forget / loss-of-access warning, even if an earlier status was terminal. Same local reset either way. */
// C99-F2: "complete" keeps Forget (the booking is active and its claim HELD: clearing the tab cancels nothing and loses this tab's checks)
export const resetFor = (screen) => (screen === "terminal" || screen === "released" ? "startNew" : "forget");
/** A1: what (if anything) the polite live region says for this render. One announcement per change of the displayed screen / title /
 *  notice code / notice sentence; busy and loading renders say nothing and do NOT consume the key (a change seen while busy is announced
 *  once settled); the create screen (explicit reset / no intent) clears the region and the key. Text = title (+ notice sentence) only:
 *  no support codes, price, guest data or bearer. */
export function announcementFor(v, prevKey) {
  if (v.screen === "create") return { key: null, text: "" };
  if (v.busy || v.screen === "loading") return null;
  const key = JSON.stringify([v.screen, v.title, v.notice ? v.notice.code : null, v.notice ? v.notice.text : null]);
  if (key === prevKey) return null;
  return { key, text: v.notice ? `${v.title}. ${v.notice.text}` : v.title };
}
/** W3: plain-language reasons for stopped automatic checks (the code is shown separately as a support code). Unknown codes get a
 *  neutral reason; a manual-Refresh hint is added ONLY when Refresh is actually offered (never on "lost"). */
export const STOP_TEXT = Object.freeze({ BUDGET: "Automatic checks paused to limit requests.",
  RATE_LIMITED: "Automatic checks stopped because the server asked this page to slow down.",
  STORAGE: "Automatic checks are off because this tab cannot save its progress.",
  UNREADABLE: "Automatic checks stopped because the last reply could not be read.",
  ERROR: "Automatic checks stopped after a failed status check." });
const STOP_HINT = Object.freeze({ BUDGET: " Use Refresh status to check again.", RATE_LIMITED: " Wait, then use Refresh status." });
export function stopLine(code, refreshOffered) {
  const reason = Object.prototype.hasOwnProperty.call(STOP_TEXT, code) ? STOP_TEXT[code] : "Automatic checks stopped.";
  return refreshOffered ? reason + (Object.prototype.hasOwnProperty.call(STOP_HINT, code) ? STOP_HINT[code] : " Use Refresh status.") : reason;
}
/** W3: support codes are diagnostics only: re-sanitized at render (fallback UNEXPECTED_REPLY), shown as text, never in instructions / announcements */
export const supportCode = (c) => (typeof c === "string" && CODE_RE.test(c) ? c : "UNEXPECTED_REPLY");
const POLL_KINDS = new Set(["pay", "releaseQueued"]);    // states worth re-reading automatically (after Stripe return / after a release request)

/** sessionStorage wrapper. Every access is guarded; `ok` is false when the browser refuses storage. Stores no guest data. */
export function createStore(storage) {
  const guard = (fn, dflt) => { try { return fn(); } catch { return dflt; } };
  return {
    load() {
      const raw = guard(() => storage.getItem(STORE_KEY), null);
      if (typeof raw !== "string") return null;
      const v = guard(() => JSON.parse(raw), null);
      if (!v || typeof v !== "object") return null;
      const uncertain = UNCERTAIN_ACTIONS.includes(v.uncertain) ? v.uncertain : null;
      if (!TOKEN_RE.test(v.token || "")) return uncertain === "create" && v.token === null ? { token: null, releaseRequested: false, detailsSaved: false, polls: [], uncertain } : null;
      return { token: v.token, releaseRequested: v.releaseRequested === true, detailsSaved: v.detailsSaved === true,
        polls: Array.isArray(v.polls) ? v.polls.filter(Number.isFinite).slice(-POLL.maxAuto) : [], uncertain };
    },
    save(s) {
      const v = JSON.stringify({ token: s.token ?? null, releaseRequested: s.releaseRequested === true, detailsSaved: s.detailsSaved === true, polls: (s.polls || []).slice(-POLL.maxAuto),
        uncertain: UNCERTAIN_ACTIONS.includes(s.uncertain) ? s.uncertain : null });
      return guard(() => { storage.setItem(STORE_KEY, v); return storage.getItem(STORE_KEY) === v; }, false);
    },
    clear() { return guard(() => { storage.removeItem(STORE_KEY); return true; }, false); }
  };
}

/** Same-origin JSON API. -> { kind:"reply", http, body } | { kind:"unknown" } (network / timeout / unreadable reply). */
export function createApi(fetchFn, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  async function post(path, body, token) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetchFn(path, { method: "POST", headers, body: JSON.stringify(body), credentials: "omit", cache: "no-store", referrerPolicy: "same-origin",   // NOT "no-referrer": Safari / Firefox then send `Origin: null` on a same-origin POST and the API refuses it (ORIGIN_NOT_ALLOWED)
       
        redirect: "error", mode: "same-origin", signal: AbortSignal.timeout(timeoutMs) });
    } catch { return { kind: "unknown" }; }
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (!Number.isInteger(res.status) || json === null || typeof json !== "object") return { kind: "unknown", http: res.status };
    return { kind: "reply", http: res.status, body: json };
  }
  return {
    create: (stay) => post(API.intents, stay, null),
    details: (token, d) => post(API.step, { step: "details", ...d, ...(globalThis.MV_LANG === "es" ? { lang: "es" } : {}) }, token),   // ES3: e-mails in the guest's language
    pay: (token) => post(API.step, { step: "pay" }, token),
    release: (token) => post(API.step, { step: "release" }, token),
    status: (token) => post(API.step, { step: "status" }, token)
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// controller (DOM-free; the page binds it to elements below)

/**
 * createController({ api, store, ui, timers, nav, config, now })
 *   ui.render(view)   view = { screen, title, text, price?, notice?, polling, busy, canRefresh, latch, retry, canPay, ... }
 *   timers: { setTimeout, clearTimeout }   nav: { assign(url), search(), stripQuery() }   config: { listingId, currency, termsVersion }
 * Uncertainty latch (R-UI1): a write whose outcome is unknown (network / timeout / unreadable reply / HTTP 5xx or 408) latches that
 * action per tab (persisted where storage works). The same action is never sent again by its ordinary button; only a status that PROVES
 * the action resolved clears it, or an explicit control: "acknowledge" for an unknown create, an explicit resend for details / release
 * once a fresh status shows the server still allows that step (both are refused by the server in any other state).
 */
export function createController({ api, store, ui, timers, nav, config, now = () => Date.now() }) {
  let st = store.load();                // { token|null, releaseRequested, polls, uncertain } | null
  let busy = false; let pollTimer = null; let stopped = null; let last = null; let notice = null; let price = null; let returned = false;
  let payOptions = null; let payPlan = null;   // DEP1: the deposit offer (before details) and the chosen deposit (after); null = full payment as before
  let retry = null;                     // the latched action a FRESH status shows may be explicitly resent ("details" | "release")
  let unreadable = false;               // the LAST status reply carried no recognised status: nothing is claimed about the current state
  let progress = null;                  // C98: the SAFE bookingProgress of the LAST recognised reply (replaced with every status-bearing reply)
  // Release confirmation (two-step, never persisted): `armed` binds the confirmation to the bearer it was opened for. Arming sends nothing;
  // ANY operation start (once), status / error change, latch, unreadable state, busy, token change or reset disarms it.
  let armed = null;
  // F1: this page load returned from Stripe with the "complete" hint. While the server still says awaiting_payment, Pay is NOT offered again
  // (no automatic re-enable when the read budget ends). In-memory only: a reload (query already stripped) forgets it — not durable prevention.
  let returnedComplete = false;
  // F2: status-read failure state, kept across renders until the next successful read ("failed") or an explicit reset ("lost" = HTTP 401)
  let lost = false; let statusFailed = false;
  const storageOk = () => (st ? store.save(st) : true);
  const latch = () => (st && st.uncertain) || null;

  /** the ONE release-eligibility predicate (arm, confirm and the view): bound token, current processing status shown as "authorized", no
   *  latch, no unreadable state, not busy. The server stays authoritative; this only decides whether the page may offer the request. */
  function releaseEligible() {
    if (!st || !st.token || latch() || unreadable || busy || lost) return false;
    const effective = last === "awaiting_details" && st.detailsSaved ? "awaiting_payment" : last;
    return effective === "processing" && describe(effective, { releaseRequested: st.releaseRequested, progress }).kind === "authorized";
  }
  /** F1: the ONE pay-eligibility predicate (view canPay AND pay()). Initial unpaid checkout: status awaiting_payment (incl. a verified
   *  details reply). Details-latch recovery: an uncertain details write whose fresh status still allows the step. Never while waiting for
   *  Stripe's result after a "complete" return, never when lost / unreadable / busy / any other latch. */
  function payEligible() {
    if (!st || !st.token || busy || unreadable || lost) return false;
    if (returnedComplete) return false;              // the completed-return guard DOMINATES every pay path, incl. the details-latch recovery
    const effective = last === "awaiting_details" && st.detailsSaved ? "awaiting_payment" : last;
    if (latch() === "details") return retry === "details";
    if (latch() !== null) return false;
    return effective === "awaiting_payment";
  }
  function view(extra = {}) {
    let focus = extra.focus;
    if (armed && (!releaseEligible() || !st || armed.token !== st.token)) { armed = null; if (!focus) focus = "fallback"; }   // auto-dismiss
    // the accepted API reports details_collected as "awaiting_details": a VERIFIED details reply in this tab (session flag) moves the page on
    const effective = last === "awaiting_details" && st && st.detailsSaved ? "awaiting_payment" : last;
    const d = effective && !unreadable ? describe(effective, { releaseRequested: st && st.releaseRequested, progress }) : null;
    const waitingPay = !!d && d.kind === "pay" && returnedComplete;   // any latch included: never a "Ready for payment" screen after a complete return
    const screen = latch() === "create" && !(st && st.token) ? "createUncertain" : lost ? "lost" : unreadable ? "unreadable"
      : st ? (waitingPay ? "payWait" : d ? d.kind : statusFailed && !busy ? "notChecked" : "loading") : "create";
    const title = screen === "createUncertain" ? "TEST intent outcome unknown" : screen === "lost" ? "This tab can no longer check this TEST booking"
      : screen === "unreadable" ? "Status not confirmed" : screen === "payWait" ? "Waiting for the TEST payment result" : screen === "notChecked" ? "Status not checked"
      : d ? d.title : st ? "Checking status…" : "Start a TEST booking";
    const text = screen === "createUncertain" ? "A create request may or may not have reached the server. This tab has no way to look it up. Acknowledge before starting another TEST booking (a second TEST intent may then exist)."
      : screen === "lost" ? "This tab has lost access to the TEST booking's status: the server no longer accepts this tab's access, so this page cannot check the booking, pay or request a release, and it cannot determine the outcome. Nothing more is sent from this tab. This says nothing about whether a TEST hold or payment exists; the owner must review this TEST booking."
      : screen === "unreadable" ? "The server's last reply did not contain a recognised status, so this page claims nothing about the current state. Nothing is sent automatically; use Refresh status."
      : screen === "payWait" ? "You returned from Stripe. Returning from Stripe proves neither a payment nor a booking, and the server has not reported a result yet, so nothing is known about the payment from this page. Payment is not offered again here. The server's scheduled checks may be delayed. Refresh status only reads the current status; if this does not change, contact the owner."
      : screen === "notChecked" ? "The status check did not succeed (for example too many requests or a server error). This page claims nothing about the current state. Wait, then use Refresh status."
      : d ? d.text : "";
    ui.render({ screen, title, text, price, payOptions, payPlan, notice, busy, polling: pollTimer !== null, pollStopped: lost ? null : stopped,   // lost: no "use Refresh" hint (Refresh is not offered)
      canRefresh: !!(st && st.token) && !busy && !lost,
      latch: latch(), retry: lost || waitingPay ? null : retry, canPay: payEligible(),   // payWait: only Refresh (the details form is not shown there)
      termsVersion: config.termsVersion || null, listingId: config.listingId, currency: config.currency,
      canRequestRelease: releaseEligible(), confirmingRelease: armed !== null,
      // W2: "start new" wording ONLY where the server itself reports this TEST intent closed (terminal) or the release verified (released);
      // every unknown / review / waiting / lost state keeps the explicit Forget warning
      ...extra, reset: resetFor(extra.screen || screen), focus: focus || null });
  }
  /** notices: `forStatus` ties an action / hint notice to the status it was issued for; a newer authoritative status clears it */
  const setNotice = (n, forStatus) => { notice = n ? { ...n, forStatus } : null; };
  async function once(fn) {                     // concurrency cap 1; buttons are disabled while busy
    if (busy) return null;
    armed = null;                               // any operation (refresh, poll, write) disarms a pending release confirmation first
    busy = true; view();
    try { return await fn(); } finally { busy = false; }
  }
  const uncertainReply = (r) => r.kind === "unknown" || r.http >= 500 || r.http === 408;
  function setLatch(action) {
    if (!st) st = { token: null, releaseRequested: false, detailsSaved: false, polls: [], uncertain: null };
    st.uncertain = action; retry = null; store.save(st);
  }
  function clearLatch() { if (st) { st.uncertain = null; store.save(st); } retry = null; }
  /** does a fresh status PROVE the latched action resolved? (awaiting_payment proves nothing about an unknown pay) */
  function resolveLatch(s) {
    const a = latch();
    if (!a || s === null || !KNOWN_STATUSES.includes(s)) return;      // only a RECOGNISED status can prove anything
    if (a === "create") { clearLatch(); if (notice && notice.latch) notice = null; return; }   // any recognised status proves the intent exists
    const resolved = a === "details" ? !["awaiting_details"].includes(s) : a === "pay" ? !["awaiting_payment", "awaiting_details"].includes(s) : a === "release" ? s !== "processing" : false;
    if (resolved) { clearLatch(); if (notice && notice.latch) notice = null; return; }
    retry = a === "details" || a === "release" ? a : null;      // still in the step's state: an EXPLICIT resend may be offered (never for pay)
  }
  function priceFrom(p) {
    if (!p || typeof p !== "object" || !Number.isSafeInteger(p.totalMinor) || typeof p.currency !== "string") return null;
    const lines = Array.isArray(p.lines) ? p.lines.slice(0, 20).filter((l) => l && typeof l.label === "string" && Number.isSafeInteger(l.amountMinor))
      .map((l) => ({ label: l.label.slice(0, 120), amountMinor: l.amountMinor })) : [];
    return { currency: p.currency.slice(0, 3), totalMinor: p.totalMinor, lines };
  }
  // DEP1: strictly shaped copies of the server's deposit offer / chosen plan (anything malformed = none = full payment)
  const dateOk = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
  function optionsFrom(o) {
    if (!o || typeof o !== "object" || o.depositAvailable !== true || !o.deposit || typeof o.deposit !== "object") return null;
    const d = o.deposit;
    if (!Number.isSafeInteger(d.nowMinor) || !Number.isSafeInteger(d.balanceMinor) || d.nowMinor <= 0 || d.balanceMinor <= 0 || !dateOk(d.balanceDueOn)) return null;
    return { depositAvailable: true, deposit: { nowMinor: d.nowMinor, balanceMinor: d.balanceMinor, balanceDueOn: d.balanceDueOn } };
  }
  function planFrom(o) {
    if (!o || typeof o !== "object" || o.plan !== "deposit" || !Number.isSafeInteger(o.paidNowMinor) || !Number.isSafeInteger(o.balanceMinor) || !dateOk(o.balanceDueOn)) return null;
    return { plan: "deposit", paidNowMinor: o.paidNowMinor, balanceMinor: o.balanceMinor, balanceDueOn: o.balanceDueOn };
  }
  function absorb(r) {                          // a status-bearing reply
    const s = safeStatus(r.body && r.body.status);
    if (s) { last = s; progress = safeProgress(r.body && r.body.bookingProgress); }   // status + projection change TOGETHER (never a stale mix)
    const p = priceFrom(r.body && r.body.price);
    if (p) price = p;
    const o = optionsFrom(r.body && r.body.payOptions); if (o) payOptions = o;
    const pp = planFrom(r.body && r.body.payPlan); if (pp) payPlan = pp;
    return s;
  }
  function stopPolling(reason) { if (pollTimer !== null) timers.clearTimeout(pollTimer); pollTimer = null; stopped = reason; }
  function autoBudgetLeft() {
    if (!st || !st.token) return 0;
    const t = now(); st.polls = st.polls.filter((x) => t - x < POLL.windowMs);
    return POLL.maxAuto - st.polls.length;
  }
  function schedule() {
    if (pollTimer !== null || !st || !st.token || !last) return;
    const kind = describe(last, { releaseRequested: st.releaseRequested, progress }).kind;
    // waiting for the authorization is worth re-reading only after a return from Stripe; a queued release always is
    if (!POLL_KINDS.has(kind) || (kind === "pay" && !returned) || latch() !== null) { stopped = null; return; }
    if (autoBudgetLeft() <= 0) { stopped = "BUDGET"; return; }
    pollTimer = timers.setTimeout(async () => { pollTimer = null; await readStatus({ auto: true }); }, POLL.intervalMs);
  }
  /** one status read; `auto` reads consume the persisted per-tab budget (and are skipped if storage cannot persist it) */
  async function readStatus({ auto = false } = {}) {
    if (!st || !st.token || lost) return;
    if (auto) {
      if (autoBudgetLeft() <= 0) { stopped = "BUDGET"; view(); return; }
      st.polls.push(now());
      if (!store.save(st)) { st.polls.pop(); stopped = "STORAGE"; view(); return; }   // a budget that cannot persist is never used
    }
    const r = await once(() => api.status(st.token));
    if (r === null) return;
    if (r.kind === "unknown") { statusFailed = false; stopPolling("UNREADABLE"); last = null; progress = null; unreadable = true; retry = null; setNotice({ level: "warn", code: "STATUS_UNREADABLE", text: "The server's status could not be read. Use Refresh status." }); view(); return; }
    // C99-F1: a FAILED read never keeps showing a completion / payment-received projection (or a bare "confirmed"): that state is no longer
    // current, so the page claims nothing (notChecked) until a fresh valid read — it does NOT claim the booking failed or was cancelled
    const dropConfirmed = () => { progress = null; if (last === "confirmed") last = null; };
    if (r.http === 429) { dropConfirmed(); stopPolling("RATE_LIMITED"); statusFailed = true; setNotice({ level: "warn", code: "RATE_LIMITED", text: "Too many requests. Automatic status checks stopped; wait, then use Refresh status." }); view(); return; }
    if (r.http === 401) { stopPolling("UNAUTHORIZED"); lost = true; armed = null; retry = null;
      setNotice({ level: "error", code: "UNAUTHORIZED", text: "This tab's TEST booking access is no longer accepted by the server." }); last = null; progress = null; view(); return; }
    if (r.http !== 200) { dropConfirmed(); stopPolling("ERROR"); statusFailed = true; setNotice({ level: "warn", code: safeCode(r.body.code), text: "The status check failed. Use Refresh status." }); view(); return; }
    const s = absorb(r);
    if (s === null) {                             // HTTP 200 without a recognised status: no proof, no previous label reused
      stopPolling("UNREADABLE"); last = null; progress = null; unreadable = true; retry = null;
      setNotice({ level: "warn", code: "STATUS_UNRECOGNISED", text: "The server's reply did not contain a recognised status. Use Refresh status." }); view(); return;
    }
    unreadable = false; stopped = null; statusFailed = false;
    if (notice && !notice.latch) {               // stale action / hint notices never contradict a newer authoritative status
      if (notice.forStatus === undefined) notice = { ...notice, forStatus: s };
      else if (notice.forStatus !== s) notice = null;
    }
    resolveLatch(s);
    view(); schedule(); view();
  }
  const uncertainNotice = (code, what) => setNotice({ level: "warn", code, latch: true,
    text: `It is unknown whether the ${what} took effect (no reply, an unreadable reply, or a server error). It will not be sent again from this button. Use Refresh status.` });

  async function sendDetails(d) {
    const r = await once(() => api.details(st.token, d));
    if (r === null) return;
    if (uncertainReply(r)) { setLatch("details"); uncertainNotice("DETAILS_UNCERTAIN", "details request"); view(); return; }
    if (r.http >= 200 && r.http < 300) {
      // accepted success shape: 200 { status: "awaiting_details" } (details_collected); anything else may follow an applied write
      if (r.http !== 200 || safeStatus(r.body.status) !== "awaiting_details") { setLatch("details"); uncertainNotice("DETAILS_REPLY_UNEXPECTED", "details request"); view(); return; }
      absorb(r); st.detailsSaved = true; clearLatch(); setNotice(null); view(); return;
    }
    setNotice({ level: "warn", code: safeCode(r.body.code), text: "The server refused the details (a definite refusal)." }); view();
  }
  async function sendRelease() {
    const r = await once(() => api.release(st.token));
    if (r === null) return;
    if (uncertainReply(r)) { setLatch("release"); uncertainNotice("RELEASE_UNCERTAIN", "release request"); view(); return; }
    if (r.http === 404 || (r.http === 400 && r.body.code === "UNKNOWN_STEP")) { setNotice({ level: "warn", code: "RELEASE_NOT_ENABLED", text: "Release requests are not enabled on this deployment." }); view(); return; }
    if (r.http >= 200 && r.http < 300) {
      // accepted success shape: 202 { status: <recognised>, release: "REQUESTED" }; anything else may follow an applied request
      if (r.http !== 202 || r.body.release !== "REQUESTED" || safeStatus(r.body.status) === null) { setLatch("release"); uncertainNotice("RELEASE_REPLY_UNEXPECTED", "release request"); view(); return; }
    } else { setNotice({ level: "warn", code: safeCode(r.body.code), text: "The server refused the release request (a definite refusal)." }); view(); return; }
    st.releaseRequested = true; clearLatch();
    const s = absorb(r); setNotice({ level: "info", code: "RELEASE_REQUESTED", text: "Release requested. It is queued, not done." }, s); view(); schedule(); view();
  }
  const detailsBody = ({ firstName, lastName, email, phone, payPlan: plan }) => ({ firstName, lastName, email, termsVersion: config.termsVersion, ...(phone ? { phone } : {}),
    ...(plan === "deposit" && payOptions ? { payPlan: "deposit" } : {}) });   // DEP1: only when offered and chosen

  return {
    get state() { return { st, last, busy, polling: pollTimer !== null, stopped, notice, retry }; },
    /** page load / Stripe return: show the hint as text only, strip the query, read status once if this tab has a token */
    async init() {
      const q = nav.search();
      const hint = q === "?checkout=complete" ? "complete" : q === "?checkout=cancelled" ? "cancelled" : null;
      if (q) nav.stripQuery();
      returned = hint !== null; returnedComplete = hint === "complete";
      if (hint) setNotice({ level: "info", code: hint === "complete" ? "RETURNED_COMPLETE" : "RETURNED_CANCELLED",
        text: hint === "complete" ? "You returned from Stripe. This is only a hint: the page now asks the server what actually happened." : "You left Stripe Checkout without paying (hint only). Checking the server…" });
      if (latch() === "create" && !st.token) { setNotice({ level: "warn", code: "CREATE_UNCERTAIN", latch: true, text: "The previous create request's outcome is unknown." }); view(); return; }
      if (latch()) uncertainNotice(`${latch().toUpperCase()}_UNCERTAIN`, `${latch()} request`);
      if (!st) { view(); return; }
      view();
      await readStatus({ auto: true });               // EVERY page-load / Stripe-return read is automatic (budgeted); a latched tab never polls on
    },
    async create({ from, to, guests, voucherCode }) {
      if (st) return;                              // never a second intent while this tab holds one (or an unknown create)
      // GV2: an optional gift voucher code; the server checks it and prices it (never a browser amount)
      const r = await once(() => api.create({ listingId: config.listingId, from, to, guests, ...(typeof voucherCode === "string" && voucherCode ? { voucherCode } : {}) }));
      if (r === null) return;
      if (uncertainReply(r)) { setLatch("create"); setNotice({ level: "error", code: "CREATE_UNCERTAIN", latch: true, text: "It is unknown whether a TEST intent was created. Nothing is retried." }); view(); return; }
      if (r.http < 200 || r.http >= 300) { setNotice({ level: "warn", code: safeCode(r.body.code), text: "The server refused the request (a definite refusal)." }); view(); return; }
      // accepted success shape: 201 { token, status: "awaiting_details", price }; a 2xx without a valid bearer / status may follow a created intent
      const tok = r.http === 201 && TOKEN_RE.test(r.body.token || "") ? r.body.token : null;
      if (!tok) { setLatch("create"); setNotice({ level: "error", code: "CREATE_REPLY_UNEXPECTED", latch: true, text: "The server's reply was not a usable create result; a TEST intent may exist. Nothing is retried." }); view(); return; }
      st = { token: tok, releaseRequested: false, detailsSaved: false, polls: [], uncertain: null };
      if (absorb(r) !== "awaiting_details") {      // bearer kept for SAFE status reads; only a recognised status resolves it
        st.uncertain = "create"; store.save(st); last = null; progress = null;
        setNotice({ level: "warn", code: "CREATE_REPLY_UNEXPECTED", latch: true, text: "The create reply had no recognised status. Use Refresh status; nothing is resent." }); view(); return;
      }
      if (!store.save(st)) setNotice({ level: "error", code: "STORAGE_UNAVAILABLE", text: "This tab cannot remember the TEST booking, so returning from Stripe could not resume it. Payment is disabled in this tab." });
      else setNotice(null);
      view();
    },
    /** explicit reset after an unknown create: the guest acknowledges a possible prior TEST intent */
    acknowledgeUncertainCreate() { if (latch() !== "create") return; armed = null; lost = false; statusFailed = false; store.clear(); st = null; last = null; progress = null; price = null; payOptions = null; payPlan = null; setNotice(null); view(); },
    async details(form) {
      if (!st || !st.token || latch() || unreadable) return;
      if (!config.termsVersion) { setNotice({ level: "error", code: "TERMS_NOT_CONFIGURED", text: "This TEST page has no terms version configured; details cannot be sent." }); view(); return; }
      if (lost) return;
      const bad = detailsProblem(form);
      if (bad) { setNotice({ level: "warn", code: bad, text: DETAILS_PROBLEM_TEXT[bad] }); view(); return; }   // zero writes
      await sendDetails(detailsBody(form));
    },
    async pay() {
      if (!payEligible()) return;                    // F1: the same predicate as the view's canPay
      if (!storageOk()) { setNotice({ level: "error", code: "STORAGE_UNAVAILABLE", text: "This tab cannot remember the TEST booking; payment stays disabled." }); view(); return; }
      const r = await once(() => api.pay(st.token));
      if (r === null) return;
      if (uncertainReply(r)) { setLatch("pay"); uncertainNotice("PAY_UNCERTAIN", "payment start (a Checkout session may have been prepared)"); view(); return; }
      if (r.http < 200 || r.http >= 300) {
        if (r.http === 409 && r.body.code === "NOT_READY_FOR_PAYMENT" && latch() === "details") {   // a definite refusal PROVES the details were not saved
          st.detailsSaved = false; clearLatch(); setNotice({ level: "warn", code: "DETAILS_NOT_SAVED", text: "The server says the details are not saved yet. Enter them again." }); view(); return;
        }
        setNotice({ level: "warn", code: safeCode(r.body.code), text: "The server refused to start payment (a definite refusal)." }); view(); return;
      }
      const url = r.http === 200 ? validateCheckoutUrl(r.body.checkoutUrl) : null;
      if (!url) {                                   // 2xx without a usable Stripe URL: a session may exist; never opened, never resent
        setLatch("pay"); setNotice({ level: "error", code: "CHECKOUT_URL_REFUSED", latch: true, text: "The reply carried no usable Stripe Checkout address; this page opens nothing and will not request payment again. Use Refresh status." }); view(); return;
      }
      if (latch() === "details") clearLatch();     // a prepared Checkout proves the details were saved
      st.detailsSaved = true; store.save(st);
      absorb(r); view({ screen: "redirecting" });
      nav.assign(url);
    },
    /** step 1 of 2: open the reversible release confirmation. Sends NOTHING. */
    armRelease() {
      if (!releaseEligible()) return;
      armed = { token: st.token }; view({ focus: "releaseConfirm" });
    },
    /** cancel the confirmation (button / Escape). Sends NOTHING; focus returns to the release trigger. */
    cancelRelease() {
      if (!armed) return;
      armed = null; view({ focus: "releaseTrigger" });
    },
    /** step 2 of 2: the armed state is consumed synchronously BEFORE any send, so a double confirm sends once */
    async confirmRelease() {
      const a = armed; armed = null;
      if (!a || !st || a.token !== st.token || !releaseEligible()) { view(); return; }
      await sendRelease();
    },
    /** compatibility alias: arm-only (never a one-click send) */
    release() { this.armRelease(); },
    /** explicit resend of a latched details / release AFTER a fresh status showed the server still allows that step */
    async retryUncertain(form) {
      if (!st || !st.token || unreadable || lost || !retry || retry !== latch()) return;
      if (retry === "details") {
        if (!config.termsVersion) { setNotice({ level: "error", code: "TERMS_NOT_CONFIGURED", text: "This TEST page has no terms version configured; details cannot be sent." }); view(); return; }
        const bad = detailsProblem(form);            // F3: an invalid resend sends NOTHING; latch and token are kept so the guest can correct it
        if (bad) { setNotice({ level: "warn", code: bad, latch: true, text: DETAILS_PROBLEM_TEXT[bad] }); view(); return; }
        await sendDetails(detailsBody(form));
      } else if (retry === "release") await sendRelease();
    },
    async refresh() { stopPolling(null); await readStatus({ auto: false }); },
    startOver() { armed = null; lost = false; statusFailed = false; returnedComplete = false; stopPolling(null); store.clear(); st = null; last = null; progress = null; price = null; payOptions = null; payPlan = null; retry = null; unreadable = false; setNotice(null); view(); }
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// DOM binding (only when loaded by checkout-test.html)

function formatMoney(minor, currency) {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(minor / 100); } catch { return `${(minor / 100).toFixed(2)} ${currency}`; }
}
export function startApp(doc, win) {
  const $ = (id) => doc.getElementById(id);
  const root = $("mv-test-app");
  const config = { listingId: Number(root.dataset.listingId), currency: root.dataset.currency, termsVersion: (doc.querySelector('meta[name="mv-test-terms-version"]') || {}).content || "" };
  const show = (id, on) => { $(id).hidden = !on; };
  let announced = null; let resetKind = "forget";
  const ui = {
    render(v) {
      $("mv-title").textContent = v.title; $("mv-text").textContent = v.text;
      $("mv-listing").textContent = `Listing ${v.listingId} (${v.currency})`;
      const n = $("mv-notice");
      n.textContent = v.notice ? v.notice.text : ""; n.dataset.level = v.notice ? v.notice.level : ""; n.hidden = !v.notice;
      const codes = [...new Set([v.notice && v.notice.code, v.pollStopped].filter((c) => c != null).map(supportCode))];
      $("mv-diag").textContent = codes.length ? `Support code: ${codes.join(", ")}` : ""; $("mv-diag").hidden = !codes.length;   // W3: diagnostic, not an instruction
      const p = $("mv-price"); p.replaceChildren();
      if (v.price) {
        for (const l of v.price.lines) { const li = doc.createElement("li"); li.textContent = `${l.label}: ${formatMoney(l.amountMinor, v.price.currency)}`; p.append(li); }
        const t = doc.createElement("li"); t.className = "total"; t.textContent = `Total (server price, TEST): ${formatMoney(v.price.totalMinor, v.price.currency)}`; p.append(t);
      }
      show("mv-create", v.screen === "create"); show("mv-details", v.screen === "details"); show("mv-pay", v.screen === "pay" || (v.retry === "details" && v.canPay));
      show("mv-release", v.screen === "authorized"); show("mv-release-trigger", !v.confirmingRelease); show("mv-release-confirm", v.confirmingRelease === true);
      show("mv-forget", !["create", "loading", "redirecting", "createUncertain"].includes(v.screen));
      show("mv-ack-create", v.screen === "createUncertain");
      const rb = $("mv-retry-btn"); rb.hidden = !v.retry;
      rb.textContent = v.retry === "release" ? "Send the release request again (the server treats a repeat as the same request)"
        : v.retry === "details" ? "Send the details again (the earlier attempt may have been saved)" : "";
      $("mv-terms-label").textContent = v.termsVersion ? `I accept the TEST terms, version ${v.termsVersion}.` : "TEST page not configured: no terms version.";
      $("mv-terms").disabled = !v.termsVersion;
      // a latched (uncertain) action keeps its ordinary button disabled; only Refresh, the explicit resend / acknowledgement and Forget stay usable
      const latched = { "mv-details-submit": "details", "mv-pay-btn": "pay", "mv-release-btn": "release", "mv-create-submit": "create" };
      for (const b of doc.querySelectorAll("button")) {
        b.disabled = v.busy || (b.id === "mv-details-submit" && !v.termsVersion) || (latched[b.id] !== undefined && v.latch === latched[b.id])
          || (b.id === "mv-pay-btn" && !v.canPay)
          || ((b.id === "mv-release-btn" || b.id === "mv-release-yes") && !v.canRequestRelease) || (b.id === "mv-release-keep" && v.busy);
      }
      $("mv-refresh").hidden = !v.canRefresh && !v.busy;
      // focus moves ONLY on an explicit release-confirmation transition, or when focus would otherwise sit in hidden content
      const visible = (el) => el && !el.closest("[hidden]");
      if (v.focus === "releaseConfirm") $("mv-release-keep").focus();
      else if (v.focus === "releaseTrigger" && visible($("mv-release-btn"))) $("mv-release-btn").focus();
      if (v.focus || (doc.activeElement && doc.activeElement !== doc.body && !visible(doc.activeElement))) {
        if (!visible(doc.activeElement) || doc.activeElement === doc.body) (visible($("mv-refresh")) && !$("mv-refresh").disabled ? $("mv-refresh") : $("mv-title")).focus();
      }
      const refreshOffered = v.canRefresh || v.busy;               // the same rule as the Refresh button's visibility below
      $("mv-polling").textContent = v.polling ? "Checking the server automatically…"
        : v.pollStopped && !(v.notice && v.notice.level !== "info") ? stopLine(v.pollStopped, refreshOffered) : "";   // a warn / error notice already says it
      // W2: reset wording by server-reported state (same startOver; nothing is sent)
      $("mv-restart").textContent = v.reset === "startNew" ? "Start a new TEST booking…" : "Forget this TEST booking in this tab…";
      $("mv-forget-warn").textContent = v.reset === "startNew" ? "This only clears this tab. Nothing is sent to the server, and its record of this TEST intent stays as it is."
        : "Forget only clears this tab. It does not cancel the TEST booking or release any TEST hold, and this tab will then no longer be able to check it or request a release.";
      resetKind = v.reset;
      // A1: one polite announcement per CHANGE of screen / title / notice code; never on repeated polls or busy renders; no codes, no price
      const a = announcementFor(v, announced);                    // A1 (no focus change)
      if (a) { announced = a.key; if (a.key !== null || $("mv-announce").textContent !== "") $("mv-announce").textContent = a.text; }
    }
  };
  const nav = { assign: (u) => win.location.assign(u), search: () => win.location.search, stripQuery: () => win.history.replaceState(null, "", win.location.pathname) };
  let storage; try { storage = win.sessionStorage; } catch { storage = null; }
  const store = createStore(storage || { getItem() { throw new Error("x"); }, setItem() { throw new Error("x"); }, removeItem() { throw new Error("x"); } });
  const c = createController({ api: createApi(win.fetch.bind(win)), store, ui, timers: { setTimeout: win.setTimeout.bind(win), clearTimeout: win.clearTimeout.bind(win) }, nav, config });
  const form = (id) => new FormData($(id));
  $("mv-create").addEventListener("submit", (e) => { e.preventDefault(); const f = form("mv-create"); c.create({ from: String(f.get("from")), to: String(f.get("to")), guests: Number(f.get("guests")) }); });
  $("mv-details").addEventListener("submit", (e) => { e.preventDefault(); const f = form("mv-details");
    c.details({ firstName: String(f.get("firstName")), lastName: String(f.get("lastName")), email: String(f.get("email")), phone: String(f.get("phone") || ""), accepted: $("mv-terms").checked }); });
  $("mv-pay-btn").addEventListener("click", () => c.pay());
  $("mv-release-btn").addEventListener("click", () => c.armRelease());
  $("mv-release-keep").addEventListener("click", () => c.cancelRelease());
  $("mv-release-yes").addEventListener("click", () => c.confirmRelease());
  $("mv-release-confirm").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); c.cancelRelease(); } });
  $("mv-retry-btn").addEventListener("click", () => {
    if (c.state.retry === "details" && typeof $("mv-details").reportValidity === "function" && !$("mv-details").reportValidity()) return;   // F3 (the controller re-checks)
    const f = form("mv-details");
    c.retryUncertain({ firstName: String(f.get("firstName")), lastName: String(f.get("lastName")), email: String(f.get("email")), phone: String(f.get("phone") || ""), accepted: $("mv-terms").checked }); });
  $("mv-ack-create-btn").addEventListener("click", () => { if (win.confirm("A previous TEST intent may exist. Start a new TEST booking anyway?")) c.acknowledgeUncertainCreate(); });
  $("mv-refresh").addEventListener("click", () => c.refresh());
  $("mv-restart").addEventListener("click", () => { if (win.confirm(resetKind === "startNew" ? "Start a new TEST booking in this tab? This only clears this tab; nothing is sent to the server and its record of this TEST intent stays as it is."
    : "Forget this TEST booking in this tab? This does not cancel the booking or release any TEST hold, and this tab will no longer be able to check it or request a release.")) c.startOver(); });
  c.init();
  return c;
}

if (typeof document !== "undefined" && document.getElementById("mv-test-app")) startApp(document, window);
