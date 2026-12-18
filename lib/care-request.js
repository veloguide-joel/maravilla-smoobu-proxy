// lib/care-request.js — CARE1 (owner request 2026-12-18). POST /api/care/request: the property-care request form on the guest site's
// CasaSure page ("For Owners" > Property care: ongoing care, a one-time rental check or a home inspection).
//
// Built exactly like lib/host-interest.js (HS3) and sharing its settings: public, write-only, separate from booking and payment code.
//   1. 404 unless the booking database settings and the rate-limit salt are present.
//   2. Origin on the public allowlist (lib/public-api.js), else 403. OPTIONS answers the preflight.
//   3. POST only; no query; JSON only; at most 8 KiB; exactly the known fields; every value checked before anything is loaded.
//      A filled `website` field (a trap humans never see) is answered 200 and dropped.
//   4. Rate limits (database clock): per client address or one shared bucket, plus a global cap.
//   5. The row is added through booking.care_request_add (0046); the runtime role cannot read the list back.
//   6. Notice e-mail, best effort, with the host-interest sending settings (MV_HOST_INTEREST_RESEND_KEY / _FROM / _TO):
//      to the owners' inbox (_TO) always, and on the LIVE deployment also to CasaSure (CASASURE_TO). TEST never e-mails CasaSure.
//   7. Confirmation to the person, best effort, only with MV_HOST_INTEREST_CONFIRM=enabled. FIXED wording (English or Spanish by
//      their choice); nothing they typed is put into it. Replies go to the owners' inbox.
// The reply is { ok: true } and nothing else. Nothing the visitor typed is logged.
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { allowedOrigins } from "./public-api.js";
import { guestCopy, isLiveDeployment } from "./notify/guest-copy.js";
import { hostInterestGate } from "./host-interest.js";

export const CASASURE_TO = "admin@casasuregroup.com";
export const MAX_BODY_BYTES = 8192;
export const LIMITS = Object.freeze({ perAddress: Object.freeze([3600, 5]), unattributed: Object.freeze([3600, 30]), all: Object.freeze([86400, 200]) });
export const KINDS = Object.freeze(["care", "verify", "inspect"]);
export const TYPES = Object.freeze(["condo", "house", "villa", "other"]);
export const BEDROOMS = Object.freeze(["studio", "1", "2", "3", "4+"]);
export const RENTED = Object.freeze(["airbnb", "micasadirect", "planning", "no"]);
export const PRESENCE = Object.freeze(["rarely", "part", "most"]);
export const SERVICES = Object.freeze(["response", "inspections", "cleaning", "bills", "repairs", "advice"]);
const FIELDS = new Set(["kind", "name", "email", "phone", "lang", "address", "type", "bedrooms", "rented", "presence", "services", "notes", "consent", "website"]);
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,189}\.[^@\s]{1,24}$/;
const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max + 1) : null);
const cleanNotes = (v) => (typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ").trim().slice(0, 1501) : null);

/** validateCare(body) -> { ok:true, trap, value } | { ok:false } */
export function validateCare(b) {
  if (b === null || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((k) => !FIELDS.has(k))) return { ok: false };
  if (b.consent !== true) return { ok: false };
  if (!KINDS.includes(b.kind)) return { ok: false };
  const lang = b.lang === undefined ? "en" : b.lang;
  if (lang !== "en" && lang !== "es") return { ok: false };
  const name = clean(b.name, 120), email = clean(b.email, 254);
  if (!name || name.length > 120 || !email || email.length > 254 || !EMAIL_RE.test(email)) return { ok: false };
  const opt = (v, max, min = 1) => { if (v === undefined || v === "") return { ok: true, v: null }; const c = clean(v, max); return c && c.length >= min && c.length <= max ? { ok: true, v: c } : { ok: false }; };
  const pick = (v, list) => (v === undefined || v === "" ? { ok: true, v: null } : list.includes(v) ? { ok: true, v } : { ok: false });
  const phone = opt(b.phone, 40, 4), address = opt(b.address, 200), type = pick(b.type, TYPES), bedrooms = pick(b.bedrooms, BEDROOMS),
    rented = pick(b.rented, RENTED), presence = pick(b.presence, PRESENCE);
  if (![phone, address, type, bedrooms, rented, presence].every((x) => x.ok)) return { ok: false };
  let services = [];
  if (b.services !== undefined) {
    if (!Array.isArray(b.services) || b.services.length > SERVICES.length || b.services.some((s) => !SERVICES.includes(s)) || new Set(b.services).size !== b.services.length) return { ok: false };
    services = [...b.services];
  }
  let notes = null;
  if (b.notes !== undefined && b.notes !== "") { notes = cleanNotes(b.notes); if (!notes || notes.length > 1500) return { ok: false }; }
  const trap = typeof b.website === "string" ? b.website.trim() !== "" : b.website !== undefined;
  return { ok: true, trap, value: { kind: b.kind, name, email, phone: phone.v, lang, address: address.v, type: type.v, bedrooms: bedrooms.v,
    rented: rented.v, presence: presence.v, services, notes } };
}

const KIND_LABEL = { care: "Ongoing care for their home", verify: "A one-time rental verification", inspect: "A one-time home inspection" };
const SERVICE_LABEL = { response: "24/7 on-site response", inspections: "Inspections with photo reports", cleaning: "Cleaning and check-in prep",
  bills: "HOA, utilities and predial payments", repairs: "Repairs and maintenance", advice: "Not sure yet, would like advice" };

/** The notice e-mail (plain text). The visitor's values appear only in the body, one per line. */
export function noticeMessage(v, cfg, live = false) {
  const to = live === true ? [CASASURE_TO, cfg.to] : [cfg.to];
  return { from: `MiCasaDirect <${cfg.from}>`, to, reply_to: v.email, subject: `${live === true ? "" : "[TEST] "}New CasaSure request from MiCasaDirect`,
    text: ["A property owner asked for CasaSure through the MiCasaDirect site.", "",
      `Looking for: ${KIND_LABEL[v.kind]}`, `Name: ${v.name}`, `Email: ${v.email}`, `WhatsApp / phone: ${v.phone || "-"}`,
      `Preferred language: ${v.lang === "es" ? "Spanish" : "English"}`, `Property: ${v.address || "-"}`, `Type: ${v.type || "-"}`, `Bedrooms: ${v.bedrooms || "-"}`,
      `Rented to guests: ${v.rented || "-"}`, `How much they are there: ${v.presence || "-"}`,
      `Help wanted: ${v.services.length ? v.services.map((s) => SERVICE_LABEL[s]).join("; ") : "-"}`, "", "Notes:", v.notes || "-", "",
      "Reply to this e-mail to answer them directly. The request is stored in the database (booking.care_request)."].join("\n") };
}

export const CONFIRMATION = Object.freeze({
  en: { subject: "We received your CasaSure request", text: ["Hola!", "", "Thank you for your request. Nadia or Alberto from CasaSure, our preferred property care partner in Bucerías, will contact you within 2 business days.", "",
    "If you have a question in the meantime, just reply to this email.", "", "Jillian and Joel", "MiCasaDirect by maraVilla Nayarit", "",
    "If you did not send this request, you can ignore this email."].join("\n") },
  es: { subject: "Recibimos tu solicitud para CasaSure", text: ["¡Hola!", "", "Gracias por tu solicitud. Nadia o Alberto de CasaSure, nuestro socio preferido para el cuidado de propiedades en Bucerías, te contactarán en un plazo de 2 días hábiles.", "",
    "Si tienes alguna pregunta mientras tanto, solo responde a este correo.", "", "Jillian y Joel", "MiCasaDirect by maraVilla Nayarit", "",
    "Si no enviaste esta solicitud, puedes ignorar este correo."].join("\n") }
});
export function confirmationMessage(email, lang, cfg, live = false) {
  const c = CONFIRMATION[lang === "es" ? "es" : "en"];
  return { from: `MiCasaDirect <${cfg.from}>`, to: [email], ...guestCopy(live), reply_to: cfg.to, subject: c.subject, text: c.text };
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
  log: (code) => console.warn(`[care-request] ${code}`)
});

export function createCareRequestHandler({ env, deps = {} }) {
  const d = { ...defaultDeps, ...deps };
  let pool = null;
  return async function handler(req, res) {
    const gate = hostInterestGate(env);
    if (!gate.ok) return send(res, 404, { code: "NOT_FOUND" });
    const cfg = gate.config;
    const live = isLiveDeployment(env);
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
    const v = validateCare(body);
    if (!v.ok) return send(res, 400, { code: "INVALID_FIELDS" });
    if (v.trap) return send(res, 200, { ok: true });
    try {
      if (!pool) { const lib = await d.loadPoolLib(); pool = d.createPool ? d.createPool(cfg) : lib.createBookingPool({ connectionString: cfg.databaseUrl, caPem: cfg.databaseCaPem }); }
      const bucket = (scope, value) => `${scope}:${createHmac("sha256", cfg.salt).update(`${scope}|${value}`).digest("hex")}`;
      const hit = async (scope, value, [w, max]) => (await pool.query("SELECT booking.rate_limit_hit($1, $2, $3) AS ok", [bucket(scope, value), w, max])).rows[0].ok === true;
      const raw = cfg.addressSource === "x-real-ip" ? req.headers["x-real-ip"] : null;
      const address = typeof raw === "string" && isIP(raw) !== 0 ? raw.toLowerCase() : null;
      const within = (address ? await hit("care_ip", address, LIMITS.perAddress) : await hit("care_shared", "all", LIMITS.unattributed)) && await hit("care_all", "all", LIMITS.all);
      if (!within) return send(res, 429, { code: "RATE_LIMITED" });
      const x = v.value;
      const id = (await pool.query("SELECT booking.care_request_add($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) AS id",
        [x.kind, x.name, x.email, x.phone, x.lang, x.address, x.type, x.bedrooms, x.rented, x.presence, x.services, x.notes])).rows[0].id;
      if (cfg.notice) {
        try {
          const r = await d.fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${cfg.notice.key}`, "Content-Type": "application/json" },
            body: JSON.stringify(noticeMessage(x, cfg.notice, live)), signal: AbortSignal.timeout(8000) });
          if (r && r.status >= 200 && r.status < 300) await pool.query("SELECT booking.care_request_notified($1) AS ok", [id]);
          else d.log("NOTICE_REFUSED");
        } catch { d.log("NOTICE_FAILED"); }
      }
      if (cfg.confirm) {
        try {
          const r = await d.fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${cfg.notice.key}`, "Content-Type": "application/json" },
            body: JSON.stringify(confirmationMessage(x.email, x.lang, cfg.notice, live)), signal: AbortSignal.timeout(8000) });
          if (!(r && r.status >= 200 && r.status < 300)) d.log("CONFIRMATION_REFUSED");
        } catch { d.log("CONFIRMATION_FAILED"); }
      }
      return send(res, 200, { ok: true });
    } catch {
      d.log("UNAVAILABLE");
      return send(res, 503, { code: "UNAVAILABLE" });
    }
  };
}
