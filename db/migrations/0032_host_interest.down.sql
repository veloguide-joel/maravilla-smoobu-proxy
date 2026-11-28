-- 0032 down: removes the owner interest list (the sign-ups in it are deleted with the table).
SET LOCAL lock_timeout = '5s';
DROP FUNCTION booking.host_interest_notified(uuid);
DROP FUNCTION booking.host_interest_add(text, text, text, text, text);
DROP TABLE booking.host_interest;
