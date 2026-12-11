// lib/checkout/guest-lang.js -- ES3: the language a guest booked in ('en' | 'es', migration 0045 booking.intent_guests.lang).
// Anything else -- no row, no column yet (before 0045), a read error -- is English, so an e-mail is never held back by the language.
export async function guestLangOf(pool, intentId) {
  try {
    const r = await pool.query("SELECT lang FROM booking.intent_guests WHERE intent_id = $1", [intentId]);
    return r && Array.isArray(r.rows) && r.rows[0] && r.rows[0].lang === "es" ? "es" : "en";
  } catch { return "en"; }
}
