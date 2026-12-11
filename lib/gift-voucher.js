// lib/gift-voucher.js — GV1 (owner decisions 2026-12-04/05). POST /api/gift/signup: a guest asks for the $50 MiCasaDirect gift voucher.
//
// Stage 1: issue only. Redemption at checkout is stage 2. Public, write-only, and separate from the booking / payment code (it shares
// only the database, the rate-limit function and the public CORS allowlist). Modelled on lib/host-interest.js:
//   1. 404 unless the database settings, the rate-limit salt and MV_GIFT_SIGNUP=enabled are present.
//   2. Origin must be on the public allowlist; anything else: 403. OPTIONS answers the preflight.
//   3. POST only; no query string; JSON only; at most 2 KiB; exactly the known fields.
//   4. A filled `website` field (a trap humans never see) is answered 200 and dropped.
//   5. Rate limits (database clock): per client address or one shared bucket, per recipient address, plus a global cap.
//   6. One voucher per email address (booking.gift_voucher_issue, 0039). Asking again re-sends the SAME code.
//   7. The voucher email: FIXED wording plus the server-generated code; nothing the visitor typed is put into it (the address is typed
//      by a stranger, so the message must be harmless to whoever receives it). Replies go to MV_GIFT_REPLY_TO.
// The reply is always { ok: true } (whether the address was new or not), so the endpoint does not reveal who has a voucher.
// Nothing the visitor typed is logged.
import { createHmac, randomInt } from "node:crypto";
import { isIP } from "node:net";
import { allowedOrigins } from "./public-api.js";
import { guestCopy, isLiveDeployment } from "./notify/guest-copy.js";

export const MAX_BODY_BYTES = 2048;
export const LIMITS = Object.freeze({
  perAddress: Object.freeze([3600, 5]), unattributed: Object.freeze([3600, 60]), perRecipient: Object.freeze([86400, 3]), all: Object.freeze([86400, 1000])
});
export const VOUCHER = Object.freeze({ amountMinor: 5000, currency: "USD", bookFrom: "2026-12-05", bookUntil: "2027-12-31", checkinUntil: "2027-12-31", minNights: 2 });
const FIELDS = new Set(["name", "email", "website", "lang"]);   // ES3: + lang ("es" from the Spanish gift page)
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,189}\.[^@\s]{1,24}$/;
const KEY_RE = /^re_[A-Za-z0-9_]{8,200}$/;
const ADDRESS_RE = /^[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,24}$/;
// Unambiguous: no 0/O, 1/I. Matches the table's CHECK.
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CODE_RE = /^HOLA-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max + 1) : null);

/** A fresh random code, e.g. HOLA-7KQM-X3PD (32^8 ≈ 1.1e12 possibilities). */
export function newCode(rand = randomInt) {
  const part = () => Array.from({ length: 4 }, () => CODE_ALPHABET[rand(CODE_ALPHABET.length)]).join("");
  return `HOLA-${part()}-${part()}`;
}

/** validateSignup(body) -> { ok:true, trap:boolean, value:{ name|null, email } } | { ok:false }. The email is lower-cased. */
export function validateSignup(b) {
  if (b === null || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((k) => !FIELDS.has(k))) return { ok: false };
  const email = clean(b.email, 254);
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return { ok: false };
  let name = null;
  if (b.name !== undefined && b.name !== "") { name = clean(b.name, 120); if (!name || name.length > 120) return { ok: false }; }
  const trap = typeof b.website === "string" ? b.website.trim() !== "" : b.website !== undefined;
  if (b.lang !== undefined && b.lang !== "en" && b.lang !== "es") return { ok: false };
  return { ok: true, trap, value: { name, email: email.toLowerCase(), lang: b.lang === "es" ? "es" : "en" } };
}

/** Settings: { ok:true, config } only when signup is enabled and the database, salt and sending settings are all present. */
export function giftGate(env) {
  const e = env || {};
  const str = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;
  if (e.MV_GIFT_SIGNUP !== "enabled") return { ok: false };
  if (!str(e.BOOKING_DATABASE_URL, 4096) || !str(e.BOOKING_DATABASE_CA_PEM, 65536)) return { ok: false };
  if (typeof e.MV_RATE_LIMIT_SALT !== "string" || e.MV_RATE_LIMIT_SALT.length < 32 || e.MV_RATE_LIMIT_SALT.length > 256) return { ok: false };
  // The sending key: a dedicated one when set, otherwise the host-interest key (same Resend account and domain).
  const key = str(e.MV_GIFT_RESEND_KEY, 210) ? e.MV_GIFT_RESEND_KEY : e.MV_HOST_INTEREST_RESEND_KEY;
  if (!str(key, 210) || !KEY_RE.test(key)) return { ok: false };
  if (!str(e.MV_GIFT_FROM, 254) || !ADDRESS_RE.test(e.MV_GIFT_FROM) || !str(e.MV_GIFT_REPLY_TO, 254) || !ADDRESS_RE.test(e.MV_GIFT_REPLY_TO)) return { ok: false };
  return { ok: true, config: Object.freeze({ databaseUrl: e.BOOKING_DATABASE_URL, databaseCaPem: e.BOOKING_DATABASE_CA_PEM, salt: e.MV_RATE_LIMIT_SALT,
    addressSource: e.MV_CLIENT_ADDRESS_SOURCE === "x-real-ip" ? "x-real-ip" : "none", key, from: e.MV_GIFT_FROM, replyTo: e.MV_GIFT_REPLY_TO, live: isLiveDeployment(e) }) };
}

export const VOUCHER_SUBJECT = "Your $50 MiCasaDirect gift voucher";
/** The voucher email. Fixed text; the only variable parts are the server-generated code and the recipient. */
export function voucherMessage(email, code, cfg, lang) {
  if (!CODE_RE.test(code)) throw new Error("BAD_CODE");
  if (lang === "es") return voucherMessageEs(email, code, cfg);
  const text = ["Hola!", "", "Thank you for signing up. Here is your $50 vacation gift voucher for MiCasaDirect:", "", `    ${code}`, "",
    "How to use it:",
    "- Book any of our Bucerías homes at www.micasadirect.com and enter the code at checkout.",
    "- Use it on any new booking from today, for a stay that starts by December 31, 2027. It cannot be applied to existing reservations.",
    "- Minimum stay: 2 nights. One voucher per person, for one booking. Vouchers cannot be combined.",
    "- It adds on top of our book-direct savings and any other promotion.",
    "- Once used on a booking, the voucher is non-refundable, even if the booking is cancelled.", "",
    "Questions? Just reply to this email.", "", "Abrazos,", "Joel and Jillian", "MiCasaDirect by maraVilla Nayarit", "",
    "If you did not ask for this voucher, you can ignore this email."].join("\n");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1f2a37;max-width:560px">
<p>Hola!</p><p>Thank you for signing up. Here is your <strong>$50 vacation gift voucher</strong> for MiCasaDirect:</p>
<p style="font-size:26px;font-weight:bold;letter-spacing:2px;background:#f2f7f8;border:2px dashed #1aa3a3;padding:14px 18px;text-align:center">${code}</p>
<p><strong>How to use it</strong></p><ul>
<li>Book any of our Bucerías homes at <a href="https://www.micasadirect.com">www.micasadirect.com</a> and enter the code at checkout.</li>
<li>Use it on any new booking from today, for a stay that starts by December 31, 2027. It cannot be applied to existing reservations.</li>
<li>Minimum stay: 2 nights. One voucher per person, for one booking. Vouchers cannot be combined.</li>
<li>It adds on top of our book-direct savings and any other promotion.</li>
<li>Once used on a booking, the voucher is non-refundable, even if the booking is cancelled.</li></ul>
<p>Questions? Just reply to this email.</p><p>Abrazos,<br>Joel and Jillian<br>MiCasaDirect by maraVilla Nayarit</p>
<p style="font-size:13px;color:#6b7280">If you did not ask for this voucher, you can ignore this email.</p></div>`;
  return { from: `Joel & Jillian, MiCasaDirect <${cfg.from}>`, to: [email], ...guestCopy(cfg.live), reply_to: cfg.replyTo, subject: VOUCHER_SUBJECT, text, html };
}

export const VOUCHER_SUBJECT_ES = "Tu vale de regalo de US$50 de MiCasaDirect";
/** ES3: the same voucher email in Mexican Spanish (the code and the rules are the same) */
function voucherMessageEs(email, code, cfg) {
  const rules = ["Reserva cualquiera de nuestras casas en Bucerías en www.micasadirect.com/es y escribe el código al pagar.",
    "Úsalo en cualquier reserva nueva a partir de hoy, para una estancia que empiece a más tardar el 31 de diciembre de 2027. No aplica a reservas ya hechas.",
    "Estancia mínima: 2 noches. Un vale por persona, para una reserva. Los vales no se pueden combinar.",
    "Se suma al ahorro por reservar directo y a cualquier otra promoción.",
    "Una vez usado en una reserva, el vale no es reembolsable, aunque la reserva se cancele."];
  const text = ["¡Hola!", "", "Gracias por registrarte. Aquí está tu vale de regalo vacacional de US$50 para MiCasaDirect:", "", `    ${code}`, "",
    "Cómo usarlo:", ...rules.map((r) => `- ${r}`), "",
    "¿Preguntas? Solo responde a este correo.", "", "Abrazos,", "Joel y Jillian", "MiCasaDirect de maraVilla Nayarit", "",
    "Si no pediste este vale, puedes ignorar este correo."].join("\n");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1f2a37;max-width:560px">
<p>¡Hola!</p><p>Gracias por registrarte. Aquí está tu <strong>vale de regalo vacacional de US$50</strong> para MiCasaDirect:</p>
<p style="font-size:26px;font-weight:bold;letter-spacing:2px;background:#f2f7f8;border:2px dashed #1aa3a3;padding:14px 18px;text-align:center">${code}</p>
<p><strong>Cómo usarlo</strong></p><ul>
<li>Reserva cualquiera de nuestras casas en Bucerías en <a href="https://www.micasadirect.com/es">www.micasadirect.com/es</a> y escribe el código al pagar.</li>
${rules.slice(1).map((r) => `<li>${r}</li>`).join("\n")}</ul>
<p>¿Preguntas? Solo responde a este correo.</p><p>Abrazos,<br>Joel y Jillian<br>MiCasaDirect de maraVilla Nayarit</p>
<p style="font-size:13px;color:#6b7280">Si no pediste este vale, puedes ignorar este correo.</p></div>`;
  return { from: `Joel & Jillian, MiCasaDirect <${cfg.from}>`, to: [email], ...guestCopy(cfg.live), reply_to: cfg.replyTo, subject: VOUCHER_SUBJECT_ES, text, html };
}

function readBody(req, max, deadlineMs) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, done = false;
    const end = (fn, v) => { if (done) return; done = true; clearTimeout(t); fn(v); };
    const t = setTimeout(() => end(reject, new Error("BODY_TIMEOUT")), deadlineMs);
    req.on("data", (c) => { size += c.length; if (size > max) { end(reject, new Error("BODY_TOO_LARGE")); if (typeof req.destroy === "function") req.destroy(); } else chunks.push(c); });
    req.on("end", () => end(resolve, Buffer.concat(chunks)));
    req.on("error", () => end(reject, new Error("BODY_READ_FAILED")));
  });
}
function send(res, status, body) {
  res.statusCode = status; res.setHeader("Content-Type", "application/json; charset=utf-8"); res.setHeader("Cache-Control", "no-store");
  res.end(body === undefined ? "" : JSON.stringify(body));
}
const defaultDeps = Object.freeze({
  loadPoolLib: async () => import("./booking-db/pool.js"),
  fetch: (...a) => globalThis.fetch(...a),
  newCode: () => newCode(),
  log: (code) => console.warn(`[gift-voucher] ${code}`)
});

export function createGiftSignupHandler({ env, deps = {} }) {
  const d = { ...defaultDeps, ...deps };
  let pool = null;
  return async function handler(req, res) {
    const gate = giftGate(env);
    if (!gate.ok) return send(res, 404, { code: "NOT_FOUND" });
    const cfg = gate.config;
    const origin = req.headers.origin;
    res.setHeader("Vary", "Origin");
    if (typeof origin !== "string" || !allowedOrigins().has(origin)) return send(res, 403, { code: "ORIGIN_NOT_ALLOWED" });
    res.setHeader("Access-Control-Allow-Origin", origin);
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS"); res.setHeader("Access-Control-Allow-Headers", "content-type"); res.setHeader("Access-Control-Max-Age", "600");
      return send(res, 204);
    }
    if (typeof req.url === "string" && req.url.includes("?")) return send(res, 400, { code: "QUERY_NOT_ALLOWED" });
    if (req.method !== "POST") { res.setHeader("Allow", "POST, OPTIONS"); return send(res, 405, { code: "METHOD_NOT_ALLOWED" }); }
    if (!/^application\/json(\s*;\s*charset=utf-8)?$/.test(String(req.headers["content-type"] || "").toLowerCase())) return send(res, 415, { code: "JSON_REQUIRED" });
    let body;
    try { body = JSON.parse((await readBody(req, MAX_BODY_BYTES, d.bodyDeadlineMs ?? 5000)).toString("utf8")); } catch (e) {
      return send(res, e && e.message === "BODY_TOO_LARGE" ? 413 : 400, { code: e && e.message === "BODY_TOO_LARGE" ? "BODY_TOO_LARGE" : "INVALID_JSON" });
    }
    const v = validateSignup(body);
    if (!v.ok) return send(res, 400, { code: "INVALID_FIELDS" });
    if (v.trap) return send(res, 200, { ok: true });
    try {
      if (!pool) { const lib = await d.loadPoolLib(); pool = d.createPool ? d.createPool(cfg) : lib.createBookingPool({ connectionString: cfg.databaseUrl, caPem: cfg.databaseCaPem }); }
      const bucket = (scope, value) => `${scope}:${createHmac("sha256", cfg.salt).update(`${scope}|${value}`).digest("hex")}`;
      const hit = async (scope, value, [w, max]) => (await pool.query("SELECT booking.rate_limit_hit($1, $2, $3) AS ok", [bucket(scope, value), w, max])).rows[0].ok === true;
      const raw = cfg.addressSource === "x-real-ip" ? req.headers["x-real-ip"] : null;
      const address = typeof raw === "string" && isIP(raw) !== 0 ? raw.toLowerCase() : null;
      const within = (address ? await hit("gift_ip", address, LIMITS.perAddress) : await hit("gift_shared", "all", LIMITS.unattributed))
        && await hit("gift_to", v.value.email, LIMITS.perRecipient) && await hit("gift_all", "all", LIMITS.all);
      if (!within) return send(res, 429, { code: "RATE_LIMITED" });
      let code = null;
      for (let attempt = 0; attempt < 3 && code === null; attempt += 1) {
        try {
          const r = (await pool.query("SELECT code FROM booking.gift_voucher_issue($1, $2, $3)", [v.value.email, v.value.name, d.newCode()])).rows[0];
          code = r && typeof r.code === "string" && CODE_RE.test(r.code) ? r.code : null;
          if (code === null) throw new Error("NO_CODE");
        } catch (e) { if (!(e && e.code === "23505") || attempt === 2) throw e; } // 23505: a new code collided; try another
      }
      try {
        const r = await d.fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${cfg.key}`, "Content-Type": "application/json" },
          body: JSON.stringify(voucherMessage(v.value.email, code, cfg, v.value.lang)), signal: AbortSignal.timeout(8000) });
        if (!(r && r.status >= 200 && r.status < 300)) { d.log("SEND_REFUSED"); return send(res, 502, { code: "SEND_FAILED" }); }
      } catch { d.log("SEND_FAILED"); return send(res, 502, { code: "SEND_FAILED" }); }
      return send(res, 200, { ok: true });
    } catch {
      d.log("UNAVAILABLE");
      return send(res, 503, { code: "UNAVAILABLE" });
    }
  };
}
