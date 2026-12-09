// lib/notify/hostaway-conversation-executor.js — HCONF1 (owner request 2026-12-09): the booking confirmation goes into the reservation's
// Hostaway conversation as an e-mail, so the owners see it in the Hostaway inbox and the guest's replies come back into that same thread.
//
// createHostawayConversationExecutor({ hostawaySend, conversationId, sender, mode? }) -> { ok:true, executor } | { ok:false, code }
//   * Same contract as the Resend executor (lib/notify/resend-notification-executor.js): the worker hands it { request, opId, contentHash };
//     validateGn2Send() applies the identical pure checks (shape, version, messageRef, RECOMPUTED content hash, sender binding, recipient
//     scope for the mode, content limits). A refusal never calls Hostaway.
//   * The ONE call: POST /v1/conversations/{conversationId}/messages { body: <the confirmation text>, communicationType: "email" } (transport
//     form H11). Hostaway sets the subject itself ("Message from your host at <home>") and sends to the guest e-mail on the reservation, which
//     the reservation worker created from the same database guest row. No idempotency key exists at Hostaway: the worker's durable
//     single-invocation rule (claim, lease, one call, never retried; unknown stays unknown) is the only protection, exactly as for Resend.
//   * Reply: success ONLY for HTTP 200 + { status: "success", result: { id: <positive integer> } } -> { kind:"accepted", provider:"hostaway",
//     providerMessageId:"<id>", conversationId:"<cid>" }; everything else is a code-only unknown (codes shared with the Resend executor).
//   * The conversation is chosen by the caller (the reservation's own conversation, read with transport form H10) and bound here.
import { RESEND_UNKNOWN_CODES, validateGn2Send } from "./resend-notification-executor.js";
import { SENDER_NAME_RE, RECIPIENT_RE } from "../checkout/guest-notification.js";
import { isApprovedRealSender } from "./sender-identity.js";

const freeze = Object.freeze;
export const HOSTAWAY_EXECUTOR_PROTOCOL = "hostaway-conv-v1";
const ID_RE = /^[1-9][0-9]{0,15}$/;
const BRAND = new WeakSet();
/** true only for an executor created here */
export const isHostawayConversationExecutor = (x) => (typeof x === "object" || typeof x === "function") && x !== null && BRAND.has(x);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const SEND_TIMEOUT_MS = 9000;   // inside the worker's 10 s bound (NOTIFICATION_LIMITS.sendTimeoutMs)

/** classify the ONE Hostaway reply (allowlisted fields only) */
export function classifyHostawayMessageReply(reply, conversationId) {
  try {
    if (!isObj(reply) || !Number.isSafeInteger(reply.httpStatus)) return freeze({ kind: "unknown", code: "REPLY_SHAPE" });
    if (reply.httpStatus !== 200 && reply.httpStatus !== 201) return freeze({ kind: "unknown", code: "HTTP_STATUS", httpStatus: reply.httpStatus });
    const j = reply.json;
    if (!isObj(j) || j.status !== "success" || !isObj(j.result)) return freeze({ kind: "unknown", code: "REPLY_SHAPE" });
    const id = typeof j.result.id === "number" && Number.isSafeInteger(j.result.id) ? String(j.result.id) : typeof j.result.id === "string" ? j.result.id : null;
    if (id === null || !ID_RE.test(id)) return freeze({ kind: "unknown", code: "REPLY_ID_INVALID" });
    return freeze({ kind: "accepted", provider: "hostaway", providerMessageId: id, conversationId });
  } catch { return freeze({ kind: "unknown", code: "REPLY_SHAPE" }); }
}

export function createHostawayConversationExecutor(input) {
  if (!isObj(input)) return freeze({ ok: false, code: "EXECUTOR_OPTIONS_INVALID" });
  const keys = Object.keys(input).sort().join(",");
  if (keys !== "conversationId,hostawaySend,sender" && keys !== "conversationId,hostawaySend,mode,sender") return freeze({ ok: false, code: "EXECUTOR_OPTIONS_INVALID" });
  const mode = Object.hasOwn(input, "mode") ? input.mode : "test";
  if (mode !== "test" && mode !== "live") return freeze({ ok: false, code: "EXECUTOR_OPTIONS_INVALID" });
  if (typeof input.hostawaySend !== "function") return freeze({ ok: false, code: "EXECUTOR_OPTIONS_INVALID" });
  const cid = typeof input.conversationId === "number" && Number.isSafeInteger(input.conversationId) ? String(input.conversationId) : input.conversationId;
  if (typeof cid !== "string" || !ID_RE.test(cid)) return freeze({ ok: false, code: "EXECUTOR_OPTIONS_INVALID" });
  const s = input.sender;
  if (!isObj(s) || Object.keys(s).sort().join(",") !== "fromAddress,fromName" || typeof s.fromAddress !== "string" || typeof s.fromName !== "string"
      || !((RECIPIENT_RE.test(s.fromAddress) && SENDER_NAME_RE.test(s.fromName)) || isApprovedRealSender(s.fromAddress, s.fromName))) return freeze({ ok: false, code: "EXECUTOR_SENDER_INVALID" });
  const sender = freeze({ fromAddress: s.fromAddress, fromName: s.fromName });
  const hostawaySend = input.hostawaySend;
  let spent = false;

  function prepare(arg) {
    const v = validateGn2Send(arg, sender, mode);
    if (!v.ok) return v;
    return freeze({ ok: true, plan: freeze({ method: "POST", path: `/v1/conversations/${cid}/messages`, query: freeze({}),
      body: freeze({ body: v.r.text, communicationType: "email" }) }) });
  }

  function send(arg) {
    if (spent) return Promise.resolve(freeze({ kind: "refused", code: "EXECUTOR_SPENT" }));
    spent = true;
    const p = prepare(arg);
    if (!p.ok) return Promise.resolve(freeze({ kind: "refused", code: p.code }));
    let pending;
    try { pending = Promise.resolve(hostawaySend(p.plan, { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) })); } catch (e) { pending = Promise.reject(e); }
    return pending.then((reply) => classifyHostawayMessageReply(reply, cid), (e) => {
      const c = e && typeof e === "object" && typeof e.code === "string" && RESEND_UNKNOWN_CODES.includes(e.code) ? e.code : "EXCHANGE_UNKNOWN";
      return freeze({ kind: "unknown", code: c });
    });
  }

  const executor = freeze({ protocol: HOSTAWAY_EXECUTOR_PROTOCOL, sender, conversationId: cid, prepare, send, isSpent: () => spent });
  BRAND.add(executor);
  return freeze({ ok: true, executor });
}

/**
 * findReservationConversation(hostawaySend, reservationId) -> Promise<"<conversationId>" | null>
 * The reservation's own conversation (H10): exactly one conversation whose reservationId equals ours; anything else -> null (the caller
 * then sends the confirmation by Resend, as before). Read-only; never throws.
 */
export async function findReservationConversation(hostawaySend, reservationId) {
  try {
    const rid = String(reservationId);
    if (!ID_RE.test(rid) || typeof hostawaySend !== "function") return null;
    const r = await hostawaySend({ method: "GET", path: `/v1/reservations/${rid}/conversations`, query: {} }, { signal: AbortSignal.timeout(15000) });
    if (!isObj(r) || r.httpStatus !== 200 || !isObj(r.json) || r.json.status !== "success" || !Array.isArray(r.json.result)) return null;
    const mine = r.json.result.filter((c) => isObj(c) && String(c.reservationId) === rid);
    if (mine.length !== 1) return null;
    const id = String(mine[0].id);
    return ID_RE.test(id) ? id : null;
  } catch { return null; }
}
