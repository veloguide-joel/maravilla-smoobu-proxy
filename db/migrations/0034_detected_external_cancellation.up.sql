-- 0034 (XC1, owner decision 2026-11-28): a cancellation made in Hostaway is recorded by the runner without a person.
--
-- Until now only the owner's attestation (0027, admin role) could record that a confirmed booking was cancelled in Hostaway, and until
-- it was recorded our own inventory claim kept those nights unsellable. The runner now READS each upcoming confirmed reservation from
-- Hostaway and, when Hostaway itself reports it cancelled, calls the ONE function below.
--
-- booking.record_detected_cancellation(p_intent, p_reservation_id, p_worker) -> jsonb
--   * It adds NO new rule. It records the observation as evidence and then calls the reviewed 0027 function
--     booking.admin_record_external_cancellation, so every 0027 invariant applies unchanged: confirmed at the current version, no lease,
--     nothing in flight or unsettled, no open case, the evidence is this booking's own reservation and the latest, the claim is released in
--     the same transaction, a never-sent confirmation is latched, the booking row itself is not modified, append-only records.
--   * Refund disposition is always 'pending': detecting a cancellation says nothing about money (0027 I3). A refund is attested separately.
--   * Any refusal by 0027 rolls back the evidence row too and is returned as { status: 'refused', code } -- nothing is written.
--   * Already recorded -> { status: 'already' }. Not this booking's reservation / not confirmed -> refused, nothing written.
--   * Recorded as attested_by 'system', reference 'runner-detected:hostaway-api', justification DETECTED_CANCELLED_IN_HOSTAWAY, request key
--     'auto-xc-<intent id>' (one per booking, so a replay is the 0027 idempotent replay). The evidence row's `source` column reads
--     'hostaway_dashboard' because the reviewed evidence function assigns it by kind; attested_by / reference state the true origin.
--   * EXECUTE: the runtime role only (the runner's role). No table privilege changes. Nothing existing is altered.
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION booking.record_detected_cancellation(p_intent uuid, p_reservation_id text, p_worker text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
DECLARE i booking.intents%ROWTYPE; ev uuid; r jsonb; msg text;
BEGIN
  IF p_intent IS NULL OR p_reservation_id IS NULL OR p_reservation_id !~ '^[0-9]{1,12}$'
     OR p_worker IS NULL OR p_worker !~ '^[A-Za-z0-9._:-]{1,80}$' THEN
    RAISE EXCEPTION 'XC_ARGUMENT_INVALID' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO i FROM booking.intents WHERE id = p_intent FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'refused', 'code', 'INTENT_NOT_FOUND'); END IF;
  IF booking.externally_cancelled(p_intent) THEN RETURN jsonb_build_object('status', 'already'); END IF;
  IF i.state <> 'confirmed' THEN RETURN jsonb_build_object('status', 'refused', 'code', 'NOT_CONFIRMED'); END IF;
  IF i.hostaway_reservation_id IS DISTINCT FROM p_reservation_id THEN RETURN jsonb_build_object('status', 'refused', 'code', 'RESERVATION_MISMATCH'); END IF;
  BEGIN
    ev := booking.admin_record_evidence(p_intent, 'hostaway_reservation', p_reservation_id, 'cancelled', '{}'::jsonb, clock_timestamp(),
                                        'system', 'runner-detected:hostaway-api');
    r := booking.admin_record_external_cancellation(p_intent, i.version, ARRAY[ev], ev, 'pending', NULL, NULL, 'system',
                                                    'runner-detected:hostaway-api', 'DETECTED_CANCELLED_IN_HOSTAWAY', 'auto-xc-' || p_intent::text);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS msg = MESSAGE_TEXT;                       -- the block's writes (the evidence row) are rolled back
    RETURN jsonb_build_object('status', 'refused', 'code', coalesce(substring(msg from '^[A-Z][A-Z0-9_]{2,63}'), 'RECORD_REFUSED'));
  END;
  RETURN jsonb_build_object('status', 'recorded', 'cancellationId', r -> 'cancellationId', 'releasedClaim', (r -> 'releasedClaimId') IS DISTINCT FROM 'null'::jsonb);
END $$;
REVOKE ALL ON FUNCTION booking.record_detected_cancellation(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.record_detected_cancellation(uuid, text, text) TO mv_booking_app;
