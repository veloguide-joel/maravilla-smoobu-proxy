// lib/checkout/balance-copy.js — DEP1 stage 2: the e-mails about a deposit booking's balance (plain text, English).
// PURE: no I/O, no clock. Amounts and dates come from the database (booking.balance_work); every value is validated here.
//   receipt   the balance was charged (saved card or payment link)
//   failure   the saved card was declined: pay through Manage booking
//   reminder  3 days later, still unpaid
//   owner     to the owners: a balance is unpaid after 7 days (or could not be e-mailed); nothing is cancelled automatically

export const BALANCE_SENDER = "MiCasaDirect <bookings@mail.micasadirect.com>";
export const BALANCE_REPLY_TO = "info@micasadirect.com";
export const MANAGE_URL = "https://book.micasadirect.com/manage.html";
const REF_RE = /^MV-[A-Z0-9]{6,10}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NAME_RE = /^[^\u0000-\u001f\u007f<>]{1,80}$/;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export const usd = (minor) => `$${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
export function dateWords(iso) {
  if (typeof iso !== "string" || !DATE_RE.test(iso)) return null;
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}
const refuse = (code) => Object.freeze({ ok: false, code });

/** renderBalanceEmail(kind, { ref, firstName?, home, from, to, amountMinor, totalMinor?, dueOn? }) -> { ok, subject, text } | { ok:false, code } */
export function renderBalanceEmail(kind, f) {
  if (!f || typeof f !== "object") return refuse("FACTS_INVALID");
  if (typeof f.ref !== "string" || !REF_RE.test(f.ref)) return refuse("REF_INVALID");
  if (!Number.isSafeInteger(f.amountMinor) || f.amountMinor < 50) return refuse("AMOUNT_INVALID");
  const from = dateWords(f.from), to = dateWords(f.to);
  if (!from || !to) return refuse("DATE_INVALID");
  const home = typeof f.home === "string" && NAME_RE.test(f.home) ? f.home : "your MiCasaDirect home";
  const hi = typeof f.firstName === "string" && NAME_RE.test(f.firstName.trim()) ? `Hi ${f.firstName.trim()},` : "Hello,";
  const link = `${MANAGE_URL}#${f.ref}`;
  const stay = `${home}, ${from} to ${to}`;
  const sign = ["", `Questions? Write to ${BALANCE_REPLY_TO}.`, "", "MiCasaDirect"];
  if (kind === "receipt") {
    return Object.freeze({ ok: true, subject: `Receipt: balance paid for booking ${f.ref}`,
      text: [hi, "", `We received the balance of ${usd(f.amountMinor)} for your stay at ${stay}.`, "Your booking is now paid in full.", "",
        `Booking reference: ${f.ref}`, `View your booking: ${link}`, ...sign].join("\n") });
  }
  if (kind === "failure" || kind === "reminder") {
    const due = dateWords(f.dueOn);
    if (!due) return refuse("DATE_INVALID");
    const first = kind === "failure"
      ? `We tried to charge the balance of ${usd(f.amountMinor)} for your stay at ${stay} to the card you booked with, but the payment did not go through.`
      : `A reminder: the balance of ${usd(f.amountMinor)} for your stay at ${stay} is still unpaid.`;
    return Object.freeze({ ok: true, subject: kind === "failure" ? `Action needed: balance for booking ${f.ref}` : `Reminder: balance for booking ${f.ref}`,
      text: [hi, "", first, "", "You can pay it securely here:", link,
        "Enter your booking reference and the email address you booked with, then choose Pay the balance.", "",
        `Booking reference: ${f.ref}`, `Balance due since: ${due}`, ...sign].join("\n") });
  }
  if (kind === "owner") {
    const due = dateWords(f.dueOn);
    if (!due) return refuse("DATE_INVALID");
    return Object.freeze({ ok: true, subject: `Balance unpaid: booking ${f.ref}`,
      text: [`The balance of ${usd(f.amountMinor)} for booking ${f.ref} (${stay}) is still unpaid.`, `It was due on ${due}. The saved card was declined and the guest was sent the payment link.`,
        "Nothing has been cancelled. Please contact the guest, or decide whether to cancel the booking.", "", "MiCasaDirect booking system"].join("\n") });
  }
  return refuse("KIND_INVALID");
}
