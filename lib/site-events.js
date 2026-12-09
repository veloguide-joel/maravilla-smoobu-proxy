// lib/site-events.js — TRACK1 (owner request 2026-12-09): POST /api/site/event records ONE anonymous site event (migration 0043):
//   { event: "split_shown", from, to, guests, pairs }  or  { event: "split_click", from, to, guests, part, listingId }
// No personal data is accepted or stored. Same guards as the other public write routes (lib/gift-voucher.js): allowlisted origin, JSON
// only, small body, database rate limits (per client address or one shared bucket, plus a global cap). Off (404) without the database
// settings and the rate-limit salt.
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { allowedOrigins } from "./public-api.js";

export const MAX_BODY_BYTES = 512;
export const LIMITS = Object.freeze({ perAddress: [3600, 120], unattributed: [3600, 1000], all: [86400, 20000] });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const okDate = (s) => typeof s === "string" && DATE_RE.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z")) && new Date(s + "T00:00:00Z").toISOString().slice(0, 10) === s;
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/** -> { ok:true, value:{ event, from, to, guests, pairs, part, listingId } } | { ok:false } */
export function validateEvent(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false };
  const keys = Object.keys(b).sort().join(",");
  if (!okDate(b.from) || !okDate(b.to) || !(b.to > b.from) || (Date.parse(b.to) - Date.parse(b.from)) / 864e5 > 60 || !int(b.guests, 1, 30)) return { ok: false };
  if (b.event === "split_shown" && keys === "event,from,guests,pairs,to" && int(b.pairs, 0, 10))
    return { ok: true, value: { event: b.event, from: b.from, to: b.to, guests: b.guests, pairs: b.pairs, part: null, listingId: null } };
  if (b.event === "split_click" && keys === "event,from,guests,listingId,part,to" && (b.part === 1 || b.part === 2) && int(b.listingId, 1, 9007199254740991))
    return { ok: true, value: { event: b.event, from: b.from, to: b.to, guests: b.guests, pairs: null, part: b.part, listingId: b.listingId } };
  return { ok: false };
}

export function siteEventsGate(env) {
  const e = env || {};
  const str = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;
  if (e.MV_SITE_EVENTS === "off") return { ok: false };
  if (!str(e.BOOKING_DATABASE_URL, 4096) || !str(e.BOOKING_DATABASE_CA_PEM, 65536)) return { ok: false };
  if (typeof e.MV_RATE_LIMIT_SALT !== "string" || e.MV_RATE_LIMIT_SALT.length < 32 || e.MV_RATE_LIMIT_SALT.length > 256) return { ok: false };
  return { ok: true, config: Object.freeze({ databaseUrl: e.BOOKING_DATABASE_URL, databaseCaPem: e.BOOKING_DATABASE_CA_PEM, salt: e.MV_RATE_LIMIT_SALT,
    addressSource: e.MV_CLIENT_ADDRESS_SOURCE === "x-real-ip" ? "x-real-ip" : "none" }) };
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
const defaultDeps = Object.freeze({ loadPoolLib: async () => import("./booking-db/pool.js"), log: (code) => console.warn(`[site-events] ${code}`) });

export function createSiteEventHandler({ env, deps = {} }) {
  const d = { ...defaultDeps, ...deps };
  let pool = null;
  return async function handler(req, res) {
    const gate = siteEventsGate(env);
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
    const v = validateEvent(body);
    if (!v.ok) return send(res, 400, { code: "INVALID_FIELDS" });
    try {
      if (!pool) { const lib = await d.loadPoolLib(); pool = d.createPool ? d.createPool(cfg) : lib.createBookingPool({ connectionString: cfg.databaseUrl, caPem: cfg.databaseCaPem }); }
      const bucket = (scope, value) => `${scope}:${createHmac("sha256", cfg.salt).update(`${scope}|${value}`).digest("hex")}`;
      const hit = async (scope, value, [w, max]) => (await pool.query("SELECT booking.rate_limit_hit($1, $2, $3) AS ok", [bucket(scope, value), w, max])).rows[0].ok === true;
      const raw = cfg.addressSource === "x-real-ip" ? req.headers["x-real-ip"] : null;
      const address = typeof raw === "string" && isIP(raw) !== 0 ? raw.toLowerCase() : null;
      const within = (address ? await hit("evt_ip", address, LIMITS.perAddress) : await hit("evt_shared", "all", LIMITS.unattributed)) && await hit("evt_all", "all", LIMITS.all);
      if (!within) return send(res, 429, { code: "RATE_LIMITED" });
      const x = v.value;
      await pool.query("SELECT booking.site_event_record($1, $2::date, $3::date, $4, $5, $6, $7)", [x.event, x.from, x.to, x.guests, x.pairs, x.part, x.listingId]);
      return send(res, 204);
    } catch {
      d.log("UNAVAILABLE");
      return send(res, 503, { code: "UNAVAILABLE" });
    }
  };
}
