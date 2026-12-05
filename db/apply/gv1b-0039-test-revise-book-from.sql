-- GV1b (owner revision 2026-12-05): the voucher works on any booking from 2026-12-05 (not only bookings made in 2027).
-- TEST only: 0039 was applied there with book_from 2027-01-01; this brings it to the revised 0039 (LIVE gets the revised file directly).
BEGIN;
DO $$ BEGIN
  IF (SELECT environment FROM booking.instance) IS DISTINCT FROM 'test' THEN RAISE EXCEPTION 'NOT_TEST'; END IF;
  IF to_regclass('booking.gift_voucher') IS NULL THEN RAISE EXCEPTION 'NO_0039'; END IF;
END $$;
SET LOCAL lock_timeout = '5s';
ALTER TABLE booking.gift_voucher DROP CONSTRAINT gift_voucher_book_from_check;
UPDATE booking.gift_voucher SET book_from = DATE '2026-12-05';
ALTER TABLE booking.gift_voucher ALTER COLUMN book_from SET DEFAULT DATE '2026-12-05';
ALTER TABLE booking.gift_voucher ADD CONSTRAINT gift_voucher_book_from_check CHECK (book_from = DATE '2026-12-05');
COMMIT;
SELECT pg_get_constraintdef(oid) AS book_from_rule FROM pg_constraint WHERE conname = 'gift_voucher_book_from_check';
