// scripts/balance-wiring.mjs — DEP1 stage 2: the provider calls of the balance step (deps.balance for runPipelineOnce).
//
// Stripe (its own small client; the accepted e7 transports are not changed):
//   GET  /v1/payment_intents/{deposit}            the saved card of the deposit (customer + payment_method)
//   POST /v1/payment_intents                      the balance, off-session, confirmed, automatic capture, ONE idempotency key per booking
//                                                 ("bal:<intent>:1"): a repeated attempt returns Stripe's first result, never a second charge
//   GET  /v1/checkout/sessions/{id}               a payment-link session the guest opened from Manage booking
// Hostaway: one offline charge per balance (title "MiCasaDirect balance mvbal1-<intent>"), listed first so it is never created twice.
// E-mail: Resend with an idempotency key per booking per kind. The database decides who may be e-mailed (recipientOk, the 0030 rule).
// Keys: TEST = sk_test_ only; LIVE = rk_live_ only (the restricted key). Nothing is logged.
import { renderBalanceEmail, BALANCE_SENDER, BALANCE_REPLY_TO } from "../lib/checkout/balance-copy.js";
import { guestLangOf } from "../lib/checkout/guest-lang.js";
import { homeNameFor } from "../lib/checkout/home-names.js";
import { guestCopy } from "../lib/notify/guest-copy.js";

const freeze = Object.freeze;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const STRIPE_ORIGIN = "https://api.stripe.com";
const STRIPE_API_VERSION = "2026-01-28.clover";
const RESEND_URL = "https://api.resend.com/emails";
const PI_RE = /^pi_[A-Za-z0-9_]{1,250}$/;
const CUS_RE = /^cus_[A-Za-z0-9]{1,250}$/;
const PM_RE = /^(pm|card)_[A-Za-z0-9]{1,250}$/;
const CS_RE = /^cs_(test|live)_[A-Za-z0-9]{1,250}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const OWNER_TO = freeze({ live: "info@micasadirect.com", test: "delivered@resend.dev" });
export const balanceTitle = (intentId) => `MiCasaDirect balance mvbal1-${intentId}`;
const refuse = (code) => { const e = new Error(code); e.code = code; throw e; };

/**
 * createBalanceWiring({ mode, stripeKey, resendKey?, hostawaySend, fetch?, pool? })   (ES3: pool, when given, picks the guest's e-mail language)
 *   -> { chargeBalance, readLinkSession, recordInHostaway, sendGuest, sendOwner }
 */
export function createBalanceWiring(o) {
  if (!isObj(o) || (o.mode !== "test" && o.mode !== "live")) refuse("MODE_INVALID");
  const keyRe = o.mode === "live" ? /^rk_live_[A-Za-z0-9]{8,200}$/ : /^sk_test_[A-Za-z0-9]{1,247}$/;
  if (typeof o.stripeKey !== "string" || !keyRe.test(o.stripeKey)) refuse("CREDENTIAL_INVALID");
  if (o.resendKey !== undefined && o.resendKey !== null && (typeof o.resendKey !== "string" || !/^re_[A-Za-z0-9_]{8,200}$/.test(o.resendKey))) refuse("CREDENTIAL_INVALID");
  if (typeof o.hostawaySend !== "function") refuse("HOSTAWAY_REQUIRED");
  const { mode } = o; const sk = o.stripeKey; const rk = o.resendKey || null; const hostawaySend = o.hostawaySend;
  const doFetch = typeof o.fetch === "function" ? o.fetch : (...a) => globalThis.fetch(...a);
  const livemode = mode === "live";

  async function stripe(method, path, form, idem) {
    const headers = { Authorization: `Bearer ${sk}`, "Stripe-Version": STRIPE_API_VERSION };
    if (method === "POST") { headers["Content-Type"] = "application/x-www-form-urlencoded"; headers["Idempotency-Key"] = idem; }
    let r;
    try { r = await doFetch(`${STRIPE_ORIGIN}${path}`, { method, headers, body: method === "POST" ? form : undefined, signal: AbortSignal.timeout(20000) }); }
    catch { return { kind: "unknown" }; }
    let j = null; try { j = await r.json(); } catch { j = null; }
    if (r.status >= 500 || r.status === 429 || r.status === 409) return { kind: "unknown" };
    if (r.status >= 400) return { kind: "refused", status: r.status, error: isObj(j) && isObj(j.error) ? j.error : null };
    return isObj(j) ? { kind: "ok", obj: j } : { kind: "unknown" };
  }

  /** -> { outcome: "paid", pi, chargeRef, amountMinor } | { outcome: "failed", code, pi? } | { outcome: "unknown", code } */
  async function chargeBalance(row, claim) {
    if (!UUID_RE.test(String(row.intentId)) || !PI_RE.test(String(claim.depositPi)) || !Number.isSafeInteger(claim.amountMinor) || claim.amountMinor < 50
        || claim.idempotencyKey !== `bal:${row.intentId}:1`) return freeze({ outcome: "unknown", code: "INPUT_INVALID" });
    const dep = await stripe("GET", `/v1/payment_intents/${claim.depositPi}`);
    if (dep.kind !== "ok") return freeze({ outcome: dep.kind === "refused" ? "failed" : "unknown", code: "DEPOSIT_UNREADABLE" });
    const d = dep.obj;
    if (d.object !== "payment_intent" || d.id !== claim.depositPi || d.livemode !== livemode || !isObj(d.metadata) || d.metadata.mv_intent_id !== row.intentId) {
      return freeze({ outcome: "unknown", code: "DEPOSIT_NOT_BOUND" });
    }
    const cus = typeof d.customer === "string" ? d.customer : isObj(d.customer) ? d.customer.id : null;
    const pm = typeof d.payment_method === "string" ? d.payment_method : isObj(d.payment_method) ? d.payment_method.id : null;
    if (!CUS_RE.test(String(cus)) || !PM_RE.test(String(pm))) return freeze({ outcome: "failed", code: "CARD_NOT_SAVED" });
    const form = new URLSearchParams({ amount: String(claim.amountMinor), currency: "usd", customer: cus, payment_method: pm, off_session: "true", confirm: "true",
      description: `MiCasaDirect balance ${row.ref}`, "metadata[mv_intent_id]": row.intentId, "metadata[mv_balance]": "1", "metadata[mv_ref]": row.ref,
      "expand[]": "latest_charge" }).toString();
    const r = await stripe("POST", "/v1/payment_intents", form, claim.idempotencyKey);
    if (r.kind === "unknown") return freeze({ outcome: "unknown", code: "NO_ANSWER" });
    if (r.kind === "refused") {
      const e = r.error || {}; const pi = isObj(e.payment_intent) && PI_RE.test(String(e.payment_intent.id)) ? e.payment_intent.id : null;
      const code = typeof e.code === "string" && /^[a-z_]{1,60}$/.test(e.code) ? e.code.toUpperCase() : "CHARGE_REFUSED";
      return freeze({ outcome: "failed", code, ...(pi ? { pi } : {}) });
    }
    const p = r.obj; const ch = isObj(p.latest_charge) ? p.latest_charge : null;
    if (p.object !== "payment_intent" || !PI_RE.test(String(p.id)) || p.livemode !== livemode || p.currency !== "usd" || !isObj(p.metadata) || p.metadata.mv_intent_id !== row.intentId) {
      return freeze({ outcome: "unknown", code: "REPLY_NOT_BOUND" });
    }
    if (p.status === "succeeded" && p.amount_received === claim.amountMinor && ch && /^(ch|py)_[A-Za-z0-9]{1,100}$/.test(String(ch.id))) {
      return freeze({ outcome: "paid", pi: p.id, chargeRef: ch.id, amountMinor: p.amount_received });
    }
    if (p.status === "requires_payment_method" || p.status === "requires_action" || p.status === "canceled") return freeze({ outcome: "failed", code: p.status.toUpperCase(), pi: p.id });
    return freeze({ outcome: "unknown", code: "STATUS_NOT_FINAL" });
  }

  /** a payment-link session: -> { kind: "paid", pi, amountMinor } | { kind: "open" } | { kind: "unknown" } */
  async function readLinkSession(row) {
    if (!CS_RE.test(String(row.linkSessionId))) return freeze({ kind: "unknown" });
    const r = await stripe("GET", `/v1/checkout/sessions/${row.linkSessionId}`);
    if (r.kind !== "ok") return freeze({ kind: "unknown" });
    const s = r.obj;
    if (s.object !== "checkout.session" || s.id !== row.linkSessionId || s.livemode !== livemode || !isObj(s.metadata) || s.metadata.mv_intent_id !== row.intentId
        || s.metadata.mv_balance !== "1") return freeze({ kind: "unknown" });
    if (s.status === "complete" && s.payment_status === "paid" && s.amount_total === row.amountMinor && s.currency === "usd") {
      const pi = typeof s.payment_intent === "string" ? s.payment_intent : isObj(s.payment_intent) ? s.payment_intent.id : null;
      return freeze({ kind: "paid", pi, amountMinor: s.amount_total });
    }
    return freeze({ kind: "open" });
  }

  /** the balance as ONE offline charge in Hostaway (listed first; created only when absent) -> { id } | null */
  async function recordInHostaway(row) {
    const rid = String(row.reservationId || "");
    if (!/^[1-9][0-9]{0,15}$/.test(rid)) return null;
    const title = balanceTitle(row.intentId);
    let list;
    try { list = await hostawaySend({ method: "GET", path: "/v1/guestPayments/charges", query: { limit: 500, reservationId: rid } }, { signal: AbortSignal.timeout(15000) }); }
    catch { return null; }
    const rows = list && list.httpStatus === 200 && isObj(list.json) && Array.isArray(list.json.result) ? list.json.result : null;
    if (rows === null) return null;
    const mine = rows.filter((c) => isObj(c) && c.title === title);
    if (mine.length > 1) return null;                                        // never guess between two
    if (mine.length === 1) return /^[1-9][0-9]{0,15}$/.test(String(mine[0].id)) ? freeze({ id: String(mine[0].id) }) : null;
    const iso = new Date().toISOString();
    let made;
    try {
      made = await hostawaySend({ method: "POST", path: `/v1/guestPayments/charges/${rid}`, query: {},
        body: { amount: row.amountMinor / 100, paymentMethod: "credit_card", scheduledDate: `${iso.slice(0, 10)} ${iso.slice(11, 19)}`, status: "paid", title } },
        { signal: AbortSignal.timeout(20000) });
    } catch { return null; }
    const id = made && (made.httpStatus === 200 || made.httpStatus === 201) && isObj(made.json) && isObj(made.json.result) ? String(made.json.result.id) : null;
    return id && /^[1-9][0-9]{0,15}$/.test(id) ? freeze({ id }) : null;
  }

  async function post(idem, body) {
    if (!rk) return null;
    let r;
    try { r = await doFetch(RESEND_URL, { method: "POST", signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${rk}`, "Content-Type": "application/json", "Idempotency-Key": idem }, body: JSON.stringify(body) }); } catch { return null; }
    if (!r || r.status !== 200) return null;
    const j = await r.json().catch(() => null);
    return isObj(j) && typeof j.id === "string" && /^[A-Za-z0-9-]{1,100}$/.test(j.id) ? j.id : null;
  }
  const factsOf = (row) => ({ ref: row.ref, firstName: row.firstName, home: homeNameFor(mode, row.listingId) ?? null, from: row.from, to: row.to,
    amountMinor: row.amountMinor, dueOn: row.dueOn });
  /** guest e-mail ("receipt" | "failure" | "reminder"): -> true when Resend accepted it */
  async function sendGuest(kind, row) {
    if (row.recipientOk !== true || typeof row.email !== "string") return false;
    const lang = o.pool && typeof o.pool.query === "function" ? await guestLangOf(o.pool, row.intentId) : "en";   // ES3
    const c = renderBalanceEmail(kind, { ...factsOf(row), lang });
    if (!c.ok) return false;
    return (await post(`bal-${kind}-${row.intentId}`, { from: BALANCE_SENDER, to: [row.email], ...guestCopy(mode === "live"), reply_to: BALANCE_REPLY_TO, subject: c.subject, text: c.text })) !== null;
  }
  async function sendOwner(row) {
    const c = renderBalanceEmail("owner", factsOf(row));
    if (!c.ok) return false;
    return (await post(`bal-owner-${row.intentId}`, { from: BALANCE_SENDER, to: [OWNER_TO[mode]], subject: c.subject, text: c.text })) !== null;
  }
  return freeze({ chargeBalance, readLinkSession, recordInHostaway, sendGuest, sendOwner });
}
