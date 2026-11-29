-- 0035 down: no cancellation / refund e-mails and no automatic refund recording. Refund attestations already written stay (0027, append-only).
SET LOCAL lock_timeout = '5s';
DROP FUNCTION booking.external_refund_public(uuid);
DROP FUNCTION booking.cancellation_notice_done(uuid, text, text);
DROP FUNCTION booking.cancellation_notice_claim(uuid, text, text);
DROP FUNCTION booking.record_detected_refund(uuid, bigint, text, text);
DROP FUNCTION booking.cancellation_followups(text, integer[], timestamptz);
DROP TABLE booking.cancellation_notices;
