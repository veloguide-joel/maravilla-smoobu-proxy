-- 0045 down: drop the guest language column (e-mails go back to English only).
ALTER TABLE booking.intent_guests DROP COLUMN lang;
