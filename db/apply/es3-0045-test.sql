-- ES3 apply packet: 0045 (guest language for e-mails) on the TEST database, one transaction.
-- Refuses unless: marker test; 0044 present; 0045 not yet present.
BEGIN;
DO $$ BEGIN
  IF (SELECT environment FROM booking.instance) IS DISTINCT FROM 'test' THEN RAISE EXCEPTION 'NOT_TEST'; END IF;
  IF to_regclass('booking.owner_alerts') IS NULL THEN RAISE EXCEPTION 'NO_0044'; END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'booking' AND table_name = 'intent_guests' AND column_name = 'lang') THEN RAISE EXCEPTION 'ALREADY_APPLIED'; END IF;
END $$;
SET LOCAL lock_timeout = '10s';

-- ===== 0045_guest_lang.up.sql (sha256 bc4b417bdeb995183011325ba4684c168c0b2bcfc429dbabd62cc56dedd6a739) =====
-- 0045 (ES3, owner request 2026-12-11): the language the guest booked in ('en' or 'es'), chosen by the guest on the site (the /es pages)
-- and sent with the details step. The confirmation, balance and cancellation e-mails are written in this language. Existing rows and any
-- booking made without it are English. Additive only: one column with a default; nothing else changes.
ALTER TABLE booking.intent_guests ADD COLUMN lang text NOT NULL DEFAULT 'en' CHECK (lang IN ('en', 'es'));

COMMIT;
