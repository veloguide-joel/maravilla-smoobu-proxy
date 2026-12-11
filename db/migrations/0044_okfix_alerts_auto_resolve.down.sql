-- 0044 down: drop the owner-alert record and the recording auto-resolution (nothing else depends on them).
DROP FUNCTION booking.recording_auto_resolve(uuid, uuid, text);
DROP FUNCTION booking.owner_alert_sent(uuid, text);
DROP FUNCTION booking.owner_alerts_due(integer);
DROP TABLE booking.owner_alerts;
