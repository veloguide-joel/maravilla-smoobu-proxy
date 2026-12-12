// lib/checkout/booking-confirmation-copy.js — Stage E7 guest notification: BILINGUAL BOOKING-CONFIRMATION COPY foundation (C36). PURE:
// no I/O, no clock, no environment, no network, no database, no transport, no credentials, no sender / recipient / contact data.
//
// Contract "bcc-v1" — versioned INDEPENDENTLY of the Stage 2 request/hash/render contract "gn-v1" (lib/checkout/guest-notification.js,
// 0016 notification_renders.template_version CHECK = 'gn-v1'), which is preserved byte-for-byte and still owns the ONE email-shaped request,
// its content hash and the injected-executor send path. THIS MODULE IS NOT YET INTEGRATED with that builder, the worker, or the SQL fence:
// binding it to a request / render contract requires a separately reviewed builder change and a migration (a new template_version).
//
// Product choice (ROOT, delegated authority, 2026-11-14): plain text, English and Mexican Spanish, EXPLICIT locale "en" | "es" (never
// guessed from a name, e-mail or country), brand "maraVilla", ONLY the template "booking_confirmed". No refund / cancellation / failure
// assurances, no links, no HTML, no access instructions, no policy text. The booking facts are TRUST input from reviewed state: rendering
// this copy is NOT proof that a payment was received, that a reservation is confirmed, or that anything was delivered.
import { formatUsd } from "./guest-notification.js";

export const COPY_CONTRACT_VERSION = "bcc-v1";
export const BRAND = "maraVilla";
export const LOCALES = Object.freeze(["en", "es"]);
export const TEMPLATES = Object.freeze(["booking_confirmed"]);
export const FACT_KEYS = Object.freeze(["checkIn", "checkOut", "currency", "guests", "nights", "ref", "totalMinor"]);
// DEP1: a deposit booking carries three more facts (bcc-v3 only): paid at checkout, the balance and its date (90 days before arrival)
export const DEPOSIT_FACT_KEYS = Object.freeze([...FACT_KEYS, "balanceDueOn", "balanceMinor", "paidNowMinor"]);
export const COPY_KEYS = Object.freeze(["contractVersion", "locale", "subject", "template", "text"]);
export const LIMITS = Object.freeze({ maxNights: 365, maxGuests: 50, maxTotalMinor: 1_000_000_000 });   // USD 10,000,000.00 ceiling on a confirmation

const REF_RE = /^MV-[A-Z0-9]{6,10}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

const refuse = (code) => Object.freeze({ ok: false, code });
export const INPUT_KEYS = Object.freeze(["facts", "locale", "template"]);

/**
 * Descriptor-based EXACT-SHAPE extraction (C37 / ROOT F1): a plain or null-prototype object whose OWN keys (Reflect.ownKeys — string AND
 * symbol, enumerable or hidden) are exactly `keys` — same length AND every reported key a string member of `keys` — each an own ENUMERABLE
 * DATA property. Accessors are rejected WITHOUT being invoked;
 * hidden / symbol extras are rejected; nothing is coerced. Any trap thrown by a hostile prototype, descriptor or Proxy inside this pure
 * boundary maps to `code` (never rethrown, never echoed). Returns a one-time plain snapshot of the values, or { code }.
 */
function extractExact(obj, keys, code) {
  try {
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return { code };
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) return { code };
    const own = Reflect.ownKeys(obj);                                             // snapshotted once (string AND symbol, enumerable or hidden)
    if (own.length !== keys.length) return { code };
    for (const k of own) if (typeof k !== "string" || !keys.includes(k)) return { code };   // membership, not just count (C38)
    const out = {};
    for (const k of keys) {
      const d = Object.getOwnPropertyDescriptor(obj, k);
      if (d === undefined || d.enumerable !== true || !Object.hasOwn(d, "value")) return { code };
      out[k] = d.value;
    }
    return { values: out };
  } catch {
    return { code };
  }
}

/** "YYYY-MM-DD" → UTC epoch ms of that REAL calendar day (leap days included), or null (shape, range, Feb 30, Apr 31, …) */
export function calendarDayMs(s) {
  if (typeof s !== "string") return null;
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (y < 2000 || y > 2199 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d ? t : null;
}

/** DEP1 (bcc-v3 only): the seven facts plus a CONSISTENT deposit split (half rounded up now; balance date 90 days before check-in) */
function validateDepositFacts(facts) {
  const x = extractExact(facts, DEPOSIT_FACT_KEYS, "FACTS_SHAPE");
  if (x.code) return x;
  const { balanceDueOn, balanceMinor, paidNowMinor, ...seven } = x.values;
  const v = validateFacts(seven);
  if (v.code) return v;
  const t = v.facts.totalMinor;
  if (!Number.isSafeInteger(paidNowMinor) || paidNowMinor !== Math.ceil(t / 2) || !Number.isSafeInteger(balanceMinor) || balanceMinor !== t - paidNowMinor || balanceMinor < 1) return { code: "AMOUNT_INVALID" };
  const due = calendarDayMs(balanceDueOn), arrive = calendarDayMs(v.facts.checkIn);
  if (due === null || arrive === null || arrive - due !== 90 * DAY_MS) return { code: "DATE_INVALID" };
  return { facts: Object.freeze({ ...v.facts, paidNowMinor, balanceMinor, balanceDueOn }) };
}
/** strict facts validation → frozen copy of the seven facts, or a code */
function validateFacts(facts) {
  const x = extractExact(facts, FACT_KEYS, "FACTS_SHAPE");
  if (x.code) return x;
  const { ref, checkIn, checkOut, nights, guests, totalMinor, currency } = x.values;
  if (typeof ref !== "string" || !REF_RE.test(ref)) return { code: "REF_INVALID" };
  const inMs = calendarDayMs(checkIn), outMs = calendarDayMs(checkOut);
  if (inMs === null || outMs === null) return { code: "DATE_INVALID" };
  if (!(outMs > inMs)) return { code: "DATE_ORDER_INVALID" };
  const diff = (outMs - inMs) / DAY_MS;
  if (!Number.isSafeInteger(nights) || nights < 1 || nights > LIMITS.maxNights || nights !== diff) return { code: "NIGHTS_MISMATCH" };
  if (!Number.isSafeInteger(guests) || guests < 1 || guests > LIMITS.maxGuests) return { code: "GUESTS_INVALID" };
  if (currency !== "USD") return { code: "CURRENCY_NOT_SUPPORTED" };
  if (!Number.isSafeInteger(totalMinor) || totalMinor < 1 || totalMinor > LIMITS.maxTotalMinor) return { code: "AMOUNT_INVALID" };
  return { facts: Object.freeze({ ref, checkIn, checkOut, nights, guests, totalMinor, currency }) };
}

/** the copy itself: plain text lines only; identical structure in both locales; the amount is the explicit USD form in both */
function lines(locale, f) {
  const usd = formatUsd(f.totalMinor);
  if (locale === "en") {
    return { subject: `Your ${BRAND} booking ${f.ref} is confirmed`,
      text: [`Your ${BRAND} booking ${f.ref} is confirmed.`, `Booking reference: ${f.ref}`, `Check-in: ${f.checkIn}`, `Check-out: ${f.checkOut}`,
        `Nights: ${f.nights}`, `Guests: ${f.guests}`, `Payment received: ${usd}`, "", BRAND].join("\n") };
  }
  return { subject: `Tu reservación de ${BRAND} ${f.ref} está confirmada`,
    text: [`Tu reservación de ${BRAND} ${f.ref} está confirmada.`, `Referencia de la reservación: ${f.ref}`, `Llegada (check-in): ${f.checkIn}`, `Salida (check-out): ${f.checkOut}`,
      `Noches: ${f.nights}`, `Huéspedes: ${f.guests}`, `Pago recibido: ${usd}`, "", BRAND].join("\n") };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Contract "bcc-v2" (P2d-3, owner decision 2026-11-20): brand MiCasaDirect, the total is stated as taxes included, and the owner's
// cancellation policy with the contact address. Same seven facts, same validation, same locales. "bcc-v1" above is unchanged.
export const COPY_CONTRACT_VERSION_V2 = "bcc-v2";
export const BRAND_V2 = "MiCasaDirect";
export const CANCELLATION_CONTACT = "info@micasadirect.com";

const V2_ES_90 = "90 días o más antes de la llegada: reembolsamos el monto pagado, incluidos los impuestos, menos un cargo por cancelación de US$250 más 16% de IVA (US$290 en total).";
const V2_ES_89 = "89 días o menos antes de la llegada: no hay reembolso. El monto pagado, menos el mismo cargo de US$290, se convierte en un crédito para una nueva estancia en la misma propiedad. La nueva estancia debe comenzar dentro de un año a partir de tu fecha de llegada original. El crédito no puede usarse en ninguna otra propiedad.";
function linesV2(locale, f) {
  const usd = formatUsd(f.totalMinor);
  if (locale === "en") {
    return { subject: `Your ${BRAND_V2} booking ${f.ref} is confirmed`,
      text: [`Your ${BRAND_V2} booking ${f.ref} is confirmed.`, `Booking reference: ${f.ref}`, `Check-in: ${f.checkIn}`, `Check-out: ${f.checkOut}`,
        `Nights: ${f.nights}`, `Guests: ${f.guests}`, `Payment received: ${usd} (taxes included)`, "",
        "Cancellation policy",
        `To cancel, email ${CANCELLATION_CONTACT} with your booking reference.`,
        "90 days or more before arrival: we refund the amount you paid, including taxes, less a cancellation fee of US$250 plus 16% IVA (US$290 in total).",
        "89 days or fewer before arrival: no refund. The amount you paid, less the same US$290 fee, becomes a credit toward a new stay at the same property. The new stay must begin within one year of your original arrival date. The credit cannot be used at any other property.",
        "", BRAND_V2].join("\n") };
  }
  return { subject: `Tu reservación de ${BRAND_V2} ${f.ref} está confirmada`,
    text: [`Tu reservación de ${BRAND_V2} ${f.ref} está confirmada.`, `Referencia de la reservación: ${f.ref}`, `Llegada (check-in): ${f.checkIn}`, `Salida (check-out): ${f.checkOut}`,
      `Noches: ${f.nights}`, `Huéspedes: ${f.guests}`, `Pago recibido: ${usd} (impuestos incluidos)`, "",
      "Política de cancelación",
      `Para cancelar, escribe a ${CANCELLATION_CONTACT} con tu referencia de reservación.`,
      V2_ES_90, V2_ES_89,
      "", BRAND_V2].join("\n") };
}

/** renderBookingConfirmationV2: the same input, validation and refusal codes as renderBookingConfirmation; copy.contractVersion "bcc-v2". */
export function renderBookingConfirmationV2(input) {
  const x = extractExact(input, INPUT_KEYS, "INPUT_INVALID");
  if (x.code) return refuse(x.code);
  const { template, locale, facts } = x.values;
  if (!TEMPLATES.includes(template)) return refuse("TEMPLATE_INVALID");
  if (!LOCALES.includes(locale)) return refuse("LOCALE_INVALID");
  const v = validateFacts(facts);
  if (v.code) return refuse(v.code);
  const c = linesV2(locale, v.facts);
  return Object.freeze({ ok: true, copy: Object.freeze({ contractVersion: COPY_CONTRACT_VERSION_V2, template, locale, subject: c.subject, text: c.text }) });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Contract "bcc-v3" (E3, owner-approved wording 2026-11-28): the home's name, readable dates, and the Manage my booking link (the
// booking reference travels in the URL fragment, which browsers never send to a server). Same seven facts and validation as before;
// ONE extra input, `home` (the home's public name, supplied by the caller from the fixed list in home-names.js -- it is NOT a database
// fact, and it is bound into the content hash like every other word of the text). "bcc-v1" and "bcc-v2" are unchanged.
export const COPY_CONTRACT_VERSION_V3 = "bcc-v3";
export const INPUT_KEYS_V3 = Object.freeze(["facts", "home", "locale", "template"]);
export const MANAGE_URL = "https://book.micasadirect.com/manage.html";
export const HOME_RE = /^[^\u0000-\u001f\u007f<>]{1,120}$/;
const DAYS = Object.freeze({ en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"], es: ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"] });
const MONTHS = Object.freeze({ en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  es: ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"] });
/** "2027-05-18" -> "Tuesday, May 18, 2027" (en) | "martes, 18 de mayo de 2027" (es). Fixed tables: no Intl, no locale data, no clock. */
export function longDate(locale, iso) {
  const t = calendarDayMs(iso);
  if (t === null || !Object.hasOwn(DAYS, locale)) return null;
  const d = new Date(t), wd = DAYS[locale][d.getUTCDay()], mo = MONTHS[locale][d.getUTCMonth()];
  return locale === "en" ? `${wd}, ${mo} ${d.getUTCDate()}, ${d.getUTCFullYear()}` : `${wd}, ${d.getUTCDate()} de ${mo} de ${d.getUTCFullYear()}`;
}

function linesV3(locale, f, home) {
  const usd = formatUsd(f.totalMinor), link = locale === "es" ? `${MANAGE_URL}?lang=es#${f.ref}` : `${MANAGE_URL}#${f.ref}`;   // ES3: Spanish opens the page in Spanish
  const dep = Number.isSafeInteger(f.paidNowMinor);                                   // DEP1: a deposit booking (validated split)
  const payEn = dep ? [`Total for your stay: ${usd} (taxes included)`, `Payment received today: ${formatUsd(f.paidNowMinor)} (50% deposit)`,
    `Balance: ${formatUsd(f.balanceMinor)}, charged automatically to the same card on ${longDate("en", f.balanceDueOn)}. We will send you a receipt.`]
    : [`Payment received: ${usd} (taxes included)`];
  const payEs = dep ? [`Total de tu estancia: ${usd} (impuestos incluidos)`, `Pago recibido hoy: ${formatUsd(f.paidNowMinor)} (depósito del 50%)`,
    `Saldo: ${formatUsd(f.balanceMinor)}, se cobrará automáticamente a la misma tarjeta el ${longDate("es", f.balanceDueOn)}. Te enviaremos un recibo.`]
    : [`Pago recibido: ${usd} (impuestos incluidos)`];
  if (locale === "en") {
    return { subject: `Your ${BRAND_V2} booking ${f.ref} is confirmed`,
      text: [`Your ${BRAND_V2} booking is confirmed.`, "", `Home: ${home}`, `Booking reference: ${f.ref}`, `Check-in: ${longDate("en", f.checkIn)}`, `Check-out: ${longDate("en", f.checkOut)}`,
        `Nights: ${f.nights}`, `Guests: ${f.guests}`, ...payEn, "",
        "View your booking, or ask to change or cancel it:", link, "You will need this booking reference and the email address you booked with.", "",
        "Cancellation policy",
        `To cancel, email ${CANCELLATION_CONTACT} with your booking reference.`,
        "90 days or more before arrival: we refund the amount you paid, including taxes, less a cancellation fee of US$250 plus 16% IVA (US$290 in total).",
        "89 days or fewer before arrival: no refund. The amount you paid, less the same US$290 fee, becomes a credit toward a new stay at the same property. The new stay must begin within one year of your original arrival date. The credit cannot be used at any other property.",
        "", `Questions? Write to ${CANCELLATION_CONTACT}.`, "", BRAND_V2].join("\n") };
  }
  return { subject: `Tu reservación de ${BRAND_V2} ${f.ref} está confirmada`,
    text: [`Tu reservación de ${BRAND_V2} está confirmada.`, "", `Propiedad: ${home}`, `Referencia de la reservación: ${f.ref}`, `Llegada (check-in): ${longDate("es", f.checkIn)}`, `Salida (check-out): ${longDate("es", f.checkOut)}`,
      `Noches: ${f.nights}`, `Huéspedes: ${f.guests}`, ...payEs, "",
      "Consulta tu reservación, o solicita un cambio o una cancelación:", link, "Necesitarás esta referencia de reservación y el correo electrónico con el que reservaste.", "",
      "Política de cancelación",
      `Para cancelar, escribe a ${CANCELLATION_CONTACT} con tu referencia de reservación.`,
      V2_ES_90, V2_ES_89,
      "", `¿Preguntas? Escribe a ${CANCELLATION_CONTACT}.`, "", BRAND_V2].join("\n") };
}

const isDepositShape = (f) => { try { return f !== null && typeof f === "object" && Object.hasOwn(f, "paidNowMinor"); } catch { return false; } };
/** renderBookingConfirmationV3({ template, locale, facts, home }): codes of renderBookingConfirmation + HOME_INVALID; copy.contractVersion "bcc-v3". */
export function renderBookingConfirmationV3(input) {
  const x = extractExact(input, INPUT_KEYS_V3, "INPUT_INVALID");
  if (x.code) return refuse(x.code);
  const { template, locale, facts, home } = x.values;
  if (!TEMPLATES.includes(template)) return refuse("TEMPLATE_INVALID");
  if (!LOCALES.includes(locale)) return refuse("LOCALE_INVALID");
  if (typeof home !== "string" || !HOME_RE.test(home) || home.trim() !== home) return refuse("HOME_INVALID");
  const v = isDepositShape(facts) ? validateDepositFacts(facts) : validateFacts(facts);   // DEP1
  if (v.code) return refuse(v.code);
  const c = linesV3(locale, v.facts, home);
  return Object.freeze({ ok: true, copy: Object.freeze({ contractVersion: COPY_CONTRACT_VERSION_V3, template, locale, subject: c.subject, text: c.text }) });
}

/**
 * renderBookingConfirmation({ template, locale, facts }) → { ok:true, copy } | { ok:false, code }
 *   copy = frozen { contractVersion:"bcc-v1", template:"booking_confirmed", locale, subject, text } (plain text; deterministic for equal input)
 *   codes: INPUT_INVALID | TEMPLATE_INVALID | LOCALE_INVALID | FACTS_SHAPE | REF_INVALID | DATE_INVALID | DATE_ORDER_INVALID |
 *          NIGHTS_MISMATCH | GUESTS_INVALID | CURRENCY_NOT_SUPPORTED | AMOUNT_INVALID
 * Nothing is coerced or guessed; every refusal is code-only (no input echoed, no exception escapes the pure validation boundary).
 * Shape is checked on own property descriptors (exact key sets incl. hidden/symbol keys; enumerable data fields only; accessors refused
 * without invocation; hostile prototype/descriptor/Proxy traps → INPUT_INVALID / FACTS_SHAPE); validated values are snapshotted once.
 */
export function renderBookingConfirmation(input) {
  const x = extractExact(input, INPUT_KEYS, "INPUT_INVALID");
  if (x.code) return refuse(x.code);
  const { template, locale, facts } = x.values;
  if (!TEMPLATES.includes(template)) return refuse("TEMPLATE_INVALID");
  if (!LOCALES.includes(locale)) return refuse("LOCALE_INVALID");
  const v = validateFacts(facts);
  if (v.code) return refuse(v.code);
  const c = lines(locale, v.facts);
  return Object.freeze({ ok: true, copy: Object.freeze({ contractVersion: COPY_CONTRACT_VERSION, template, locale, subject: c.subject, text: c.text }) });
}
