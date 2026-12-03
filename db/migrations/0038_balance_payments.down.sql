-- 0038 down: removes the balance schedule. Refused while any balance is paid or has been attempted (the money record must stay).
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM booking.balance_payments WHERE state IN ('claimed', 'paid', 'failed') OR attempts > 0) THEN
    RAISE EXCEPTION 'BALANCE_RECORDS_EXIST: 0038 cannot be rolled back after a balance was attempted' USING ERRCODE = 'check_violation';
  END IF;
END $$;
DROP FUNCTION booking.balance_link_paid(uuid, text, text, bigint);
DROP FUNCTION booking.balance_link_record(uuid, text);
DROP FUNCTION booking.balance_link_lookup(text, text);
DROP FUNCTION booking.balance_mark(uuid, text, text);
DROP FUNCTION booking.balance_settle(uuid, text, text, text, text, bigint, text);
DROP FUNCTION booking.balance_claim(uuid, text);
DROP FUNCTION booking.balance_work(text, integer[]);
DROP FUNCTION booking.balance_sync_cancellations();
DROP TRIGGER intents_balance_schedule ON booking.intents;
DROP FUNCTION booking.balance_schedule();
DROP TABLE booking.balance_payments;
