-- 0045 (ES3, owner request 2026-12-11): the language the guest booked in ('en' or 'es'), chosen by the guest on the site (the /es pages)
-- and sent with the details step. The confirmation, balance and cancellation e-mails are written in this language. Existing rows and any
-- booking made without it are English. Additive only: one column with a default; nothing else changes.
ALTER TABLE booking.intent_guests ADD COLUMN lang text NOT NULL DEFAULT 'en' CHECK (lang IN ('en', 'es'));
