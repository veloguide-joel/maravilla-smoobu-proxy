-- GV2c (owner revision 2026-12-05): once used, a gift voucher is non-refundable. A refunded cancellation no longer frees it.
-- TEST only: 0040 was applied there with the refund rule; this brings it to the revised 0040 (LIVE gets the revised file directly).
BEGIN;
DO $$ BEGIN
  IF (SELECT environment FROM booking.instance) IS DISTINCT FROM 'test' THEN RAISE EXCEPTION 'NOT_TEST'; END IF;
  IF to_regprocedure('booking.gift_voucher_holder_dead(uuid)') IS NULL THEN RAISE EXCEPTION 'NO_0040'; END IF;
END $$;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION booking.gift_voucher_holder_dead(p_intent uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
  SELECT COALESCE((SELECT i.state IN ('validation_failed', 'expired', 'payment_failed', 'payment_expired', 'authorization_released', 'cancelled')
                     FROM booking.intents i WHERE i.id = p_intent), true)
$$;
COMMIT;
SELECT 'refund_rule_gone=' || (position('refund' in pg_get_functiondef('booking.gift_voucher_holder_dead(uuid)'::regprocedure)) = 0)::text AS r;
