// lib/host-interest.js — HS3 (owner decision 2026-11-28). POST /api/hosts/interest: the "List your property" interest list.
//
// Public, write-only, and separate from the booking / payment code (it shares only the database and the public CORS allowlist):
//   1. 404 unless the booking database settings and the rate-limit salt are present.
//   2. Origin must be on the public allowlist (lib/public-api.js); anything else: 403. OPTIONS answers the preflight.
//   3. POST only; no query string; JSON only; at most 4 KiB; exactly the known fields.
//   4. Field shapes are checked before any dependency is loaded. A filled `website` field (a trap humans never see) is answered 200
//      and dropped.
//   5. Rate limits (database clock, shared by every worker): per client address or one shared bucket, plus a global cap.
//   6. The row is added through booking.host_interest_add (0032); the runtime role cannot read the list back.
//   7. Notice to the owner: best effort. Only when MV_HOST_INTEREST_RESEND_KEY, MV_HOST_INTEREST_FROM and MV_HOST_INTEREST_TO are all
//      set; a failed or unconfigured notice never fails the sign-up (the row is the record; notified_at stays empty).
//   8. Confirmation to the person who signed up (owner request 2026-11-28): best effort, only when the notice settings are present AND
//      MV_HOST_INTEREST_CONFIRM=enabled. FIXED wording: nothing the visitor typed is put into it (the address is typed by a stranger, so
//      the message must be harmless to whoever receives it); replies go to the owner. The rate limits above bound how many can be sent.
// The reply is { ok: true } and nothing else. Nothing the visitor typed is logged.
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { allowedOrigins } from "./public-api.js";
import { guestCopy, isLiveDeployment } from "./notify/guest-copy.js";

export const MAX_BODY_BYTES = 4096;
export const HOMES = Object.freeze(["1", "2-4", "5+"]);
export const LIMITS = Object.freeze({ perAddress: Object.freeze([3600, 5]), unattributed: Object.freeze([3600, 30]), all: Object.freeze([86400, 200]) });
const FIELDS = new Set(["name", "email", "where", "homes", "airbnb", "website"]);
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,189}\.[^@\s]{1,24}$/;
const KEY_RE = /^re_[A-Za-z0-9_]{8,200}$/;
const ADDRESS_RE = /^[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,24}$/;
const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max + 1) : null);

/** validateInterest(body) -> { ok:true, trap:boolean, value:{name,email,where|null,homes,airbnb|null} } | { ok:false } */
export function validateInterest(b) {
  if (b === null || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((k) => !FIELDS.has(k))) return { ok: false };
  const name = clean(b.name, 120), email = clean(b.email, 254);
  if (!name || name.length > 120 || !email || email.length > 254 || !EMAIL_RE.test(email)) return { ok: false };
  if (typeof b.homes !== "string" || !HOMES.includes(b.homes)) return { ok: false };
  let where = null, airbnb = null;
  if (b.where !== undefined && b.where !== "") { where = clean(b.where, 200); if (!where || where.length > 200) return { ok: false }; }
  if (b.airbnb !== undefined && b.airbnb !== "") {
    airbnb = clean(b.airbnb, 500);
    if (!airbnb || airbnb.length > 500 || airbnb.length < 12 || !/^https:\/\/[^\s]+$/.test(airbnb)) return { ok: false };
  }
  const trap = typeof b.website === "string" ? b.website.trim() !== "" : b.website !== undefined;
  return { ok: true, trap, value: { name, email, where, homes: b.homes, airbnb } };
}

/** Settings: { ok:true, config } only when the database and salt are present; the notice settings are optional and all-or-nothing. */
export function hostInterestGate(env) {
  const e = env || {};
  const str = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;
  if (!str(e.BOOKING_DATABASE_URL, 4096) || !str(e.BOOKING_DATABASE_CA_PEM, 65536)) return { ok: false };
  if (typeof e.MV_RATE_LIMIT_SALT !== "string" || e.MV_RATE_LIMIT_SALT.length < 32 || e.MV_RATE_LIMIT_SALT.length > 256) return { ok: false };
  const notice = str(e.MV_HOST_INTEREST_RESEND_KEY, 210) && KEY_RE.test(e.MV_HOST_INTEREST_RESEND_KEY) && str(e.MV_HOST_INTEREST_FROM, 254)
    && ADDRESS_RE.test(e.MV_HOST_INTEREST_FROM) && str(e.MV_HOST_INTEREST_TO, 254) && ADDRESS_RE.test(e.MV_HOST_INTEREST_TO)
    ? Object.freeze({ key: e.MV_HOST_INTEREST_RESEND_KEY, from: e.MV_HOST_INTEREST_FROM, to: e.MV_HOST_INTEREST_TO }) : null;
  return { ok: true, config: Object.freeze({ databaseUrl: e.BOOKING_DATABASE_URL, databaseCaPem: e.BOOKING_DATABASE_CA_PEM, salt: e.MV_RATE_LIMIT_SALT,
    addressSource: e.MV_CLIENT_ADDRESS_SOURCE === "x-real-ip" ? "x-real-ip" : "none", notice, confirm: notice !== null && e.MV_HOST_INTEREST_CONFIRM === "enabled", live: isLiveDeployment(e) }) };
}

/** The notice e-mail (plain text). The visitor's values appear only in the body, one per line. */
export function noticeMessage(v, cfg) {
  return { from: `MiCasaDirect <${cfg.from}>`, to: [cfg.to], reply_to: v.email, subject: "New host interest sign-up",
    text: ["A vacation-rental owner joined the MiCasaDirect interest list.", "", `Name: ${v.name}`, `Email: ${v.email}`, `Property location: ${v.where || "-"}`,
      `Homes to list: ${v.homes}`, `Airbnb listing: ${v.airbnb || "-"}`, "", "This sign-up is stored in the database (booking.host_interest)."].join("\n") };
}

/** The confirmation to the person who signed up. Fixed text only; the recipient is the one value taken from the visitor. */
export const CONFIRMATION_SUBJECT = "You are on the MiCasaDirect host interest list";
export const CONFIRMATION_TEXT = ["Hola!", "", "Thank you for your interest in listing your vacation rental on MiCasaDirect. You are on our interest list.", "",
  "What happens next: we will write to you before the first group of hosts joins in March 2027, with the details and the next steps. There is no charge and no commitment.", "",
  "If you have a question in the meantime, just reply to this email.", "", "Jillian and Joel", "MiCasaDirect by maraVilla Nayarit", "",
  "If you did not ask to join this list, you can ignore this email and you will not hear from us again."].join("\n");
export function confirmationMessage(email, cfg, live = false) {
  return { from: `MiCasaDirect <${cfg.from}>`, to: [email], ...guestCopy(live), reply_to: cfg.to, subject: CONFIRMATION_SUBJECT, text: CONFIRMATION_TEXT };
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
  log: (code) => console.warn(`[host-interest] ${code}`)
});

export function createHostInterestHandler({ env, deps = {} }) {
  const d = { ...defaultDeps, ...deps };
  let pool = null;
  return async function handler(req, res) {
    const gate = hostInterestGate(env);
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
    const v = validateInterest(body);
    if (!v.ok) return send(res, 400, { code: "INVALID_FIELDS" });
    if (v.trap) return send(res, 200, { ok: true });
    try {
      if (!pool) { const lib = await d.loadPoolLib(); pool = d.createPool ? d.createPool(cfg) : lib.createBookingPool({ connectionString: cfg.databaseUrl, caPem: cfg.databaseCaPem }); }
      const bucket = (scope, value) => `${scope}:${createHmac("sha256", cfg.salt).update(`${scope}|${value}`).digest("hex")}`;
      const hit = async (scope, value, [w, max]) => (await pool.query("SELECT booking.rate_limit_hit($1, $2, $3) AS ok", [bucket(scope, value), w, max])).rows[0].ok === true;
      const raw = cfg.addressSource === "x-real-ip" ? req.headers["x-real-ip"] : null;
      const address = typeof raw === "string" && isIP(raw) !== 0 ? raw.toLowerCase() : null;
      const within = (address ? await hit("hosts_ip", address, LIMITS.perAddress) : await hit("hosts_shared", "all", LIMITS.unattributed)) && await hit("hosts_all", "all", LIMITS.all);
      if (!within) return send(res, 429, { code: "RATE_LIMITED" });
      const x = v.value;
      const id = (await pool.query("SELECT booking.host_interest_add($1, $2, $3, $4, $5) AS id", [x.name, x.email, x.where, x.homes, x.airbnb])).rows[0].id;
      if (cfg.notice) {
        try {
          const r = await d.fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${cfg.notice.key}`, "Content-Type": "application/json" },
            body: JSON.stringify(noticeMessage(x, cfg.notice)), signal: AbortSignal.timeout(8000) });
          if (r && r.status >= 200 && r.status < 300) await pool.query("SELECT booking.host_interest_notified($1) AS ok", [id]);
          else d.log("NOTICE_REFUSED");
        } catch { d.log("NOTICE_FAILED"); }
      }
      if (cfg.confirm) {
        try {
          const r = await d.fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${cfg.notice.key}`, "Content-Type": "application/json" },
            body: JSON.stringify(confirmationMessage(x.email, cfg.notice, cfg.live)), signal: AbortSignal.timeout(8000) });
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
