-- GV1 apply packet: 0039 (gift vouchers) on the LIVE database, one transaction.
-- Refuses unless: marker live; schema-38 present (balance_payments exists); 0039 not yet present.
-- Like 0032..0038 on this database, no booking_migrations rows are written.
BEGIN;
DO $$ BEGIN
  IF (SELECT environment FROM booking.instance) IS DISTINCT FROM 'live' THEN RAISE EXCEPTION 'NOT_LIVE'; END IF;
  IF to_regclass('booking.balance_payments') IS NULL THEN RAISE EXCEPTION 'NOT_SCHEMA_38'; END IF;
  IF to_regclass('booking.gift_voucher') IS NOT NULL OR to_regprocedure('booking.gift_voucher_issue(text,text,text)') IS NOT NULL THEN RAISE EXCEPTION 'ALREADY_APPLIED'; END IF;
END $$;

-- ===== 0039_gift_vouchers.up.sql (sha256 b222e159f80947a088b423ed84ff374c0bbc206657a5143111b24297b68c2152) =====
-- 0039 (GV1, owner decisions 2026-12-04/05): the $50 MiCasaDirect gift voucher.
--
-- Owner rules (revised 2026-12-05): USD 50 off, one per email address, usable on ONE booking made from 2026-12-05 on whose stay
-- starts on or before 2027-12-31; minimum 2 nights; stacks with every other discount; applied before tax; if a booking that used it is
-- cancelled with a refund, the voucher becomes usable again.
--
-- Stage 1 (this migration) only issues vouchers. Redemption (reserve at checkout, consume on payment, release on cancellation) is
-- stage 2 and adds its own functions; the columns it needs are created here so the table is not altered later.
--
-- Like 0032: one new table and one function; nothing existing is touched. The web runtime (mv_booking_app) can ONLY call
-- booking.gift_voucher_issue: it cannot read, list, change or delete vouchers. The admin and report roles get SELECT.
SET LOCAL lock_timeout = '5s';
CREATE TABLE booking.gift_voucher (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at         timestamptz NOT NULL DEFAULT statement_timestamp(),
  email              text NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' AND email = lower(email)),
  name               text CHECK (name IS NULL OR length(name) BETWEEN 1 AND 120),
  code               text NOT NULL CHECK (code ~ '^HOLA-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$'),
  amount_minor       integer NOT NULL DEFAULT 5000 CHECK (amount_minor = 5000),
  currency           text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  book_from          date NOT NULL DEFAULT DATE '2026-12-05' CHECK (book_from = DATE '2026-12-05'),
  book_until         date NOT NULL DEFAULT DATE '2027-12-31' CHECK (book_until = DATE '2027-12-31'),
  checkin_until      date NOT NULL DEFAULT DATE '2027-12-31' CHECK (checkin_until = DATE '2027-12-31'),
  min_nights         integer NOT NULL DEFAULT 2 CHECK (min_nights = 2),
  sent_count         integer NOT NULL DEFAULT 0 CHECK (sent_count BETWEEN 0 AND 1000),
  last_sent_at       timestamptz,
  -- stage 2 (redemption): set while a checkout holds the voucher / after the payment succeeded; cleared on release.
  held_by_intent_id  uuid,
  held_until         timestamptz,
  redeemed_intent_id uuid,
  redeemed_at        timestamptz,
  CONSTRAINT gift_voucher_email_key UNIQUE (email),
  CONSTRAINT gift_voucher_code_key UNIQUE (code),
  CONSTRAINT gift_voucher_redeemed_pair CHECK ((redeemed_intent_id IS NULL) = (redeemed_at IS NULL)),
  CONSTRAINT gift_voucher_hold_pair CHECK ((held_by_intent_id IS NULL) = (held_until IS NULL))
);
ALTER TABLE booking.gift_voucher ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON booking.gift_voucher FROM PUBLIC;
GRANT SELECT ON booking.gift_voucher TO mv_booking_admin, mv_booking_report;

-- Issue (or re-send) the voucher for an address. The app generates p_code; it is used only when the address has no voucher yet.
-- Returns the address's code and whether it was created now. Every call counts as one send (the app sends the email after it).
-- A unique-code collision raises unique_violation and the app retries with a new code.
CREATE FUNCTION booking.gift_voucher_issue(p_email text, p_name text, p_code text) RETURNS TABLE (code text, created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
DECLARE e text := lower(btrim(p_email)); c text; made boolean := false;
BEGIN
  INSERT INTO booking.gift_voucher AS g (email, name, code) VALUES (e, p_name, p_code)
  ON CONFLICT ON CONSTRAINT gift_voucher_email_key DO NOTHING
  RETURNING g.code INTO c;
  IF c IS NOT NULL THEN made := true; ELSE SELECT g.code INTO c FROM booking.gift_voucher g WHERE g.email = e; END IF;
  UPDATE booking.gift_voucher g SET sent_count = least(g.sent_count + 1, 1000), last_sent_at = statement_timestamp() WHERE g.email = e;
  code := c; created := made; RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION booking.gift_voucher_issue(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.gift_voucher_issue(text, text, text) TO mv_booking_app;

COMMIT;
SELECT (SELECT environment FROM booking.instance) AS env, to_regclass('booking.gift_voucher') IS NOT NULL AS voucher_table,
  to_regprocedure('booking.gift_voucher_issue(text,text,text)') IS NOT NULL AS issue_fn,
  has_function_privilege('mv_booking_app', 'booking.gift_voucher_issue(text,text,text)', 'EXECUTE') AS app_can_issue,
  has_table_privilege('mv_booking_app', 'booking.gift_voucher', 'SELECT') AS app_can_read;
