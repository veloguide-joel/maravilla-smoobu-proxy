-- 0034 down: the runner can no longer record a detected cancellation (records already written stay; they are append-only evidence).
SET LOCAL lock_timeout = '5s';
DROP FUNCTION booking.record_detected_cancellation(uuid, text, text);
