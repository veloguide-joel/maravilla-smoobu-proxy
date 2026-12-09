-- 0043 down: drop the anonymous site events (no booking data depends on them).
DROP FUNCTION booking.site_event_record(text, date, date, integer, integer, integer, bigint);
DROP TABLE booking.site_events;
