-- GV2 apply packet: 0040 (gift voucher redemption) on the TEST database, one transaction.
-- Refuses unless: marker test; 0039 present; 0040 not yet present.
BEGIN;
DO $$ BEGIN
  IF (SELECT environment FROM booking.instance) IS DISTINCT FROM 'test' THEN RAISE EXCEPTION 'NOT_TEST'; END IF;
  IF to_regclass('booking.gift_voucher') IS NULL THEN RAISE EXCEPTION 'NO_0039'; END IF;
  IF to_regprocedure('booking.gift_voucher_hold(text,uuid)') IS NOT NULL THEN RAISE EXCEPTION 'ALREADY_APPLIED'; END IF;
END $$;

-- ===== 0040_gift_voucher_redemption.up.sql (sha256 516ebd4932f74f042488c5df73323e5b1211be9be6ce3ae4cf3bc2f7fc73e7bf) =====
-- 0040 (GV2, owner rules 2026-12-04/05): redeeming the gift voucher at checkout.
--
-- A voucher is HELD by one checkout intent from the moment the guest's priced checkout is created, and COMMITTED to it when the guest
-- starts paying (lock). Nothing is ever deleted; whether a voucher is free is decided at the moment someone tries to use it:
--   free  when nobody holds it;
--         or its holder is dead: the checkout ended unpaid (validation_failed / expired / payment_failed / payment_expired /
--         authorization_released / cancelled), or the booking was cancelled by the host with a PARTIAL or FULL refund recorded (0027);
--         or its holder is still before payment (created / price_confirmed / details_collected) and never started paying
--         (the same guest coming back in a new checkout, or an abandoned checkout).
--   in use otherwise (a payment is in progress or done, and no refunded cancellation).
-- Both functions lock the voucher row, so a hold and a lock for the same voucher can never interleave: the old checkout's lock fails if a
-- new checkout took the voucher first, and a new hold fails once the old checkout started paying.
-- The web runtime (mv_booking_app) gets EXECUTE on the two functions only. Nothing existing is changed.
SET LOCAL lock_timeout = '5s';

-- is this intent unable to use the voucher any more (ended unpaid, or cancelled with a refund)?
CREATE FUNCTION booking.gift_voucher_holder_dead(p_intent uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
  SELECT COALESCE((SELECT i.state IN ('validation_failed', 'expired', 'payment_failed', 'payment_expired', 'authorization_released', 'cancelled')
                     FROM booking.intents i WHERE i.id = p_intent), true)
      OR COALESCE((SELECT f.refund_status IN ('partial', 'full')
                     FROM booking.external_cancellations x JOIN booking.external_refund_attestations f ON f.cancellation_id = x.id
                    WHERE x.intent_id = p_intent ORDER BY f.seq DESC LIMIT 1), false)
$$;

-- Hold the voucher with this code for this (pre-payment) intent. Returns 'held' | 'not_found' | 'in_use' | 'bad_intent'.
CREATE FUNCTION booking.gift_voucher_hold(p_code text, p_intent uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
DECLARE v booking.gift_voucher%ROWTYPE; holder_state text;
BEGIN
  IF p_code IS NULL OR p_code !~ '^HOLA-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$' THEN RETURN 'not_found'; END IF;
  IF NOT EXISTS (SELECT 1 FROM booking.intents WHERE id = p_intent AND state IN ('created', 'price_confirmed', 'details_collected')) THEN RETURN 'bad_intent'; END IF;
  SELECT * INTO v FROM booking.gift_voucher WHERE code = p_code FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v.held_by_intent_id IS NOT NULL AND v.held_by_intent_id <> p_intent AND NOT booking.gift_voucher_holder_dead(v.held_by_intent_id) THEN
    SELECT state INTO holder_state FROM booking.intents WHERE id = v.held_by_intent_id;
    IF NOT (holder_state IN ('created', 'price_confirmed', 'details_collected') AND v.redeemed_intent_id IS DISTINCT FROM v.held_by_intent_id) THEN
      RETURN 'in_use';
    END IF;
  END IF;
  UPDATE booking.gift_voucher SET held_by_intent_id = p_intent, held_until = statement_timestamp(),
         redeemed_intent_id = NULL, redeemed_at = NULL
   WHERE id = v.id;
  RETURN 'held';
END $$;

-- The guest starts paying: commit the voucher to this intent. True only if this intent still holds it.
CREATE FUNCTION booking.gift_voucher_lock(p_intent uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
DECLARE n integer;
BEGIN
  PERFORM 1 FROM booking.gift_voucher WHERE held_by_intent_id = p_intent FOR UPDATE;
  UPDATE booking.gift_voucher SET redeemed_intent_id = p_intent, redeemed_at = COALESCE(redeemed_at, statement_timestamp())
   WHERE held_by_intent_id = p_intent AND (redeemed_intent_id IS NULL OR redeemed_intent_id = p_intent);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

REVOKE ALL ON FUNCTION booking.gift_voucher_holder_dead(uuid), booking.gift_voucher_hold(text, uuid), booking.gift_voucher_lock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.gift_voucher_hold(text, uuid), booking.gift_voucher_lock(uuid) TO mv_booking_app;
GRANT EXECUTE ON FUNCTION booking.gift_voucher_holder_dead(uuid) TO mv_booking_admin, mv_booking_report;

COMMIT;
SELECT (SELECT environment FROM booking.instance) || ' hold=' || has_function_privilege('mv_booking_app', 'booking.gift_voucher_hold(text,uuid)', 'EXECUTE')::text
  || ' lock=' || has_function_privilege('mv_booking_app', 'booking.gift_voucher_lock(uuid)', 'EXECUTE')::text AS r;
