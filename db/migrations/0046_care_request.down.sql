-- 0046 down: remove the property-care request list (CARE1).
DROP FUNCTION IF EXISTS booking.care_request_notified(uuid);
DROP FUNCTION IF EXISTS booking.care_request_add(text, text, text, text, text, text, text, text, text, text, text[], text);
DROP TABLE IF EXISTS booking.care_request;
