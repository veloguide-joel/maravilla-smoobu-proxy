// public/split.js -- SPLIT2 (owner decision 2026-12-11): "Book both homes" for a split stay (two homes back to back).
//
// Two SEPARATE bookings, each with its own home's price and terms, made in one step:
//   * both stays are priced at once (two intents, the same server API as the one-home checkout);
//   * one details form is sent to both;
//   * both payment pages are opened on the server before the guest leaves (opening a payment page is what holds a home's
//     dates in our system), so neither home can be taken by another MiCasaDirect checkout while the guest pays;
//   * the guest pays home 1 on Stripe, comes back to the normal checkout page, and is offered home 2's payment right away
//     (checkout.js reads SPLIT_KEY for that step).
// If the guest does not pay for home 2, the first booking still stands under its own terms (said before they agree).
// Nothing here is proof of a payment or a booking: every amount comes from the server's reply.
import { createApi, createStore, detailsProblem } from "./checkout-test.js";
import { readCheckoutConfig, summaryHome, savingOf, formatMoney, longDate, planCopy, emailsMatch, EMAIL_MISMATCH, SENT_TO_KEY, CANCELLATION_POLICY, writeSplit } from "./checkout.js";

export const SPLIT_TWO_TEXT = "These are two separate bookings, each with its own price and terms. You pay for each home separately, one after the other. If you don't complete the second booking, your first booking still stands under its own terms.";
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;
const dayMs = (s) => {
  const m = typeof s === "string" ? DATE_RE.exec(s) : null;
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(t);
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? t : null;
};

/** ?a=<home 1>&b=<home 2>&from=YYYY-MM-DD&mid=YYYY-MM-DD&to=YYYY-MM-DD&guests=<n> -> { ok:true, parts:[{listingId,from,to,nights}, …], guests } | { ok:false, code } */
export function parseSplitQuery(search) {
  if (typeof search !== "string" || search.length > 400) return { ok: false, code: "LINK_INVALID" };
  let q; try { q = new URLSearchParams(search); } catch { return { ok: false, code: "LINK_INVALID" }; }
  const keys = [...q.keys()];
  if (q.has("homes")) return parseTogether(q, keys);
  if (keys.some((k) => !["a", "b", "from", "mid", "to", "guests"].includes(k)) || new Set(keys).size !== keys.length) return { ok: false, code: "LINK_INVALID" };
  const a = q.get("a") || "", b = q.get("b") || "", g = q.get("guests") || "";
  if (!/^[1-9]\d{0,11}$/.test(a) || !/^[1-9]\d{0,11}$/.test(b) || a === b) return { ok: false, code: "LISTING_INVALID" };
  const f = dayMs(q.get("from")), m = dayMs(q.get("mid")), t = dayMs(q.get("to"));
  if (f === null || m === null || t === null || !(f < m && m < t) || (t - f) / DAY_MS > 365) return { ok: false, code: "DATES_INVALID" };
  if (!/^[1-9]\d?$/.test(g) || Number(g) > 50) return { ok: false, code: "GUESTS_INVALID" };
  return { ok: true, guests: Number(g), parts: Object.freeze([
    Object.freeze({ listingId: Number(a), from: q.get("from"), to: q.get("mid"), nights: (m - f) / DAY_MS, guests: Number(g) }),
    Object.freeze({ listingId: Number(b), from: q.get("mid"), to: q.get("to"), nights: (t - m) / DAY_MS, guests: Number(g) })]) };
}

/** COMBO1 (owner decision 2026-12-30): "stay together" = two or three homes in one building, the SAME dates, the group shared
 *  between them. ?homes=<id>,<id>[,<id>]&from=YYYY-MM-DD&to=YYYY-MM-DD&g=<guests in home 1>,<…> -> { ok:true, mode:"together", parts, guests } */
function parseTogether(q, keys) {
  if (keys.some((k) => !["homes", "from", "to", "g"].includes(k)) || new Set(keys).size !== keys.length) return { ok: false, code: "LINK_INVALID" };
  const ids = (q.get("homes") || "").split(","), gs = (q.get("g") || "").split(",");
  if (ids.length < 2 || ids.length > 3 || ids.some((x) => !/^[1-9]\d{0,11}$/.test(x)) || new Set(ids).size !== ids.length) return { ok: false, code: "LISTING_INVALID" };
  const f = dayMs(q.get("from")), t = dayMs(q.get("to"));
  if (f === null || t === null || !(f < t) || (t - f) / DAY_MS > 365) return { ok: false, code: "DATES_INVALID" };
  if (gs.length !== ids.length || gs.some((x) => !/^[1-9]\d?$/.test(x)) || gs.reduce((n, x) => n + Number(x), 0) > 50) return { ok: false, code: "GUESTS_INVALID" };
  const nights = (t - f) / DAY_MS;
  return { ok: true, mode: "together", guests: gs.reduce((n, x) => n + Number(x), 0),
    parts: Object.freeze(ids.map((id, i) => Object.freeze({ listingId: Number(id), from: q.get("from"), to: q.get("to"), nights, guests: Number(gs[i]) }))) };
}

const COUNT_WORD = { 2: "two", 3: "three" };
/** COMBO1: the "separate bookings" notice for a group of homes on the same dates (said before the guest agrees). */
export function togetherText(n) {
  return n === 3
    ? "These are three separate bookings, each with its own price and terms. You pay for each home separately, one after the other. If you don't complete a later booking, the bookings you already paid for still stand under their own terms."
    : "These are two separate bookings, each with its own price and terms. You pay for each home separately, one after the other. If you don't complete the second booking, your first booking still stands under its own terms.";
}

/** The guest's wording for a refusal while starting the two bookings. */
export function splitProblemText(code) {
  if (code === "NOT_AVAILABLE" || code === "DATES_CLAIMED") return "One of these homes is no longer free for these dates. Please go back and search again.";
  if (code === "LISTING_NOT_AVAILABLE" || code === "LISTING_NOT_CONFIGURED") return "One of these homes can't be booked online right now. Please go back and choose another pair, or email info@micasadirect.com.";
  if (code === "RATE_LIMITED") return "Too many booking attempts from this connection. Please wait a few minutes and try again.";
  if (code === "QUOTE_EXPIRED") return "This page was open too long and the prices need checking again. Please reload the page.";
  return "We couldn't continue with these bookings just now. Nothing was charged. Please try again in a moment, or email info@micasadirect.com.";
}

export async function startSplit(doc, win) {
  const $ = (id) => doc.getElementById(id);
  const show = (id, on) => { $(id).hidden = !on; };
  const say = (title, text) => { $("sp-title").textContent = title; $("sp-text").textContent = text; };
  const problem = (t) => { $("sp-notice").textContent = t; show("sp-notice", !!t); };
  const parsed = parseSplitQuery(win.location.search);
  if (!parsed.ok) { say("This booking link is not complete", "Please go back to the search and choose the two homes again."); show("sp-total", false); return null; }
  const { parts, guests } = parsed;
  const n = parts.length, together = parsed.mode === "together", word = COUNT_WORD[n], all = n === 3 ? "all three" : "both";   // COMBO1
  let storage; try { storage = win.sessionStorage; } catch { storage = null; }
  const api = createApi(win.fetch.bind(win));
  const server = await readCheckoutConfig(win.fetch.bind(win));
  show("sp-test-banner", !!server && server.mode === "test");
  const termsVersion = server ? server.termsVersion : "";
  const names = parts.map((p, i) => `Home ${i + 1}`);
  // the two home cards (photo / name from the public catalog; dates from the link)
  const box = $("sp-homes"); box.replaceChildren();
  const cards = parts.map((p, i) => {
    const card = doc.createElement("div"); card.className = "sum-card"; card.style.marginBottom = "14px";
    card.innerHTML = `<div class="sum-home"><img alt="" width="112" height="112" hidden><div><span class="muted">Home ${i + 1} of ${n}</span><strong class="sum-name" translate="no"></strong><span class="muted tag"></span></div></div>
      <div class="sum-row"><span class="sum-label">Dates</span><span translate="no"></span></div>
      <div class="sum-row"><span class="sum-label">Guests</span><span>${p.guests} guest${p.guests === 1 ? "" : "s"}</span></div>
      <div class="sum-price"><span class="sum-label">Price details</span><ul class="price"><li><span>Checking the price…</span><span></span></li></ul></div>`;
    card.querySelector(".sum-name").textContent = names[i];
    card.querySelectorAll(".sum-row span")[1].textContent = `${longDate(p.from)} – ${longDate(p.to)} · ${p.nights} night${p.nights === 1 ? "" : "s"}`;
    box.append(card);
    summaryHome(win.fetch.bind(win), p.listingId).then((h) => {
      if (!h) return;
      if (h.name) { names[i] = h.name; card.querySelector(".sum-name").textContent = h.name; }
      if (h.tagline) card.querySelector(".tag").textContent = h.tagline;
      if (h.img) { const im = card.querySelector("img"); im.src = h.img; im.hidden = false; }
    });
    return card;
  });
  $("sp-two").textContent = together ? togetherText(n) : SPLIT_TWO_TEXT;
  if (n === 3) { doc.title = "MiCasaDirect — Book all three homes"; $("sp-oneform").textContent = "One form for all three homes."; $("sp-policy-title").textContent = "Three bookings, each with its own terms"; const tl = $("sp-total").parentElement.querySelector(".sum-label"); if (tl) tl.textContent = "Total for all three homes"; }
  const pol = $("sp-policy-list"); pol.replaceChildren();
  for (const line of CANCELLATION_POLICY) { const li = doc.createElement("li"); li.textContent = line; pol.append(li); }
  $("sp-terms-label").textContent = termsVersion ? `I understand these are ${word} separate bookings, and I accept each home's cancellation policy above and the booking terms (version ${termsVersion}).` : "Booking is not available right now.";
  $("sp-terms").disabled = !termsVersion;
  $("sp-ask-wa").href = `https://wa.me/523221377495?text=${encodeURIComponent(together ? `Hi! I have a question about booking ${word} homes together: ${longDate(parts[0].from)} to ${longDate(parts[0].to)}.` : `Hi! I have a question about booking two homes in a row: ${longDate(parts[0].from)} to ${longDate(parts[1].to)}.`)}`;

  // 1. price both stays (the server prices them; a refusal stops before anything else is sent)
  say(`Your ${word} homes`, `Checking ${all} homes and their prices…`);
  if (!termsVersion) { say("Booking is not available right now", "Please try again later, or email info@micasadirect.com."); return null; }
  const created = [];
  for (const p of parts) {
    const r = await api.create({ listingId: p.listingId, from: p.from, to: p.to, guests: p.guests });
    if (r.kind !== "reply" || r.http !== 201 || !r.body || !/^[A-Za-z0-9_-]{43}$/.test(r.body.token || "") || !r.body.price) {
      say("We couldn't start these bookings", ""); problem(splitProblemText(r.kind === "reply" && r.body ? r.body.code : null)); return null;
    }
    created.push({ token: r.body.token, price: r.body.price, payOptions: r.body.payOptions || null });
  }
  let saved = 0;
  created.forEach((c, i) => {
    const ul = cards[i].querySelector("ul.price"); ul.replaceChildren();
    const row = (label, amount, cls) => { const li = doc.createElement("li"); if (cls) li.className = cls; const a = doc.createElement("span"); a.textContent = label; const b = doc.createElement("span"); b.textContent = amount; li.append(a, b); ul.append(li); };
    for (const l of c.price.lines) row(l.label, formatMoney(l.amountMinor, c.price.currency));
    row(`Total (${c.price.currency})`, formatMoney(c.price.totalMinor, c.price.currency), "total");
    saved += savingOf(c.price) || 0;
  });
  const cur = created[0].price.currency;
  const sameCurrency = created.every((c) => c.price.currency === cur);
  $("sp-total").textContent = sameCurrency ? formatMoney(created.reduce((t, c) => t + c.price.totalMinor, 0), cur) : "See each home";
  if (saved > 0 && sameCurrency) { $("sp-save").textContent = `You save ${formatMoney(saved, cur)} compared with booking these homes on Airbnb (taxes included).`; show("sp-save", true); }
  // DEP1 per home: the deposit offer is each home's own
  const plans = $("sp-plans"); plans.replaceChildren();
  created.forEach((c, i) => {
    const offer = c.payOptions && c.payOptions.deposit;
    if (!offer) return;
    const fs = doc.createElement("fieldset"); fs.className = "plan";
    const lg = doc.createElement("legend"); lg.textContent = `How would you like to pay for ${names[i]}?`; fs.append(lg);
    for (const [val, text] of [["deposit", planCopy("offer-deposit", offer, c.price.currency)], ["full", planCopy("offer-full", c.price.totalMinor, c.price.currency)]]) {
      const lab = doc.createElement("label"); lab.className = "check";
      const inp = doc.createElement("input"); inp.type = "radio"; inp.name = `plan${i}`; inp.value = val; inp.checked = val === "deposit";
      const sp = doc.createElement("span"); sp.textContent = text; lab.append(inp, " ", sp); fs.append(lab);
    }
    plans.append(fs);
  });
  if (plans.childElementCount) { const p = doc.createElement("p"); p.className = "muted"; p.textContent = "With a deposit, we save your card securely with Stripe and charge that home's balance automatically on its date. We email you a receipt."; plans.append(p); }
  say(n === 3 ? "Book all three homes" : "Book both homes", `Check ${all} homes and the total, then enter your details once. Nothing is charged at this step.`);
  show("sp-details", true);

  // 2. details to both, 3. open both payment pages (this holds both homes), 4. pay home 1
  const form = $("sp-details");
  const emailEl = form.querySelector('[name="email"]'), confirmEl = form.querySelector('[name="emailConfirm"]');
  const checkEmails = () => { const ok = emailsMatch(emailEl.value, confirmEl.value); confirmEl.setCustomValidity(ok || confirmEl.value === "" ? "" : EMAIL_MISMATCH); return ok; };
  emailEl.addEventListener("input", checkEmails); confirmEl.addEventListener("input", checkEmails);
  let busy = false;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    if (!checkEmails()) { form.reportValidity(); return; }
    const f = new FormData(form);
    const d = { firstName: String(f.get("firstName") || "").trim(), lastName: String(f.get("lastName") || "").trim(), email: String(f.get("email") || "").trim(), phone: String(f.get("phone") || "").trim(), accepted: $("sp-terms").checked };
    const bad = detailsProblem(d);
    if (bad) { problem(bad === "TERMS_NOT_ACCEPTED" ? `Please tick the box to confirm you understand these are ${word} separate bookings.` : "Please check your name, email and phone number."); return; }
    busy = true; $("sp-submit").disabled = true; problem("");
    try {
      for (let i = 0; i < n; i++) {
        const plan = f.get(`plan${i}`) === "deposit" && created[i].payOptions && created[i].payOptions.deposit ? { payPlan: "deposit" } : {};
        const r = await api.details(created[i].token, { firstName: d.firstName, lastName: d.lastName, email: d.email, termsVersion, ...(d.phone ? { phone: d.phone } : {}), ...plan });
        if (r.kind !== "reply" || r.http !== 200) { problem(splitProblemText(r.kind === "reply" && r.body ? r.body.code : null)); return; }
      }
      say("Opening the secure payment page…", `Holding ${all} homes for you.`);
      const urls = [];
      for (let i = 0; i < n; i++) {
        const r = await api.pay(created[i].token);
        if (r.kind !== "reply" || r.http !== 200 || !r.body || typeof r.body.checkoutUrl !== "string" || !/^https:\/\/checkout\.stripe\.com\//.test(r.body.checkoutUrl)) {
          say("We couldn't open the payment page", ""); problem(splitProblemText(r.kind === "reply" && r.body ? r.body.code : null)); return;
        }
        urls.push(r.body.checkoutUrl);
      }
      // hand over to the normal checkout page for home 1; home 2 waits in this tab
      const store = createStore(storage);
      const linkOf = (p) => `checkout.html?${new URLSearchParams({ listing: String(p.listingId), from: p.from, to: p.to, guests: String(p.guests) }).toString()}`;
      const bLink = linkOf(parts[1]);
      const ok = store.save({ token: created[0].token, releaseRequested: false, detailsSaved: true, polls: [], uncertain: null })
        && writeSplit(storage, { a: created[0].token, b: created[1].token, stage: "a", bName: names[1], bLink, ...(n === 3 ? { c: created[2].token, cName: names[2], cLink: linkOf(parts[2]) } : {}), at: Date.now() });
      if (!ok) { say("Your browser blocked this step", ""); problem("This page needs to keep your booking in this tab (session storage). Please allow it, or book each home separately."); return; }
      try { storage.setItem(SENT_TO_KEY, d.email); } catch { /* shown only when kept */ }
      win.location.assign(urls[0]);
    } finally { busy = false; $("sp-submit").disabled = false; }
  });
  return { parts, created };
}

if (typeof document !== "undefined" && document.getElementById("sp-app")) startSplit(document, window).catch(() => {});
