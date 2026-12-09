// COPY1 (owner request 2026-12-09): every e-mail the LIVE system sends to a guest (or to someone who signed up) also goes, as a hidden
// copy (bcc), to the owners' inbox, so they can always see exactly what was sent. TEST sends never carry the copy.
export const GUEST_EMAIL_COPY = "info@maravillanayarit.com";
/** the `bcc` field for a Resend body: present only for a live send */
export const guestCopy = (live) => (live === true ? Object.freeze({ bcc: [GUEST_EMAIL_COPY] }) : Object.freeze({}));
/** live deployment of an API route (Vercel production) */
export const isLiveDeployment = (env) => (env || {}).VERCEL_ENV === "production";
