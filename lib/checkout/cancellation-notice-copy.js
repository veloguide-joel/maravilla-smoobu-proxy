// lib/checkout/cancellation-notice-copy.js — XC2 (owner-approved wording, 2026-11-29).
// The two e-mails a guest gets after the host cancels in Hostaway: "cancelled" (never mentions an amount) and "refunded" (the amount the
// runner read from Stripe). Pure: no I/O, no clock. ES3: English, or Mexican Spanish when the guest booked on the Spanish site (lang "es").
import { longDate } from "./booking-confirmation-copy.js";

export const NOTICE_KINDS = Object.freeze(["cancelled", "refunded"]);
export const NOTICE_SUPPORT_EMAIL = "info@micasadirect.com";
const NAME_RE = /^[^\r\n\u0000-\u001f<>]{1,100}$/;
const HOME_RE = /^[^\r\n\u0000-\u001f<>]{1,120}$/;
const REF_RE = /^MV-[A-Z0-9]{6,10}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "$1,234.50 USD" from integer minor units (USD only). */
export function usd(minor) {
  if (!Number.isSafeInteger(minor) || minor <= 0) return null;
  const whole = Math.floor(minor / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `$${whole}.${String(minor % 100).padStart(2, "0")} USD`;
}

/**
 * renderCancellationNotice({ kind, firstName, home, from, to, ref, refundedMinor, currency, lang? }) -> { ok:true, subject, text } | { ok:false, code }
 * refundedMinor / currency are required for "refunded" (USD only) and ignored for "cancelled".
 */
export function renderCancellationNotice(input) {
  const refuse = (code) => Object.freeze({ ok: false, code });
  if (input === null || typeof input !== "object") return refuse("INPUT_INVALID");
  const { kind, firstName, home, from, to, ref } = input;
  if (!NOTICE_KINDS.includes(kind)) return refuse("KIND_INVALID");
  if (typeof firstName !== "string" || !NAME_RE.test(firstName.trim())) return refuse("NAME_INVALID");
  if (typeof home !== "string" || !HOME_RE.test(home)) return refuse("HOME_INVALID");
  if (typeof ref !== "string" || !REF_RE.test(ref)) return refuse("REF_INVALID");
  if (typeof from !== "string" || !DATE_RE.test(from) || typeof to !== "string" || !DATE_RE.test(to)) return refuse("DATES_INVALID");
  const es = input.lang === "es";                                           // ES3
  const a = longDate(es ? "es" : "en", from), b = longDate(es ? "es" : "en", to);
  if (typeof a !== "string" || typeof b !== "string" || a === "" || b === "") return refuse("DATES_INVALID");
  if (es) return noticeEs(kind, input, firstName.trim(), home, a, b, ref);
  const stay = [`Home: ${home}`, `Dates: ${a} to ${b}`, `Booking reference: ${ref}`];
  const foot = ["", `Questions? Reply to this email or write to ${NOTICE_SUPPORT_EMAIL}.`, "", "MiCasaDirect"];
  const hello = `Hello ${firstName.trim()},`;
  if (kind === "cancelled") {
    return Object.freeze({ ok: true, subject: "Your MiCasaDirect booking has been cancelled",
      text: [hello, "", "Your booking has been cancelled.", "", ...stay, "",
        "If a refund applies under the cancellation policy, we will email you separately once it has been issued.", ...foot].join("\n") });
  }
  if (input.currency !== "USD") return refuse("CURRENCY_NOT_SUPPORTED");
  const amount = usd(input.refundedMinor);
  if (amount === null) return refuse("AMOUNT_INVALID");
  return Object.freeze({ ok: true, subject: "Your MiCasaDirect refund has been issued",
    text: [hello, "", `We have refunded ${amount} to the card you paid with. Banks usually take 5 to 10 business days to show it.`, "", ...stay, ...foot].join("\n") });
}

/** ES3: the same two e-mails in Mexican Spanish (same facts, same checks) */
function noticeEs(kind, input, name, home, a, b, ref) {
  const stay = [`Propiedad: ${home}`, `Fechas: del ${a} al ${b}`, `Referencia de la reservación: ${ref}`];
  const foot = ["", `¿Preguntas? Responde a este correo o escribe a ${NOTICE_SUPPORT_EMAIL}.`, "", "MiCasaDirect"];
  const hello = `Hola, ${name}:`;
  if (kind === "cancelled") {
    return Object.freeze({ ok: true, subject: "Tu reservación de MiCasaDirect fue cancelada",
      text: [hello, "", "Tu reservación fue cancelada.", "", ...stay, "",
        "Si te corresponde un reembolso según la política de cancelación, te enviaremos otro correo en cuanto lo hayamos hecho.", ...foot].join("\n") });
  }
  if (input.currency !== "USD") return Object.freeze({ ok: false, code: "CURRENCY_NOT_SUPPORTED" });
  const amount = usd(input.refundedMinor);
  if (amount === null) return Object.freeze({ ok: false, code: "AMOUNT_INVALID" });
  return Object.freeze({ ok: true, subject: "Tu reembolso de MiCasaDirect ya fue emitido",
    text: [hello, "", `Reembolsamos ${amount} a la tarjeta con la que pagaste. Los bancos suelen tardar de 5 a 10 días hábiles en reflejarlo.`, "", ...stay, ...foot].join("\n") });
}

/** The one-line note the owner gets alongside each guest e-mail. Carries the booking reference only (no guest details). */
export function renderOwnerNote({ kind, ref, refundedMinor }) {
  if (kind === "cancelled") return Object.freeze({ subject: `Booking ${ref}: cancelled in Hostaway, guest emailed`,
    text: `Booking ${ref} was cancelled in Hostaway. The dates are released and the guest has been sent the cancellation email.\nIf a refund applies, make it in Stripe; the guest is emailed the amount automatically.` });
  return Object.freeze({ subject: `Booking ${ref}: refund of ${usd(refundedMinor)} recorded, guest emailed`,
    text: `A refund of ${usd(refundedMinor)} was seen in Stripe for booking ${ref}. It is recorded and the guest has been sent the refund email.` });
}
