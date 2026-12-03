-- DEP1 apply packet: 0037 + 0038 on the LIVE database (MiCasaDirect Production), one transaction.
-- Refuses unless: marker live; the 13 functions and 2 constraints it replaces are byte-for-byte the schema-36 definitions
-- (fingerprints 01f7e6b6d2e2e45f5605625217d8128c / 158972aa2b2ce898a7d1b3ba56baccd0); 0037 / 0038 not yet present.
-- Like 0032..0036 on this database, no booking_migrations rows are written (the bookkeeping there stops at 31).
BEGIN;
DO $$ BEGIN
  IF (SELECT environment FROM booking.instance) IS DISTINCT FROM 'live' THEN RAISE EXCEPTION 'NOT_LIVE'; END IF;
  IF (SELECT md5(string_agg(p.proname || ':' || md5(p.prosrc), ',' ORDER BY p.proname, p.oid)) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'booking' AND p.proname = ANY(ARRAY['admin_resolve_intent','settle_operation_from_evidence','admin_resolve_operation','admin_release_preflight_hold','record_release_review_assessment','record_recording_assessment','recording_claim_fence','recording_evidence_contradicts','guest_notification_refusal','offline_refund_proof_refusal','recording_proof_refusal','payment_attempts_guard','guest_notification_facts'])) IS DISTINCT FROM '01f7e6b6d2e2e45f5605625217d8128c' THEN RAISE EXCEPTION 'FUNCTIONS_NOT_SCHEMA_36'; END IF;
  IF (SELECT md5(string_agg(conname || ':' || pg_get_constraintdef(oid), ',' ORDER BY conname)) FROM pg_constraint WHERE conrelid = 'booking.intents'::regclass
      AND conname IN ('auth_exact', 'captured_exact')) IS DISTINCT FROM '158972aa2b2ce898a7d1b3ba56baccd0' THEN RAISE EXCEPTION 'CONSTRAINTS_NOT_SCHEMA_36'; END IF;
  IF to_regclass('booking.balance_payments') IS NOT NULL OR to_regprocedure('booking.plan_charge_minor(bigint,text)') IS NOT NULL THEN RAISE EXCEPTION 'ALREADY_APPLIED'; END IF;
END $$;
SELECT set_config('booking.migration_environment', 'live', true);

-- ===== 0037_pay_plan_deposit.up.sql (sha256 e1727e91ab5d82b7f65f3a0ea905f13c9f6464388147d61e037405ecd1c9c1b9) =====
-- 0037 (DEP1, owner decision 2026-12-02): pay 50% at checkout and the balance 90 days before arrival.
--
-- booking.plan_charge_minor(total, plan)   IMMUTABLE: what the guest pays AT CHECKOUT. 'full' = the total (every intent before 0037);
--                                          'deposit' = half rounded UP to the cent (lib/checkout/intent-state.js planChargeMinor).
-- booking.intents.pay_plan                 'full' (default) | 'deposit'. Set with the guest details (price_confirmed -> details_collected)
--                                          and never changed afterwards (booking.intents_pay_plan_guard). A deposit is accepted only when
--                                          arrival is MORE than 90 days after today in Mexico City (so the balance date is in the future)
--                                          and both parts are at least US$0.50; the database clock decides.
-- Every check that compared the money PAID AT CHECKOUT (authorization, capture, Stripe evidence, the Hostaway offline charge, the
-- capture ledger) with final_total_minor now compares it with plan_charge_minor(final_total_minor, pay_plan). For a 'full' intent the
-- two are identical, so nothing changes for any existing booking. Checks of the Hostaway RESERVATION total (totalMinor) still compare
-- with final_total_minor: the reservation always carries the whole stay.
-- The balance itself (charged later) is NOT part of this migration.
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION booking.plan_charge_minor(p_total bigint, p_plan text) RETURNS bigint
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path TO 'pg_catalog'
AS $$ SELECT CASE WHEN p_total IS NULL OR p_total <= 0 THEN NULL
                  WHEN p_plan = 'full' THEN p_total
                  WHEN p_plan = 'deposit' THEN (p_total + 1) / 2
                  ELSE NULL END $$;
REVOKE ALL ON FUNCTION booking.plan_charge_minor(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.plan_charge_minor(bigint, text) TO mv_booking_app, mv_booking_admin, mv_booking_report;

ALTER TABLE booking.intents ADD COLUMN pay_plan text NOT NULL DEFAULT 'full' CONSTRAINT pay_plan_known CHECK (pay_plan IN ('full', 'deposit'));

ALTER TABLE booking.intents DROP CONSTRAINT auth_exact;
ALTER TABLE booking.intents ADD CONSTRAINT auth_exact CHECK (stripe_payment_intent_id IS NULL OR (
  authorized_minor = booking.plan_charge_minor(final_total_minor, pay_plan) AND capture_before IS NOT NULL AND authorization_deadline IS NOT NULL));
ALTER TABLE booking.intents DROP CONSTRAINT captured_exact;
ALTER TABLE booking.intents ADD CONSTRAINT captured_exact CHECK (state NOT IN ('payment_captured', 'confirmed')
  OR captured_minor = booking.plan_charge_minor(final_total_minor, pay_plan));

CREATE FUNCTION booking.intents_pay_plan_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path TO 'pg_catalog', 'booking'
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.pay_plan <> 'full' THEN RAISE EXCEPTION 'PAY_PLAN_AT_INSERT' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.pay_plan IS NOT DISTINCT FROM OLD.pay_plan THEN RETURN NEW; END IF;
  -- the only change: full -> deposit, together with the guest details, on an eligible stay (database clock, Mexico City)
  IF NOT (OLD.pay_plan = 'full' AND NEW.pay_plan = 'deposit' AND OLD.state = 'price_confirmed' AND NEW.state = 'details_collected'
          AND OLD.details_collected = false AND NEW.details_collected = true AND OLD.stripe_payment_intent_id IS NULL) THEN
    RAISE EXCEPTION 'PAY_PLAN_IMMUTABLE' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (NEW.from_date - (now() AT TIME ZONE 'America/Mexico_City')::date > 90) THEN
    RAISE EXCEPTION 'DEPOSIT_NOT_ELIGIBLE: arrival is not more than 90 days away' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.final_total_minor IS NULL OR booking.plan_charge_minor(NEW.final_total_minor, 'deposit') < 50
     OR NEW.final_total_minor - booking.plan_charge_minor(NEW.final_total_minor, 'deposit') < 50 THEN
    RAISE EXCEPTION 'DEPOSIT_NOT_ELIGIBLE: amount' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION booking.intents_pay_plan_guard() FROM PUBLIC;
CREATE TRIGGER intents_pay_plan_guard BEFORE INSERT OR UPDATE ON booking.intents FOR EACH ROW EXECUTE FUNCTION booking.intents_pay_plan_guard();

-- Money paid at checkout = the plan's charge (definitions as applied through 0036, with only that comparison changed).
-- admin_resolve_intent
CREATE OR REPLACE FUNCTION booking.admin_resolve_intent(p_intent uuid, p_decision text, p_evidence uuid[], p_result_ref text, p_resolver text, p_justification text, p_at timestamp with time zone)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE i booking.intents%ROWTYPE; res_id uuid := gen_random_uuid(); b text[]; pi text; st text;
BEGIN
  SELECT * INTO i FROM booking.intents WHERE id = p_intent FOR UPDATE;
  IF NOT FOUND OR i.state <> 'reconciliation_required' THEN RAISE EXCEPTION 'NOT_IN_RECONCILIATION' USING ERRCODE = 'check_violation'; END IF;
  PERFORM booking.cited_evidence(p_intent, p_evidence);
  IF p_decision = 'released' THEN
    b := booking.authorization_blockers(p_intent) || booking.reservation_blockers(p_intent);
    IF cardinality(b) > 0 THEN RAISE EXCEPTION 'INSUFFICIENT_EVIDENCE: %', array_to_string(b, ', ') USING ERRCODE = 'check_violation'; END IF;
  ELSIF p_decision = 'cancelled' THEN
    IF i.hostaway_reservation_id IS NULL THEN RAISE EXCEPTION 'NO_RESERVATION_TO_CANCEL' USING ERRCODE = 'check_violation'; END IF;
    b := booking.authorization_blockers(p_intent) || booking.reservation_blockers(p_intent);
    IF cardinality(b) > 0 THEN RAISE EXCEPTION 'INSUFFICIENT_EVIDENCE: %', array_to_string(b, ', ') USING ERRCODE = 'check_violation'; END IF;
  ELSIF p_decision = 'confirmed' THEN
    IF NOT EXISTS (SELECT 1 FROM booking.cited_evidence(p_intent, p_evidence) e
                    WHERE e.kind = 'hostaway_reservation' AND e.status = 'found_active' AND e.external_ref = p_result_ref
                      AND (e.observed ->> 'listingId')::int = i.listing_id AND e.observed ->> 'from' = to_char(i.from_date, 'YYYY-MM-DD')
                      AND e.observed ->> 'to' = to_char(i.to_date, 'YYYY-MM-DD') AND (e.observed ->> 'totalMinor')::bigint = i.final_total_minor)
       OR NOT EXISTS (SELECT 1 FROM booking.cited_evidence(p_intent, p_evidence) e
                       WHERE e.kind = 'payment_intent' AND e.status = 'succeeded'
                         AND (e.observed ->> 'amountReceivedMinor')::bigint = booking.plan_charge_minor(i.final_total_minor, i.pay_plan)) THEN
      RAISE EXCEPTION 'INSUFFICIENT_EVIDENCE: confirmed needs a matching active reservation and a captured payment of the exact amount'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    RAISE EXCEPTION 'invalid decision' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO booking.reconciliation_resolutions (id, intent_id, decision, evidence_ids, result_ref, resolver, justification_code,
     resolver_session_user, decided_at)
  VALUES (res_id, p_intent, 'intent_' || p_decision, p_evidence, p_result_ref, p_resolver, p_justification, session_user, p_at);
  RETURN res_id;
END $function$;

-- settle_operation_from_evidence
CREATE OR REPLACE FUNCTION booking.settle_operation_from_evidence(p_op uuid, p_evidence uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE op booking.external_operations%ROWTYPE; e booking.provider_evidence%ROWTYPE; i booking.intents%ROWTYPE; decision text;
BEGIN
  SELECT * INTO op FROM booking.external_operations WHERE id = p_op FOR UPDATE;
  IF NOT FOUND OR op.retry_class <> 'reconcile_first' OR op.state <> 'outcome_unknown' THEN
    RAISE EXCEPTION 'NOT_SETTLEABLE' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO e FROM booking.provider_evidence WHERE id = p_evidence;
  IF NOT FOUND OR e.intent_id <> op.intent_id OR e.source NOT IN ('stripe_api', 'hostaway_api') THEN
    RAISE EXCEPTION 'EVIDENCE_NOT_ACCEPTABLE' USING ERRCODE = 'check_violation';
  END IF;
  IF e.observed_at < coalesce(op.dispatched_at, op.created_at) + interval '2 minutes' THEN
    RAISE EXCEPTION 'EVIDENCE_TOO_EARLY' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO i FROM booking.intents WHERE id = op.intent_id;
  IF op.op_type = 'stripe.create_checkout_session' THEN
    IF e.kind <> 'checkout_session' OR e.status NOT IN ('open', 'complete', 'expired') THEN
      RAISE EXCEPTION 'EVIDENCE_INCONCLUSIVE' USING ERRCODE = 'check_violation';
    END IF;
    IF e.observed ->> 'paymentAttemptId' IS DISTINCT FROM op.payload ->> 'paymentAttemptId' THEN
      RAISE EXCEPTION 'EVIDENCE_REF_MISMATCH' USING ERRCODE = 'check_violation';
    END IF;
    decision := 'succeeded';   -- the session exists: the create applied
  ELSIF op.op_type IN ('stripe.capture_payment_intent', 'stripe.void_payment_intent') THEN
    IF e.kind <> 'payment_intent' OR e.external_ref IS DISTINCT FROM op.payload ->> 'paymentIntentId' THEN
      RAISE EXCEPTION 'EVIDENCE_REF_MISMATCH' USING ERRCODE = 'check_violation';
    END IF;
    IF op.op_type = 'stripe.capture_payment_intent' THEN
      decision := CASE WHEN e.status = 'succeeded' AND (e.observed ->> 'amountReceivedMinor')::bigint = booking.plan_charge_minor(i.final_total_minor, i.pay_plan) THEN 'succeeded'
                       WHEN e.status IN ('requires_capture', 'canceled', 'requires_payment_method') THEN 'failed_definite' END;
    ELSE
      decision := CASE WHEN e.status = 'canceled' THEN 'succeeded'
                       WHEN e.status IN ('requires_capture', 'succeeded') THEN 'failed_definite' END;
    END IF;
  ELSIF op.op_type = 'hostaway.cancel_reservation' THEN
    IF e.kind <> 'hostaway_reservation' OR e.external_ref IS DISTINCT FROM op.payload ->> 'reservationId' THEN
      RAISE EXCEPTION 'EVIDENCE_REF_MISMATCH' USING ERRCODE = 'check_violation';
    END IF;
    decision := CASE WHEN e.status = 'cancelled' THEN 'succeeded' WHEN e.status = 'found_active' THEN 'failed_definite' END;
  ELSE
    -- 0020: never an implicit branch — the 0019 refund write has its own explicit settlement (booking.settle_test_refund_from_evidence)
    RAISE EXCEPTION 'OP_TYPE_NOT_SETTLEABLE' USING ERRCODE = 'check_violation';
  END IF;
  IF decision IS NULL THEN RAISE EXCEPTION 'EVIDENCE_INCONCLUSIVE' USING ERRCODE = 'check_violation'; END IF;
  UPDATE booking.external_operations
     SET state = decision, completed_at = e.observed_at, settled_evidence_id = e.id, result_ref = e.external_ref,
         error_code = CASE WHEN decision = 'failed_definite' THEN 'RECONCILED_NOT_APPLIED' END, updated_at = e.observed_at
   WHERE id = op.id;
  -- the case opened for an unknown Checkout create is settled by the same evidence
  UPDATE booking.reconciliation_cases SET status = 'resolved', resolution = 'recorded', resolved_by = 'reconciler', resolved_at = e.observed_at
   WHERE intent_id = op.intent_id AND opened_by = 'op:' || op.id::text AND status = 'open';
  RETURN decision;
END $function$;

-- admin_resolve_operation
CREATE OR REPLACE FUNCTION booking.admin_resolve_operation(p_op uuid, p_decision text, p_evidence uuid[], p_result_ref text, p_resolver text, p_justification text, p_at timestamp with time zone)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE op booking.external_operations%ROWTYPE; i booking.intents%ROWTYPE; res_id uuid := gen_random_uuid();
        settle timestamptz; rid text; pi text; ok boolean := false; aid text; planned timestamptz;
BEGIN
  SELECT * INTO op FROM booking.external_operations WHERE id = p_op FOR UPDATE;
  IF NOT FOUND OR op.state NOT IN ('outcome_unknown', 'escalated') THEN RAISE EXCEPTION 'NOT_RESOLVABLE' USING ERRCODE = 'check_violation'; END IF;
  IF p_decision NOT IN ('succeeded', 'failed_definite') THEN RAISE EXCEPTION 'invalid decision' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT * INTO i FROM booking.intents WHERE id = op.intent_id;
  PERFORM booking.cited_evidence(op.intent_id, p_evidence);
  settle := coalesce(op.dispatched_at, op.created_at) + interval '15 minutes'; -- evidence must post-date the call by a settle period
  rid := op.payload ->> 'reservationId';
  pi := op.payload ->> 'paymentIntentId';

  IF op.op_type = 'stripe.create_checkout_session' THEN
    aid := op.payload ->> 'paymentAttemptId';
    planned := (op.payload ->> 'expiresAt')::timestamptz;
    IF p_decision = 'succeeded' THEN
      ok := p_result_ref IS NOT NULL AND EXISTS (SELECT 1 FROM booking.cited_evidence(op.intent_id, p_evidence) e
                     WHERE e.kind = 'checkout_session' AND e.external_ref = p_result_ref AND e.status IN ('open', 'complete', 'expired')
                       AND e.observed ->> 'paymentAttemptId' = aid);
    ELSE
      IF statement_timestamp() < planned + interval '15 minutes' THEN
        RAISE EXCEPTION 'TOO_EARLY: a session from this create could still be payable until %', planned USING ERRCODE = 'check_violation';
      END IF;
      ok := EXISTS (SELECT 1 FROM booking.cited_evidence(op.intent_id, p_evidence) e
                     WHERE e.kind = 'checkout_session' AND e.source = 'stripe_dashboard' AND e.observed_at >= planned
                       AND e.status = 'none_found' AND e.external_ref = aid AND e.observed ->> 'paymentAttemptId' = aid);
      -- a session that WAS found (even expired) is settled as 'succeeded' with its id, then expired by its own evidence
    END IF;
  ELSIF op.op_type = 'hostaway.record_offline_charge' THEN
    IF p_decision = 'succeeded' THEN
      ok := EXISTS (SELECT 1 FROM booking.cited_evidence(op.intent_id, p_evidence) e
                     WHERE e.kind = 'hostaway_offline_charges' AND e.external_ref = rid AND e.observed_at >= settle
                       AND (e.observed ->> 'matchingChargeCount')::int = 1 AND e.observed -> 'matchingChargeIds' ->> 0 = p_result_ref);
    ELSE
      -- absence must be shown TWICE, independently: an API read and an owner dashboard check, both after the settle period
      ok := EXISTS (SELECT 1 FROM booking.cited_evidence(op.intent_id, p_evidence) e
                     WHERE e.kind = 'hostaway_offline_charges' AND e.source = 'hostaway_api' AND e.external_ref = rid
                       AND e.observed_at >= settle AND (e.observed ->> 'matchingChargeCount')::int = 0)
        AND EXISTS (SELECT 1 FROM booking.cited_evidence(op.intent_id, p_evidence) e
                     WHERE e.kind = 'hostaway_offline_charges' AND e.source = 'hostaway_dashboard' AND e.external_ref = rid
                       AND e.observed_at >= settle AND (e.observed ->> 'matchingChargeCount')::int = 0);
    END IF;
  ELSIF op.op_type = 'hostaway.create_reservation' THEN
    IF p_decision = 'failed_definite' THEN
      RAISE EXCEPTION 'NOT_PERMITTED_UNTIL_E4: absence of a reservation is not proof that the create failed' USING ERRCODE = 'check_violation';
    END IF;
    ok := EXISTS (SELECT 1 FROM booking.cited_evidence(op.intent_id, p_evidence) e
                   WHERE e.kind = 'hostaway_reservation' AND e.status = 'found_active' AND e.external_ref = p_result_ref
                     AND (e.observed ->> 'listingId')::int = i.listing_id AND e.observed ->> 'from' = to_char(i.from_date, 'YYYY-MM-DD')
                     AND e.observed ->> 'to' = to_char(i.to_date, 'YYYY-MM-DD') AND (e.observed ->> 'totalMinor')::bigint = i.final_total_minor);
  ELSIF op.op_type = 'hostaway.cancel_reservation' THEN
    ok := EXISTS (SELECT 1 FROM booking.cited_evidence(op.intent_id, p_evidence) e
                   WHERE e.kind = 'hostaway_reservation' AND e.external_ref = rid AND e.observed_at >= coalesce(op.dispatched_at, op.created_at)
                     AND e.status = CASE p_decision WHEN 'succeeded' THEN 'cancelled' ELSE 'found_active' END);
  ELSIF op.op_type IN ('stripe.capture_payment_intent', 'stripe.void_payment_intent') THEN
    ok := EXISTS (SELECT 1 FROM booking.cited_evidence(op.intent_id, p_evidence) e
                   WHERE e.kind = 'payment_intent' AND e.external_ref = pi AND e.observed_at >= coalesce(op.dispatched_at, op.created_at)
                     AND CASE
                       WHEN op.op_type = 'stripe.capture_payment_intent' AND p_decision = 'succeeded'
                         THEN e.status = 'succeeded' AND (e.observed ->> 'amountReceivedMinor')::bigint = booking.plan_charge_minor(i.final_total_minor, i.pay_plan)
                       WHEN op.op_type = 'stripe.capture_payment_intent'
                         THEN e.status IN ('requires_capture', 'canceled', 'requires_payment_method')
                       WHEN p_decision = 'succeeded' THEN e.status = 'canceled'
                       ELSE e.status IN ('requires_capture', 'succeeded') END);
  ELSE
    RAISE EXCEPTION 'NOT_SUPPORTED for %', op.op_type USING ERRCODE = 'feature_not_supported';
  END IF;
  IF NOT ok THEN RAISE EXCEPTION 'INSUFFICIENT_EVIDENCE for % %', op.op_type, p_decision USING ERRCODE = 'check_violation'; END IF;

  INSERT INTO booking.reconciliation_resolutions (id, intent_id, decision, operation_id, evidence_ids, result_ref, resolver,
     justification_code, resolver_session_user, decided_at)
  VALUES (res_id, op.intent_id, CASE p_decision WHEN 'succeeded' THEN 'operation_succeeded' ELSE 'operation_failed' END, op.id,
     p_evidence, p_result_ref, p_resolver, p_justification, session_user, p_at);
  UPDATE booking.external_operations SET state = p_decision, result_ref = p_result_ref, completed_at = p_at, resolution_id = res_id,
         error_code = CASE WHEN p_decision = 'failed_definite' AND op.op_type = 'stripe.create_checkout_session'
                           THEN 'RECONCILED_NOT_APPLIED' ELSE error_code END,
         lease_worker_id = NULL, lease_until = NULL, updated_at = p_at WHERE id = op.id;
  IF op.op_type = 'stripe.create_checkout_session' AND p_decision = 'failed_definite' THEN
    UPDATE booking.payment_attempts SET status = 'not_created', updated_at = p_at
     WHERE id = aid::uuid AND status IN ('creating', 'outcome_unknown');
  END IF;
  UPDATE booking.reconciliation_cases SET status = 'resolved', resolution = CASE p_decision WHEN 'succeeded' THEN 'recorded' ELSE 'no_action' END,
         resolved_by = p_resolver, resolved_at = p_at
   WHERE intent_id = op.intent_id AND opened_by = 'op:' || op.id::text AND status = 'open';
  RETURN res_id;
END $function$;

-- admin_release_preflight_hold
CREATE OR REPLACE FUNCTION booking.admin_release_preflight_hold(p_hold uuid, p_review uuid, p_resolver text, p_justification text, p_at timestamp with time zone)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE h0 booking.recording_holds%ROWTYPE; h booking.recording_holds%ROWTYPE; i booking.intents%ROWTYPE; o booking.external_operations%ROWTYPE;
        c booking.reconciliation_cases%ROWTYPE; prev booking.recording_hold_decisions%ROWTYPE; a booking.recording_assessments%ROWTYPE;
        v_latest uuid; ie timestamptz; le timestamptz; v_t timestamptz; d_id uuid := gen_random_uuid();
BEGIN
  IF p_review IS NULL OR p_at IS NULL OR p_resolver IS NULL OR length(btrim(p_resolver)) NOT BETWEEN 1 AND 200
     OR p_justification IS NULL OR NOT booking.is_code(p_justification) THEN
    RAISE EXCEPTION 'HOLD_DECISION_INVALID: review, resolver, justification code and decision time are required' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO h0 FROM booking.recording_holds WHERE id = p_hold;
  IF h0.id IS NULL THEN RAISE EXCEPTION 'HOLD_NOT_FOUND' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO i FROM booking.intents WHERE id = h0.intent_id FOR SHARE;
  SELECT * INTO o FROM booking.external_operations WHERE id = h0.operation_id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtext('booking.recording_evidence'), hashtext(h0.intent_id::text));
  SELECT * INTO h FROM booking.recording_holds WHERE id = p_hold FOR UPDATE;
  SELECT * INTO c FROM booking.reconciliation_cases WHERE id = h.case_id FOR UPDATE;
  v_t := clock_timestamp();                                                                  -- after every potentially blocking lock
  IF h.released_at IS NOT NULL THEN
    SELECT * INTO prev FROM booking.recording_hold_decisions WHERE id = h.release_decision_id;
    IF prev.decision = 'release_for_initial_send' AND prev.assessment_id = p_review THEN RETURN prev.id; END IF;   -- same-review replay: read-only
    RAISE EXCEPTION 'HOLD_NOT_ACTIVE: hold % was released at %', h.id, h.released_at USING ERRCODE = 'check_violation';
  END IF;
  IF h.reason NOT IN ('PREFLIGHT_CONFLICT_MARKER', 'PREFLIGHT_CONFLICT_LOOKALIKE', 'PREFLIGHT_CONFLICT_SAME_AMOUNT', 'PREFLIGHT_EXHAUSTED') THEN
    RAISE EXCEPTION 'HOLD_DECISION_NOT_ALLOWED: release_for_initial_send applies to preflight holds only' USING ERRCODE = 'check_violation';
  END IF;
  IF h.epoch IS DISTINCT FROM booking.recording_preflight_epoch(h.operation_id) THEN
    RAISE EXCEPTION 'HOLD_STATE_UNEXPECTED: hold epoch is not the current epoch' USING ERRCODE = 'check_violation';
  END IF;
  IF o.state IS DISTINCT FROM 'pending' OR o.idempotency_key IS DISTINCT FROM 'och:' || h.intent_id::text || ':1' OR o.attempts IS DISTINCT FROM 0
     OR o.dispatched_at IS NOT NULL THEN
    RAISE EXCEPTION 'HOLD_TARGET_STATE: the held recording is not the pending, never-dispatched initial attempt' USING ERRCODE = 'check_violation';
  END IF;
  IF booking.recording_latest_id(h.intent_id) IS DISTINCT FROM o.id THEN RAISE EXCEPTION 'HOLD_TARGET_NOT_LATEST' USING ERRCODE = 'check_violation'; END IF;
  IF i.state IS DISTINCT FROM 'payment_captured' OR i.captured_minor IS DISTINCT FROM booking.plan_charge_minor(i.final_total_minor, i.pay_plan) OR i.offline_charge_attempts IS DISTINCT FROM 0
     OR i.hostaway_reservation_id IS NULL THEN
    RAISE EXCEPTION 'HOLD_TARGET_STATE: the intent is not payment_captured with an exact capture' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO a FROM booking.recording_assessments WHERE id = p_review;
  IF i.version IS DISTINCT FROM h.intent_version_at_hold OR a.id IS NULL OR a.intent_version IS DISTINCT FROM i.version THEN
    RAISE EXCEPTION 'HOLD_CONTEXT_CHANGED: intent version differs from the hold / review version (the hold stays visible)' USING ERRCODE = 'check_violation';
  END IF;
  SELECT id INTO v_latest FROM booking.recording_assessments WHERE hold_id = h.id AND phase = 'release_review' ORDER BY seq DESC LIMIT 1;
  IF v_latest IS DISTINCT FROM p_review OR a.phase IS DISTINCT FROM 'release_review' OR a.hold_id IS DISTINCT FROM h.id
     OR a.operation_id IS DISTINCT FROM h.operation_id OR a.intent_id IS DISTINCT FROM h.intent_id OR a.epoch IS DISTINCT FROM h.epoch THEN
    RAISE EXCEPTION 'HOLD_REVIEW_NOT_LATEST: the cited review is not the latest review of this hold' USING ERRCODE = 'check_violation';
  END IF;
  IF a.outcome IS DISTINCT FROM 'eligible' THEN RAISE EXCEPTION 'HOLD_REVIEW_NOT_ELIGIBLE: latest review outcome %', a.outcome USING ERRCODE = 'check_violation'; END IF;
  SELECT observed_at INTO ie FROM booking.provider_evidence WHERE id = a.identity_evidence;
  SELECT observed_at INTO le FROM booking.provider_evidence WHERE id = a.list_evidence;
  IF ie IS NULL OR le IS NULL OR ie < v_t - interval '2 minutes' OR ie > v_t OR le < v_t - interval '2 minutes' OR le > v_t THEN
    RAISE EXCEPTION 'HOLD_REVIEW_STALE: review evidence is not fresh at the release instant' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO booking.recording_hold_decisions (id, hold_id, operation_id, case_id, intent_id, decision, evidence_ids, resolver, justification_code,
     resolver_session_user, decided_at, recorded_at, assessment_id)
  VALUES (d_id, h.id, h.operation_id, h.case_id, h.intent_id, 'release_for_initial_send', ARRAY[a.identity_evidence, a.list_evidence], p_resolver,
     p_justification, session_user, p_at, v_t, a.id);
  UPDATE booking.recording_holds SET released_at = v_t, release_decision_id = d_id WHERE id = h.id;
  IF NOT EXISTS (SELECT 1 FROM booking.recording_holds WHERE case_id = c.id AND released_at IS NULL) THEN
    UPDATE booking.reconciliation_cases SET status = 'resolved', resolution = 'no_action', resolved_by = p_resolver, resolved_at = v_t WHERE id = c.id;
  END IF;
  RETURN d_id;
END $function$;

-- record_release_review_assessment
CREATE OR REPLACE FUNCTION booking.record_release_review_assessment(p_hold uuid, p_worker text, p_outcome text, p_code text, p_identity_read uuid, p_list_read uuid, p_identity_evidence uuid, p_list_evidence uuid, p_expected_version integer, p_module_version text, p_client_label text, p_account_ref text, p_cfg jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE h0 booking.recording_holds%ROWTYPE; h booking.recording_holds%ROWTYPE; i booking.intents%ROWTYPE; w booking.intent_work%ROWTYPE;
        o booking.external_operations%ROWTYPE; v_rule text; v_t timestamptz; v_id uuid := gen_random_uuid();
BEGIN
  IF p_hold IS NULL THEN RAISE EXCEPTION 'ASSESSMENT_INPUT: hold required' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO h0 FROM booking.recording_holds WHERE id = p_hold;
  IF h0.id IS NULL THEN RAISE EXCEPTION 'HOLD_NOT_FOUND' USING ERRCODE = 'check_violation'; END IF;
  v_rule := booking.recording_assessment_input_rule(h0.operation_id, p_worker, p_outcome, p_code, p_identity_read, p_list_read, p_identity_evidence,
    p_list_evidence, p_expected_version, p_module_version, p_client_label, p_account_ref, p_cfg);
  SELECT * INTO i FROM booking.intents WHERE id = h0.intent_id FOR SHARE;
  SELECT * INTO w FROM booking.intent_work WHERE intent_id = h0.intent_id FOR SHARE;
  SELECT * INTO o FROM booking.external_operations WHERE id = h0.operation_id FOR SHARE;
  PERFORM 1 FROM booking.external_operations WHERE id = p_identity_read FOR SHARE;
  IF p_list_read IS NOT NULL THEN PERFORM 1 FROM booking.external_operations WHERE id = p_list_read FOR SHARE; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('booking.recording_evidence'), hashtext(h0.intent_id::text));
  SELECT * INTO h FROM booking.recording_holds WHERE id = p_hold FOR SHARE;
  v_t := clock_timestamp();                                                                  -- after every potentially blocking lock
  IF h.reason NOT IN ('PREFLIGHT_CONFLICT_MARKER', 'PREFLIGHT_CONFLICT_LOOKALIKE', 'PREFLIGHT_CONFLICT_SAME_AMOUNT', 'PREFLIGHT_EXHAUSTED') THEN
    RAISE EXCEPTION 'HOLD_DECISION_NOT_ALLOWED: release reviews exist only for preflight holds' USING ERRCODE = 'check_violation';
  END IF;
  IF h.released_at IS NOT NULL THEN RAISE EXCEPTION 'HOLD_NOT_ACTIVE: hold % was released at %', h.id, h.released_at USING ERRCODE = 'check_violation'; END IF;
  IF h.epoch IS DISTINCT FROM booking.recording_preflight_epoch(h.operation_id) THEN
    RAISE EXCEPTION 'HOLD_STATE_UNEXPECTED: hold epoch is not the current epoch' USING ERRCODE = 'check_violation';
  END IF;
  IF o.state IS DISTINCT FROM 'pending' OR o.idempotency_key IS DISTINCT FROM 'och:' || h.intent_id::text || ':1' OR o.attempts IS DISTINCT FROM 0
     OR o.dispatched_at IS NOT NULL THEN
    RAISE EXCEPTION 'HOLD_TARGET_STATE: the held recording is not the pending, never-dispatched initial attempt' USING ERRCODE = 'check_violation';
  END IF;
  IF booking.recording_latest_id(h.intent_id) IS DISTINCT FROM o.id THEN RAISE EXCEPTION 'HOLD_TARGET_NOT_LATEST' USING ERRCODE = 'check_violation'; END IF;
  IF i.state IS DISTINCT FROM 'payment_captured' OR i.captured_minor IS DISTINCT FROM booking.plan_charge_minor(i.final_total_minor, i.pay_plan) OR i.offline_charge_attempts IS DISTINCT FROM 0
     OR i.hostaway_reservation_id IS NULL THEN
    RAISE EXCEPTION 'ASSESSMENT_TARGET_STATE: intent is not payment_captured with an exact capture and a reservation' USING ERRCODE = 'check_violation';
  END IF;
  IF i.version IS DISTINCT FROM p_expected_version OR i.version IS DISTINCT FROM h.intent_version_at_hold THEN
    RAISE EXCEPTION 'ASSESSMENT_VERSION_CHANGED' USING ERRCODE = 'check_violation';
  END IF;
  IF w.intent_id IS NULL OR w.work_worker_id IS NULL OR w.work_lease_until IS NULL OR w.work_worker_id IS DISTINCT FROM p_worker OR w.work_lease_until < v_t THEN
    RAISE EXCEPTION 'ASSESSMENT_WORK_LEASE_LOST' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM booking.recording_assessment_validate(o.id, v_rule, p_outcome, p_code, p_identity_read, p_list_read, p_identity_evidence, p_list_evidence,
    p_client_label, p_account_ref, p_cfg, v_t, h.created_at);                                -- hold floor: proof written after the hold
  INSERT INTO booking.recording_assessments (id, operation_id, intent_id, phase, epoch, outcome, code, identity_read_op, list_read_op, identity_evidence,
     list_evidence, intent_version, worker, module_version, cfg, client_label, account_ref, recorded_at, hold_id)
  VALUES (v_id, o.id, h.intent_id, 'release_review', h.epoch, p_outcome, p_code, p_identity_read, p_list_read, p_identity_evidence, p_list_evidence, i.version,
     p_worker, p_module_version, p_cfg, p_client_label, p_account_ref, v_t, h.id);
  RETURN v_id;
END $function$;

-- record_recording_assessment
CREATE OR REPLACE FUNCTION booking.record_recording_assessment(p_op uuid, p_worker text, p_outcome text, p_code text, p_identity_read uuid, p_list_read uuid, p_identity_evidence uuid, p_list_evidence uuid, p_expected_version integer, p_module_version text, p_client_label text, p_account_ref text, p_cfg jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE v_intent uuid; i booking.intents%ROWTYPE; w booking.intent_work%ROWTYPE; o booking.external_operations%ROWTYPE; v_rule text; v_t timestamptz;
        v_block text; v_id uuid := gen_random_uuid(); v_epoch integer; v_release timestamptz;
BEGIN
  v_rule := booking.recording_assessment_input_rule(p_op, p_worker, p_outcome, p_code, p_identity_read, p_list_read, p_identity_evidence, p_list_evidence,
    p_expected_version, p_module_version, p_client_label, p_account_ref, p_cfg);
  SELECT intent_id INTO v_intent FROM booking.external_operations WHERE id = p_op AND op_type = 'hostaway.record_offline_charge';
  IF v_intent IS NULL THEN RAISE EXCEPTION 'ASSESSMENT_TARGET_STATE: not a recording operation' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO i FROM booking.intents WHERE id = v_intent FOR SHARE;
  SELECT * INTO w FROM booking.intent_work WHERE intent_id = v_intent FOR SHARE;
  SELECT * INTO o FROM booking.external_operations WHERE id = p_op FOR SHARE;
  PERFORM 1 FROM booking.external_operations WHERE id = p_identity_read FOR SHARE;
  IF p_list_read IS NOT NULL THEN PERFORM 1 FROM booking.external_operations WHERE id = p_list_read FOR SHARE; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('booking.recording_evidence'), hashtext(v_intent::text));
  v_t := clock_timestamp();                                                                  -- after every potentially blocking lock
  IF o.state IS DISTINCT FROM 'pending' OR o.idempotency_key IS DISTINCT FROM 'och:' || v_intent::text || ':1' OR o.attempts IS DISTINCT FROM 0
     OR o.dispatched_at IS NOT NULL THEN
    RAISE EXCEPTION 'ASSESSMENT_TARGET_STATE: only the pending, never-dispatched initial recording is assessed' USING ERRCODE = 'check_violation';
  END IF;
  IF booking.recording_latest_id(v_intent) IS DISTINCT FROM p_op THEN RAISE EXCEPTION 'ASSESSMENT_TARGET_STATE: not the latest recording' USING ERRCODE = 'check_violation'; END IF;
  IF i.state IS DISTINCT FROM 'payment_captured' OR i.captured_minor IS DISTINCT FROM booking.plan_charge_minor(i.final_total_minor, i.pay_plan) OR i.offline_charge_attempts IS DISTINCT FROM 0
     OR i.hostaway_reservation_id IS NULL THEN
    RAISE EXCEPTION 'ASSESSMENT_TARGET_STATE: intent is not payment_captured with an exact capture and a reservation' USING ERRCODE = 'check_violation';
  END IF;
  IF i.version IS DISTINCT FROM p_expected_version THEN RAISE EXCEPTION 'ASSESSMENT_VERSION_CHANGED' USING ERRCODE = 'check_violation'; END IF;
  IF w.intent_id IS NULL OR w.work_worker_id IS NULL OR w.work_lease_until IS NULL OR w.work_worker_id IS DISTINCT FROM p_worker OR w.work_lease_until < v_t THEN
    RAISE EXCEPTION 'ASSESSMENT_WORK_LEASE_LOST' USING ERRCODE = 'check_violation';
  END IF;
  IF booking.recording_active_hold_id(p_op) IS NOT NULL THEN
    RAISE EXCEPTION 'ASSESSMENT_HOLD_ACTIVE: an owner hold is active on this recording' USING ERRCODE = 'check_violation';
  END IF;
  v_block := booking.recording_preflight_block(p_op);
  IF v_block = 'CONFLICT_LATCHED' THEN RAISE EXCEPTION 'ASSESSMENT_EPOCH_CONFLICTED: a conflict is recorded in the current epoch' USING ERRCODE = 'check_violation'; END IF;
  IF v_block = 'EXHAUSTED' THEN RAISE EXCEPTION 'ASSESSMENT_EPOCH_EXHAUSTED: 3 counted refusals in the current epoch' USING ERRCODE = 'check_violation'; END IF;
  v_epoch := booking.recording_preflight_epoch(p_op);                                        -- stable: a release needs the op row FOR UPDATE
  IF v_epoch > 0 THEN                                                                        -- DB-stamped instant of the release that opened this epoch
    SELECT d.recorded_at INTO v_release FROM booking.recording_holds h JOIN booking.recording_hold_decisions d ON d.id = h.release_decision_id
     WHERE h.operation_id = p_op AND h.epoch = v_epoch - 1 AND d.decision = 'release_for_initial_send'
       AND h.reason IN ('PREFLIGHT_CONFLICT_MARKER', 'PREFLIGHT_CONFLICT_LOOKALIKE', 'PREFLIGHT_CONFLICT_SAME_AMOUNT', 'PREFLIGHT_EXHAUSTED');
    IF v_release IS NULL THEN RAISE EXCEPTION 'ASSESSMENT_FLOOR: the release that opened this epoch is missing' USING ERRCODE = 'check_violation'; END IF;
  END IF;
  PERFORM booking.recording_assessment_validate(p_op, v_rule, p_outcome, p_code, p_identity_read, p_list_read, p_identity_evidence, p_list_evidence,
    p_client_label, p_account_ref, p_cfg, v_t, v_release);
  INSERT INTO booking.recording_assessments (id, operation_id, intent_id, phase, epoch, outcome, code, identity_read_op, list_read_op, identity_evidence,
     list_evidence, intent_version, worker, module_version, cfg, client_label, account_ref, recorded_at)
  VALUES (v_id, p_op, v_intent, 'preflight', v_epoch, p_outcome, p_code, p_identity_read, p_list_read, p_identity_evidence, p_list_evidence, i.version,
     p_worker, p_module_version, p_cfg, p_client_label, p_account_ref, v_t);
  RETURN v_id;
END $function$;

-- recording_claim_fence
CREATE OR REPLACE FUNCTION booking.recording_claim_fence()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE i booking.intents%ROWTYPE;
        w booking.intent_work%ROWTYPE; v_t timestamptz; r text;                                -- 0012
BEGIN
  SELECT * INTO i FROM booking.intents WHERE id = NEW.intent_id FOR SHARE;
  IF i.state IS DISTINCT FROM 'payment_captured' OR i.captured_minor IS DISTINCT FROM booking.plan_charge_minor(i.final_total_minor, i.pay_plan) THEN
    RAISE EXCEPTION 'RECORDING_CLAIM_FENCED: the intent is not payment_captured with an exact capture' USING ERRCODE = 'check_violation';
  END IF;
  IF i.hostaway_reservation_id IS NULL OR (NEW.payload ->> 'reservationId') IS DISTINCT FROM i.hostaway_reservation_id
     OR (NEW.payload ->> 'amountMinor') IS DISTINCT FROM i.captured_minor::text THEN
    RAISE EXCEPTION 'RECORDING_CLAIM_FENCED: payload is not bound to the intent reservation / captured amount' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.idempotency_key IS DISTINCT FROM 'och:' || NEW.intent_id::text || ':1' OR OLD.attempts IS DISTINCT FROM 0 OR OLD.dispatched_at IS NOT NULL
     OR i.offline_charge_attempts IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'RECORDING_CLAIM_FENCED: only the never-dispatched initial attempt can be claimed' USING ERRCODE = 'check_violation';
  END IF;
  IF booking.recording_latest_id(NEW.intent_id) IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'RECORDING_CLAIM_FENCED: not the latest recording' USING ERRCODE = 'check_violation';
  END IF;
  IF booking.recording_active_hold_id(NEW.id) IS NOT NULL
     OR EXISTS (SELECT 1 FROM booking.reconciliation_cases c WHERE c.intent_id = NEW.intent_id AND c.status = 'open' AND starts_with(c.kind, 'OFFLINE_CHARGE_HOLD_')) THEN
    RAISE EXCEPTION 'RECORDING_CLAIM_FENCED: an owner hold is active for this recording or intent' USING ERRCODE = 'check_violation';
  END IF;
  -- 0012: the work lease row is share-locked here too (direct UPDATE path: op row -> intent -> work), then the decision instant
  SELECT * INTO w FROM booking.intent_work WHERE intent_id = NEW.intent_id FOR SHARE;    -- 0012
  v_t := clock_timestamp();                                                                -- 0012
  r := booking.recording_claim_refusal(NEW.id, NEW.lease_worker_id, v_t);                  -- 0012
  IF r IS NOT NULL THEN                                                                    -- 0012
    RAISE EXCEPTION 'RECORDING_CLAIM_FENCED: preflight assessment %', r USING ERRCODE = 'check_violation';
  END IF;                                                                                  -- 0012
  RETURN NEW;
END $function$;

-- recording_evidence_contradicts
CREATE OR REPLACE FUNCTION booking.recording_evidence_contradicts(p_intent uuid, p_dispatched_at timestamp with time zone, p_result_ref text, p_reference uuid, p_evidence uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE i booking.intents%ROWTYPE; ref_obs jsonb; marker text; hit boolean;
BEGIN
  IF p_intent IS NULL OR p_dispatched_at IS NULL OR p_result_ref IS NULL OR p_reference IS NULL OR p_evidence IS NULL THEN
    RAISE EXCEPTION 'CONFLICT_CHECK_INPUT' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO i FROM booking.intents WHERE id = p_intent;
  SELECT observed INTO ref_obs FROM booking.provider_evidence WHERE id = p_reference AND intent_id = p_intent;
  IF i.id IS NULL OR i.hostaway_reservation_id IS NULL OR ref_obs IS NULL THEN
    RAISE EXCEPTION 'CONFLICT_CHECK_INPUT' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  marker := 'mvoch1-' || p_intent::text;
  SELECT EXISTS (SELECT 1 FROM booking.provider_evidence e
   WHERE e.intent_id = p_intent AND e.kind = 'hostaway_offline_charges' AND e.external_ref = i.hostaway_reservation_id
     AND e.observed_at > p_dispatched_at AND e.id <> p_reference
     AND ((e.observed ->> 'matchingChargeCount')::integer >= 1)
     AND (NOT (e.observed ? 'marker') OR (e.observed ->> 'marker') = marker)
     AND (
          (e.observed ->> 'matchingChargeCount')::integer >= 2
       OR (e.observed -> 'matchingChargeIds' ->> 0) IS DISTINCT FROM p_result_ref
       OR (e.observed ? 'marker' AND (                                                       -- only fields PRESENT are compared
              (e.observed ? 'amountMinor' AND (e.observed ->> 'amountMinor') IS DISTINCT FROM booking.plan_charge_minor(i.final_total_minor, i.pay_plan)::text)
           OR (e.observed ? 'currency' AND (e.observed ->> 'currency') IS DISTINCT FROM i.currency::text)
           OR (e.observed ? 'status' AND (e.observed ->> 'status') IS DISTINCT FROM 'paid')
           OR (e.observed ? 'type' AND (e.observed ->> 'type') IS DISTINCT FROM 'charge')
           OR (e.observed ? 'paymentProvider' AND (e.observed ->> 'paymentProvider') IS DISTINCT FROM 'offline')
           OR (e.observed ? 'title' AND (e.observed ->> 'title') IS DISTINCT FROM 'maraVilla payment ' || marker)
           OR (e.observed ? 'listingMapId' AND (e.observed ->> 'listingMapId') IS DISTINCT FROM i.listing_id::text)
           OR (e.observed ? 'reservationId' AND (e.observed ->> 'reservationId') IS DISTINCT FROM i.hostaway_reservation_id)
           OR (e.observed ? 'chargeId' AND (e.observed ->> 'chargeId') IS DISTINCT FROM p_result_ref)
           OR (e.observed ? 'paymentMethod' AND (e.observed ->> 'paymentMethod') IS DISTINCT FROM (ref_obs ->> 'paymentMethod'))
           OR (e.observed ? 'executorAccountRef' AND (e.observed ->> 'executorAccountRef') IS DISTINCT FROM (ref_obs ->> 'executorAccountRef')))))
       AND e.id = p_evidence) INTO hit;
  RETURN hit;
END $function$;

-- guest_notification_refusal
CREATE OR REPLACE FUNCTION booking.guest_notification_refusal(p_op uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE o booking.external_operations%ROWTYPE; i booking.intents%ROWTYPE; g booking.intent_guests%ROWTYPE; t text; p text; r text;
        cap booking.external_operations%ROWTYPE; e booking.provider_evidence%ROWTYPE; rec booking.external_operations%ROWTYPE;
        n integer; v_int bigint; v_txt text; v_bool smallint; v_cf integer;
BEGIN
  SELECT * INTO o FROM booking.external_operations WHERE id = p_op;
  IF NOT FOUND OR o.op_type <> 'guest.notify' THEN RETURN 'NOT_NOTIFY'; END IF;
  t := o.payload ->> 'template';
  IF t IS NULL OR NOT (t = ANY (booking.gn_templates())) THEN RETURN 'TEMPLATE_UNKNOWN'; END IF;
  SELECT * INTO i FROM booking.intents WHERE id = o.intent_id;
  SELECT * INTO g FROM booking.intent_guests WHERE intent_id = o.intent_id;
  -- C3 (before scope: a missing recipient is a permanent fact)
  IF g.intent_id IS NULL THEN RETURN 'RECIPIENT_MISSING'; END IF;
  -- v1 scope / waiting classes (non-latching, contract §7.1)
  IF NOT booking.gn_recipient_in_scope(g.email) THEN RETURN 'RECIPIENT_OUT_OF_V1_SCOPE'; END IF;
  IF i.currency IS DISTINCT FROM 'USD' THEN RETURN 'CURRENCY_OUT_OF_V1_SCOPE'; END IF;                                   -- C8
  IF EXISTS (SELECT 1 FROM booking.stripe_webhook_events w WHERE w.intent_id = i.id AND w.status IN ('received', 'failed_retryable')) THEN
    RETURN 'WEBHOOK_UNPROCESSED';
  END IF;
  -- C1 / C2
  IF i.version IS DISTINCT FROM o.source_version THEN RETURN 'VERSION_DRIFT'; END IF;
  IF i.state IS DISTINCT FROM booking.gn_target_state(t) THEN RETURN 'STATE_MISMATCH'; END IF;
  -- C4: ANY open case
  IF EXISTS (SELECT 1 FROM booking.reconciliation_cases c WHERE c.intent_id = i.id AND c.status = 'open') THEN RETURN 'OPEN_CASE'; END IF;
  -- C5: any refund row in any state
  IF EXISTS (SELECT 1 FROM booking.payment_refunds f WHERE f.intent_id = i.id) THEN RETURN 'REFUND_PRESENT'; END IF;
  -- C6
  IF EXISTS (SELECT 1 FROM booking.payment_attempts a WHERE a.intent_id = i.id AND a.status IN ('creating', 'open', 'outcome_unknown')) THEN
    RETURN 'PAYMENT_ATTEMPT_OPEN';
  END IF;
  -- C7 (Stripe PaymentIntent references only)
  p := i.stripe_payment_intent_id;
  IF EXISTS (SELECT 1 FROM booking.payment_ledger l WHERE l.intent_id = i.id AND l.entry = 'authorization_rejected')
     OR EXISTS (SELECT 1 FROM booking.payment_ledger l WHERE l.intent_id = i.id AND l.provider = 'stripe' AND l.provider_ref IS DISTINCT FROM p)
     OR EXISTS (SELECT 1 FROM booking.provider_evidence e2 WHERE e2.intent_id = i.id AND e2.kind = 'payment_intent' AND e2.external_ref IS DISTINCT FROM p)
     OR EXISTS (SELECT 1 FROM booking.external_operations x WHERE x.intent_id = i.id
                 AND x.op_type IN ('stripe.capture_payment_intent', 'stripe.void_payment_intent', 'stripe.retrieve_payment_intent')
                 AND (x.payload ->> 'paymentIntentId') IS DISTINCT FROM p)
     OR EXISTS (SELECT 1 FROM booking.payment_attempts a WHERE a.intent_id = i.id AND a.payment_intent_id IS NOT NULL AND a.payment_intent_id IS DISTINCT FROM p) THEN
    RETURN 'FOREIGN_PAYMENT_INTENT';
  END IF;
  -- C9
  IF EXISTS (SELECT 1 FROM booking.external_operations x WHERE x.intent_id = i.id
              AND x.op_type IN ('stripe.capture_payment_intent', 'stripe.void_payment_intent', 'hostaway.cancel_reservation',
                                'hostaway.create_reservation', 'hostaway.record_offline_charge')
              AND x.state IN ('in_flight', 'outcome_unknown', 'escalated')) THEN
    RETURN 'OPERATION_UNSETTLED';
  END IF;
  r := i.hostaway_reservation_id;

  IF t = 'booking_confirmed' THEN
    -- C10
    IF booking.recording_latest_id(i.id) IS NOT NULL AND booking.recording_active_hold_id(booking.recording_latest_id(i.id)) IS NOT NULL THEN
      RETURN 'RECORDING_HOLD_ACTIVE';
    END IF;
    -- K1
    IF p IS NULL OR i.captured_minor IS DISTINCT FROM booking.plan_charge_minor(i.final_total_minor, i.pay_plan)
       OR (SELECT count(*) FROM booking.payment_ledger l WHERE l.intent_id = i.id AND l.entry = 'capture_succeeded') <> 1
       OR (SELECT count(*) FROM booking.payment_ledger l WHERE l.intent_id = i.id AND l.entry = 'capture_succeeded' AND l.provider = 'stripe'
             AND l.provider_ref = p AND l.amount_minor = booking.plan_charge_minor(i.final_total_minor, i.pay_plan) AND l.currency = i.currency) <> 1 THEN
      RETURN 'CAPTURE_NOT_PROVEN';
    END IF;
    -- K2
    SELECT count(*) INTO n FROM booking.external_operations x WHERE x.intent_id = i.id AND x.op_type = 'stripe.capture_payment_intent' AND x.state = 'succeeded';
    SELECT * INTO cap FROM booking.external_operations x WHERE x.intent_id = i.id AND x.op_type = 'stripe.capture_payment_intent' AND x.state = 'succeeded'
       AND (x.payload ->> 'paymentIntentId') = p;
    IF n <> 1 OR cap.id IS NULL OR cap.dispatched_at IS NULL
       OR EXISTS (SELECT 1 FROM booking.external_operations x WHERE x.intent_id = i.id AND x.op_type = 'stripe.capture_payment_intent' AND x.id <> cap.id
                   AND NOT (x.state = 'failed_definite' OR (x.state IN ('superseded', 'pending') AND x.dispatched_at IS NULL))) THEN
      RETURN 'CAPTURE_HISTORY';
    END IF;
    -- K3 (limited to what the accepted API read recorded)
    SELECT * INTO e FROM booking.provider_evidence WHERE id = booking.gn_latest_evidence(i.id, 'payment_intent', p);
    IF e.id IS NULL THEN RETURN 'PI_EVIDENCE_MISSING'; END IF;
    v_txt := booking.gn_obs_text(e.observed, ARRAY['proofVersion'], '^[a-z0-9-]{1,40}$');
    IF v_txt = '!' THEN RETURN 'EVIDENCE_MALFORMED'; END IF;
    IF e.source <> 'stripe_api' OR v_txt IS NULL OR v_txt NOT IN ('pi-proof-v2', 'pi-proof-v3') THEN RETURN 'PI_EVIDENCE_UNPROVEN'; END IF;
    v_int := booking.gn_obs_int(e.observed, ARRAY['amountReceivedMinor']);
    v_txt := booking.gn_obs_text(e.observed, ARRAY['currency'], '^[A-Z]{3}$');
    IF v_int = -1 OR v_txt = '!' THEN RETURN 'EVIDENCE_MALFORMED'; END IF;
    IF v_int IS NULL OR v_txt IS NULL THEN RETURN 'PI_EVIDENCE_UNPROVEN'; END IF;
    IF e.status <> 'succeeded' OR e.observed_at < cap.dispatched_at OR v_int <> i.captured_minor OR v_txt <> i.currency THEN
      RETURN 'PI_EVIDENCE_CONTRADICTS';
    END IF;
    FOR e IN SELECT * FROM booking.provider_evidence WHERE intent_id = i.id AND kind = 'payment_intent' AND external_ref = p LOOP
      v_int := booking.gn_obs_int(e.observed, ARRAY['latestCharge', 'amountRefundedMinor']);
      v_bool := booking.gn_obs_bool(e.observed, ARRAY['latestCharge', 'refunded']);
      IF v_int = -1 OR v_bool = -1 THEN RETURN 'EVIDENCE_MALFORMED'; END IF;
      IF coalesce(v_int, 0) <> 0 OR coalesce(v_bool, 0) <> 0 THEN RETURN 'PI_EVIDENCE_CONTRADICTS'; END IF;
    END LOOP;
    -- K4
    SELECT * INTO rec FROM booking.external_operations WHERE id = booking.recording_latest_id(i.id);
    IF i.offline_charge_id IS NULL OR rec.id IS NULL OR rec.state <> 'succeeded' OR rec.settled_evidence_id IS NULL
       OR rec.result_ref IS DISTINCT FROM i.offline_charge_id OR rec.dispatched_at IS NULL
       OR (SELECT count(*) FROM booking.payment_ledger l WHERE l.intent_id = i.id AND l.entry = 'offline_charge_recorded') <> 1
       OR (SELECT count(*) FROM booking.payment_ledger l WHERE l.intent_id = i.id AND l.entry = 'offline_charge_recorded' AND l.provider = 'hostaway'
             AND l.provider_ref = i.offline_charge_id AND l.amount_minor = i.captured_minor AND l.currency = i.currency) <> 1
       OR booking.recording_conflict_refusal(i.id, rec.dispatched_at, rec.result_ref, rec.settled_evidence_id) IS NOT NULL THEN
      RETURN 'RECORDING_NOT_PROVEN';
    END IF;
    -- K5
    IF r IS NULL
       OR EXISTS (SELECT 1 FROM booking.provider_evidence e3 WHERE e3.id = booking.gn_latest_evidence(i.id, 'hostaway_reservation', r)
                   AND e3.status IN ('cancelled', 'not_found'))
       OR EXISTS (SELECT 1 FROM booking.external_operations x WHERE x.intent_id = i.id AND x.op_type = 'hostaway.cancel_reservation' AND x.state = 'succeeded') THEN
      RETURN 'RESERVATION_CONTRADICTED';
    END IF;
    RETURN NULL;
  END IF;

  -- "not charged" templates: A1 / X1
  IF i.captured_minor <> 0
     OR EXISTS (SELECT 1 FROM booking.payment_ledger l WHERE l.intent_id = i.id AND l.entry IN ('capture_succeeded', 'offline_charge_recorded', 'refund_succeeded'))
     OR EXISTS (SELECT 1 FROM booking.external_operations x WHERE x.intent_id = i.id AND x.op_type = 'stripe.capture_payment_intent' AND x.state = 'succeeded') THEN
    RETURN 'MONEY_PRESENT';
  END IF;
  -- A2 / X2: positive release proof
  IF p IS NULL THEN RETURN 'RELEASE_NOT_PROVEN'; END IF;
  SELECT * INTO e FROM booking.provider_evidence WHERE id = booking.gn_latest_evidence(i.id, 'payment_intent', p);
  IF e.id IS NULL OR e.status <> 'canceled' THEN RETURN 'RELEASE_NOT_PROVEN'; END IF;
  IF EXISTS (SELECT 1 FROM booking.provider_evidence e4 WHERE e4.intent_id = i.id AND e4.kind = 'payment_intent' AND e4.external_ref = p AND e4.status = 'succeeded') THEN
    RETURN 'RELEASE_NOT_PROVEN';
  END IF;
  SELECT count(*) INTO v_cf FROM booking.provider_evidence e5 WHERE e5.intent_id = i.id AND e5.kind = 'payment_intent' AND e5.external_ref = p
     AND booking.gn_obs_int(e5.observed, ARRAY['amountReceivedMinor']) = -1;
  IF v_cf > 0 THEN RETURN 'EVIDENCE_MALFORMED'; END IF;
  IF EXISTS (SELECT 1 FROM booking.provider_evidence e5 WHERE e5.intent_id = i.id AND e5.kind = 'payment_intent' AND e5.external_ref = p
              AND booking.gn_obs_int(e5.observed, ARRAY['amountReceivedMinor']) > 0) THEN
    RETURN 'RELEASE_NOT_PROVEN';
  END IF;
  -- explicit dispatch floor: vacuous when no capture was ever dispatched (never a NULL comparison)
  IF EXISTS (SELECT 1 FROM booking.external_operations x WHERE x.intent_id = i.id AND x.op_type = 'stripe.capture_payment_intent'
              AND (x.payload ->> 'paymentIntentId') = p AND x.dispatched_at IS NOT NULL AND x.dispatched_at > e.observed_at) THEN
    RETURN 'RELEASE_NOT_PROVEN';
  END IF;

  IF t = 'not_charged_authorization_may_show' THEN
    -- A3: the transition that produced the current version applied a leg event
    IF NOT EXISTS (SELECT 1 FROM booking.intent_transitions tr WHERE tr.intent_id = i.id AND tr.version_after = i.version
                    AND tr.event_type IN ('VOID_SUCCEEDED', 'RECONCILED_AUTHORIZATION_GONE')) THEN
      RETURN 'RELEASE_NOT_PROVEN';
    END IF;
    -- A4: no booking
    IF r IS NOT NULL OR EXISTS (SELECT 1 FROM booking.hostaway_reservation_attempts a WHERE a.intent_id = i.id
                                 AND NOT (a.state = 'refused' AND a.hostaway_reservation_id IS NULL)) THEN
      RETURN 'RESERVATION_PRESENT';
    END IF;
    RETURN NULL;
  END IF;

  -- not_completed_not_charged: X3 positive cancel proof
  IF r IS NULL THEN RETURN 'CANCEL_NOT_PROVEN'; END IF;
  SELECT * INTO e FROM booking.provider_evidence WHERE id = booking.gn_latest_evidence(i.id, 'hostaway_reservation', r);
  IF e.id IS NULL OR e.status <> 'cancelled' THEN RETURN 'CANCEL_NOT_PROVEN'; END IF;
  IF EXISTS (SELECT 1 FROM booking.external_operations x WHERE x.intent_id = i.id AND x.op_type = 'hostaway.cancel_reservation'
              AND (x.payload ->> 'reservationId') = r AND x.dispatched_at IS NOT NULL AND x.dispatched_at > e.observed_at) THEN
    RETURN 'CANCEL_NOT_PROVEN';
  END IF;
  -- X4: both leg events after the entry into capture_failed
  -- the ENTRY into capture_failed (the leg events themselves are capture_failed -> capture_failed transitions)
  SELECT min(tr.version_after) INTO n FROM booking.intent_transitions tr WHERE tr.intent_id = i.id AND tr.to_state = 'capture_failed'
     AND tr.from_state IS DISTINCT FROM 'capture_failed';
  IF n IS NULL
     OR NOT EXISTS (SELECT 1 FROM booking.intent_transitions tr WHERE tr.intent_id = i.id AND tr.version_after > n AND tr.event_type = 'RESERVATION_CANCELLED')
     OR NOT EXISTS (SELECT 1 FROM booking.intent_transitions tr WHERE tr.intent_id = i.id AND tr.version_after > n
                     AND tr.event_type IN ('VOID_SUCCEEDED', 'RECONCILED_AUTHORIZATION_GONE')) THEN
    RETURN 'CANCEL_NOT_PROVEN';
  END IF;
  RETURN NULL;
END $function$;

-- offline_refund_proof_refusal
CREATE OR REPLACE FUNCTION booking.offline_refund_proof_refusal(p_intent uuid, p_payload jsonb, p_result_ref text, p_dispatched_at timestamp with time zone, p_evidence uuid, p_mode text, p_decision_at timestamp with time zone)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE e booking.provider_evidence%ROWTYPE; r booking.external_operations%ROWTYPE; i booking.intents%ROWTYPE; o jsonb; rf jsonb; ri jsonb;
        marker text; mirror text; keys text[]; neg text;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('worker_fresh', 'linked') THEN RETURN 'MODE_INVALID'; END IF;
  IF p_decision_at IS NULL THEN RETURN 'DECISION_TIME_REQUIRED'; END IF;
  IF p_evidence IS NULL THEN RETURN 'EVIDENCE_REQUIRED'; END IF;
  IF p_result_ref IS NULL OR p_result_ref !~ '^[1-9][0-9]{0,15}$' OR p_result_ref::numeric > 9007199254740991 THEN RETURN 'RESULT_REF_NOT_CANONICAL'; END IF;
  IF p_mode = 'worker_fresh' AND p_dispatched_at IS NULL THEN RETURN 'DISPATCH_TIME_REQUIRED'; END IF;
  IF p_dispatched_at IS NOT NULL AND p_dispatched_at > p_decision_at THEN RETURN 'DISPATCH_IN_FUTURE'; END IF;
  SELECT * INTO i FROM booking.intents WHERE id = p_intent;
  IF NOT FOUND THEN RETURN 'INTENT_NOT_FOUND'; END IF;
  IF i.offline_charge_id IS NULL OR i.offline_charge_id !~ '^[1-9][0-9]{0,15}$' THEN RETURN 'INTENT_NOT_RECORDED'; END IF;
  IF i.offline_charge_id = p_result_ref THEN RETURN 'RESULT_REF_IS_ORIGINAL'; END IF;        -- the refund row id is never the charge id
  IF NOT EXISTS (SELECT 1 FROM booking.external_operations x WHERE x.intent_id = p_intent AND x.op_type = 'hostaway.record_offline_charge'
                  AND x.state = 'succeeded' AND x.settled_evidence_id IS NOT NULL AND x.result_ref = i.offline_charge_id) THEN
    RETURN 'RECORDING_NOT_PROVEN';
  END IF;
  SELECT * INTO e FROM booking.provider_evidence WHERE id = p_evidence;
  IF NOT FOUND THEN RETURN 'EVIDENCE_NOT_FOUND'; END IF;
  IF e.intent_id IS DISTINCT FROM p_intent THEN RETURN 'EVIDENCE_OTHER_INTENT'; END IF;
  IF e.kind IS DISTINCT FROM 'hostaway_offline_charges' OR e.source IS DISTINCT FROM 'hostaway_api' OR e.status IS DISTINCT FROM 'listed' THEN
    RETURN 'EVIDENCE_NOT_API_CHARGE_LIST';
  END IF;
  SELECT * INTO r FROM booking.external_operations WHERE id = e.read_operation_id;
  IF NOT FOUND OR r.intent_id IS DISTINCT FROM p_intent OR r.op_type IS DISTINCT FROM 'hostaway.list_offline_charges'
     OR r.retry_class IS DISTINCT FROM 'read' OR r.state IS DISTINCT FROM 'succeeded' THEN
    RETURN 'EVIDENCE_READ_BINDING';
  END IF;
  IF i.hostaway_reservation_id IS NULL OR (p_payload ->> 'reservationId') IS DISTINCT FROM i.hostaway_reservation_id
     OR (p_payload ->> 'offlineChargeId') IS DISTINCT FROM i.offline_charge_id
     OR (r.payload ->> 'reservationId') IS DISTINCT FROM i.hostaway_reservation_id OR e.external_ref IS DISTINCT FROM i.hostaway_reservation_id THEN
    RETURN 'EVIDENCE_RESERVATION_BINDING';
  END IF;
  IF e.observed_at IS DISTINCT FROM r.completed_at THEN RETURN 'EVIDENCE_TIME_NOT_READ_COMPLETION'; END IF;
  IF p_dispatched_at IS NOT NULL AND (r.dispatched_at IS NULL OR r.dispatched_at < p_dispatched_at OR NOT (e.observed_at > p_dispatched_at)) THEN
    RETURN 'EVIDENCE_NOT_AFTER_SEND';
  END IF;
  IF e.observed_at > p_decision_at THEN RETURN 'EVIDENCE_IN_FUTURE'; END IF;
  IF p_mode = 'worker_fresh' AND e.observed_at < p_decision_at - interval '2 minutes' THEN RETURN 'EVIDENCE_STALE'; END IF;
  -- observed: the re-observed ORIGINAL (recording-proof shape, unchanged) + the typed mirror discovery
  o := e.observed;
  SELECT array_agg(k ORDER BY k) INTO keys FROM jsonb_object_keys(o) k;
  IF keys IS DISTINCT FROM ARRAY['amountMinor','chargeId','currency','executorAccountRef','linkedRefundCount','listingMapId','marker','matchingChargeCount',
       'matchingChargeIds','matchingRefundCount','matchingRefundIds','mirrorMarker','paymentMethod','paymentProvider','readCount','refundRow',
       'reservationId','status','title','type'] THEN
    RETURN 'OBSERVED_KEYS';
  END IF;
  marker := 'mvoch1-' || p_intent::text;
  mirror := 'mvochr1-' || p_intent::text;
  -- the original: still exactly ONE matching charge, unchanged (type charge / status paid / full amount / bound)
  IF jsonb_typeof(o -> 'matchingChargeCount') IS DISTINCT FROM 'number' OR (o ->> 'matchingChargeCount') IS DISTINCT FROM '1' THEN RETURN 'ORIGINAL_COUNT'; END IF;
  IF jsonb_typeof(o -> 'matchingChargeIds') IS DISTINCT FROM 'array' OR jsonb_array_length(o -> 'matchingChargeIds') IS DISTINCT FROM 1
     OR jsonb_typeof(o -> 'matchingChargeIds' -> 0) IS DISTINCT FROM 'string' OR (o -> 'matchingChargeIds' ->> 0) IS DISTINCT FROM i.offline_charge_id THEN
    RETURN 'ORIGINAL_IDS';
  END IF;
  IF jsonb_typeof(o -> 'chargeId') IS DISTINCT FROM 'string' OR (o ->> 'chargeId') IS DISTINCT FROM i.offline_charge_id THEN RETURN 'ORIGINAL_CHARGE_ID'; END IF;
  IF jsonb_typeof(o -> 'reservationId') IS DISTINCT FROM 'string' OR (o ->> 'reservationId') IS DISTINCT FROM i.hostaway_reservation_id THEN RETURN 'ORIGINAL_RESERVATION'; END IF;
  IF jsonb_typeof(o -> 'listingMapId') IS DISTINCT FROM 'number' OR (o ->> 'listingMapId') IS DISTINCT FROM i.listing_id::text THEN RETURN 'ORIGINAL_LISTING'; END IF;
  IF jsonb_typeof(o -> 'amountMinor') IS DISTINCT FROM 'number' OR (o ->> 'amountMinor') !~ '^[1-9][0-9]{0,15}$'
     OR (o ->> 'amountMinor') IS DISTINCT FROM (p_payload ->> 'amountMinor')
     OR (o ->> 'amountMinor') IS DISTINCT FROM i.captured_minor::text OR (o ->> 'amountMinor') IS DISTINCT FROM booking.plan_charge_minor(i.final_total_minor, i.pay_plan)::text THEN
    RETURN 'ORIGINAL_AMOUNT';
  END IF;
  IF jsonb_typeof(o -> 'currency') IS DISTINCT FROM 'string' OR (o ->> 'currency') IS DISTINCT FROM i.currency::text
     OR (p_payload ->> 'currency') IS DISTINCT FROM i.currency::text THEN RETURN 'ORIGINAL_CURRENCY'; END IF;
  IF jsonb_typeof(o -> 'status') IS DISTINCT FROM 'string' OR (o ->> 'status') IS DISTINCT FROM 'paid' THEN RETURN 'ORIGINAL_STATUS'; END IF;
  IF jsonb_typeof(o -> 'type') IS DISTINCT FROM 'string' OR (o ->> 'type') IS DISTINCT FROM 'charge' THEN RETURN 'ORIGINAL_TYPE'; END IF;
  IF jsonb_typeof(o -> 'paymentProvider') IS DISTINCT FROM 'string' OR (o ->> 'paymentProvider') IS DISTINCT FROM 'offline' THEN RETURN 'ORIGINAL_PROVIDER'; END IF;
  IF jsonb_typeof(o -> 'paymentMethod') IS DISTINCT FROM 'string' OR (o ->> 'paymentMethod') NOT IN ('credit_card', 'other') THEN RETURN 'ORIGINAL_METHOD'; END IF;
  IF jsonb_typeof(o -> 'marker') IS DISTINCT FROM 'string' OR (o ->> 'marker') IS DISTINCT FROM marker THEN RETURN 'ORIGINAL_MARKER'; END IF;
  IF jsonb_typeof(o -> 'title') IS DISTINCT FROM 'string' OR (o ->> 'title') IS DISTINCT FROM 'maraVilla payment ' || marker THEN RETURN 'ORIGINAL_TITLE'; END IF;
  IF jsonb_typeof(o -> 'readCount') IS DISTINCT FROM 'number' OR (o ->> 'readCount') !~ '^[1-9][0-9]{0,2}$' OR (o ->> 'readCount')::integer > 500 THEN
    RETURN 'OBSERVED_READ_COUNT';
  END IF;
  IF jsonb_typeof(o -> 'executorAccountRef') IS DISTINCT FROM 'string' OR (o ->> 'executorAccountRef') !~ '^[A-Za-z0-9._:-]{1,64}$' THEN
    RETURN 'OBSERVED_ACCOUNT_REF_FORMAT';
  END IF;
  -- the mirror discovery: EXACTLY ONE row typed-linked to the original, EXACTLY ONE row carrying the mirror marker, and they are the same row
  IF jsonb_typeof(o -> 'mirrorMarker') IS DISTINCT FROM 'string' OR (o ->> 'mirrorMarker') IS DISTINCT FROM mirror THEN RETURN 'MIRROR_MARKER'; END IF;
  IF jsonb_typeof(o -> 'linkedRefundCount') IS DISTINCT FROM 'number' OR (o ->> 'linkedRefundCount') IS DISTINCT FROM '1' THEN RETURN 'MIRROR_LINKED_COUNT'; END IF;
  IF jsonb_typeof(o -> 'matchingRefundCount') IS DISTINCT FROM 'number' OR (o ->> 'matchingRefundCount') IS DISTINCT FROM '1' THEN RETURN 'MIRROR_COUNT'; END IF;
  IF jsonb_typeof(o -> 'matchingRefundIds') IS DISTINCT FROM 'array' OR jsonb_array_length(o -> 'matchingRefundIds') IS DISTINCT FROM 1
     OR jsonb_typeof(o -> 'matchingRefundIds' -> 0) IS DISTINCT FROM 'string' OR (o -> 'matchingRefundIds' ->> 0) IS DISTINCT FROM p_result_ref THEN
    RETURN 'MIRROR_IDS';
  END IF;
  rf := o -> 'refundRow';
  IF jsonb_typeof(rf) IS DISTINCT FROM 'object' THEN RETURN 'MIRROR_ROW'; END IF;
  SELECT array_agg(k ORDER BY k) INTO keys FROM jsonb_object_keys(rf) k;
  IF keys IS DISTINCT FROM ARRAY['amountMinor','currency','id','listingMapId','paymentProvider','refundInfo','reservationId','status','title','type'] THEN
    RETURN 'MIRROR_ROW_KEYS';
  END IF;
  IF jsonb_typeof(rf -> 'id') IS DISTINCT FROM 'string' OR (rf ->> 'id') IS DISTINCT FROM p_result_ref THEN RETURN 'MIRROR_ROW_ID'; END IF;
  IF jsonb_typeof(rf -> 'type') IS DISTINCT FROM 'string' OR (rf ->> 'type') IS DISTINCT FROM 'refund' THEN RETURN 'MIRROR_ROW_TYPE'; END IF;
  IF jsonb_typeof(rf -> 'status') IS DISTINCT FROM 'string' OR (rf ->> 'status') IS DISTINCT FROM 'succeeded' THEN RETURN 'MIRROR_ROW_STATUS'; END IF;
  IF jsonb_typeof(rf -> 'paymentProvider') IS DISTINCT FROM 'string' OR (rf ->> 'paymentProvider') IS DISTINCT FROM 'offline' THEN RETURN 'MIRROR_ROW_PROVIDER'; END IF;
  neg := '-' || i.captured_minor::text;
  IF jsonb_typeof(rf -> 'amountMinor') IS DISTINCT FROM 'number' OR (rf ->> 'amountMinor') !~ '^-[1-9][0-9]{0,15}$' OR (rf ->> 'amountMinor') IS DISTINCT FROM neg THEN
    RETURN 'MIRROR_ROW_AMOUNT';                                                                -- the FULL recorded amount, negative, exact
  END IF;
  IF jsonb_typeof(rf -> 'currency') IS DISTINCT FROM 'string' OR (rf ->> 'currency') IS DISTINCT FROM i.currency::text THEN RETURN 'MIRROR_ROW_CURRENCY'; END IF;
  IF jsonb_typeof(rf -> 'reservationId') IS DISTINCT FROM 'string' OR (rf ->> 'reservationId') IS DISTINCT FROM i.hostaway_reservation_id THEN RETURN 'MIRROR_ROW_RESERVATION'; END IF;
  IF jsonb_typeof(rf -> 'listingMapId') IS DISTINCT FROM 'number' OR (rf ->> 'listingMapId') IS DISTINCT FROM i.listing_id::text THEN RETURN 'MIRROR_ROW_LISTING'; END IF;
  IF jsonb_typeof(rf -> 'title') IS DISTINCT FROM 'string' OR (rf ->> 'title') IS DISTINCT FROM 'maraVilla refund ' || mirror THEN RETURN 'MIRROR_ROW_TITLE'; END IF;
  ri := rf -> 'refundInfo';
  IF jsonb_typeof(ri) IS DISTINCT FROM 'object' THEN RETURN 'MIRROR_LINK'; END IF;
  SELECT array_agg(k ORDER BY k) INTO keys FROM jsonb_object_keys(ri) k;
  IF keys IS DISTINCT FROM ARRAY['chargeId','id','refundedChargeId'] THEN RETURN 'MIRROR_LINK_KEYS'; END IF;
  -- typed nested ids: refundInfo.chargeId IS the refund row id; refundInfo.refundedChargeId IS the pinned ORIGINAL; never inverted
  IF jsonb_typeof(ri -> 'chargeId') IS DISTINCT FROM 'string' OR (ri ->> 'chargeId') IS DISTINCT FROM p_result_ref THEN RETURN 'MIRROR_LINK_CHARGE_ID'; END IF;
  IF jsonb_typeof(ri -> 'refundedChargeId') IS DISTINCT FROM 'string' OR (ri ->> 'refundedChargeId') IS DISTINCT FROM i.offline_charge_id THEN RETURN 'MIRROR_LINK_REFUNDED_ID'; END IF;
  IF jsonb_typeof(ri -> 'id') IS DISTINCT FROM 'string' OR (ri ->> 'id') !~ '^[1-9][0-9]{0,15}$' THEN RETURN 'MIRROR_LINK_ID'; END IF;
  RETURN NULL;
END $function$;

-- recording_proof_refusal
CREATE OR REPLACE FUNCTION booking.recording_proof_refusal(p_intent uuid, p_payload jsonb, p_result_ref text, p_dispatched_at timestamp with time zone, p_created_at timestamp with time zone, p_evidence uuid, p_mode text, p_decision_at timestamp with time zone)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE e booking.provider_evidence%ROWTYPE; r booking.external_operations%ROWTYPE; i booking.intents%ROWTYPE; o jsonb;
        marker text; keys text[];
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('worker_fresh', 'owner_historical') THEN RETURN 'MODE_INVALID'; END IF;
  IF p_decision_at IS NULL THEN RETURN 'DECISION_TIME_REQUIRED'; END IF;
  IF p_evidence IS NULL THEN RETURN 'EVIDENCE_REQUIRED'; END IF;
  IF p_result_ref IS NULL OR p_result_ref !~ '^[1-9][0-9]{0,15}$' OR p_result_ref::numeric > 9007199254740991 THEN RETURN 'RESULT_REF_NOT_CANONICAL'; END IF;
  IF p_dispatched_at IS NULL THEN RETURN 'DISPATCH_TIME_REQUIRED'; END IF;
  IF p_dispatched_at > p_decision_at THEN RETURN 'DISPATCH_IN_FUTURE'; END IF;
  SELECT * INTO i FROM booking.intents WHERE id = p_intent;
  IF NOT FOUND THEN RETURN 'INTENT_NOT_FOUND'; END IF;
  SELECT * INTO e FROM booking.provider_evidence WHERE id = p_evidence;
  IF NOT FOUND THEN RETURN 'EVIDENCE_NOT_FOUND'; END IF;
  IF e.intent_id IS DISTINCT FROM p_intent THEN RETURN 'EVIDENCE_OTHER_INTENT'; END IF;
  IF e.kind IS DISTINCT FROM 'hostaway_offline_charges' OR e.source IS DISTINCT FROM 'hostaway_api' OR e.status IS DISTINCT FROM 'listed' THEN
    RETURN 'EVIDENCE_NOT_API_CHARGE_LIST';
  END IF;
  SELECT * INTO r FROM booking.external_operations WHERE id = e.read_operation_id;
  IF NOT FOUND OR r.intent_id IS DISTINCT FROM p_intent OR r.op_type IS DISTINCT FROM 'hostaway.list_offline_charges'
     OR r.retry_class IS DISTINCT FROM 'read' OR r.state IS DISTINCT FROM 'succeeded' THEN
    RETURN 'EVIDENCE_READ_BINDING';
  END IF;
  IF i.hostaway_reservation_id IS NULL OR (p_payload ->> 'reservationId') IS DISTINCT FROM i.hostaway_reservation_id
     OR (r.payload ->> 'reservationId') IS DISTINCT FROM i.hostaway_reservation_id OR e.external_ref IS DISTINCT FROM i.hostaway_reservation_id THEN
    RETURN 'EVIDENCE_RESERVATION_BINDING';
  END IF;
  IF e.observed_at IS DISTINCT FROM r.completed_at THEN RETURN 'EVIDENCE_TIME_NOT_READ_COMPLETION'; END IF;
  IF r.created_at IS NULL OR p_created_at IS NULL OR r.created_at < p_created_at OR r.dispatched_at IS NULL OR r.dispatched_at < p_dispatched_at THEN
    RETURN 'EVIDENCE_READ_BEFORE_SEND';
  END IF;
  IF NOT (e.observed_at > p_dispatched_at) THEN RETURN 'EVIDENCE_NOT_AFTER_DISPATCH'; END IF;
  IF e.observed_at > p_decision_at THEN RETURN 'EVIDENCE_IN_FUTURE'; END IF;
  IF p_mode = 'worker_fresh' AND e.observed_at < p_decision_at - interval '2 minutes' THEN RETURN 'EVIDENCE_STALE'; END IF;
  IF p_mode = 'owner_historical' AND e.observed_at < p_dispatched_at + interval '15 minutes' THEN RETURN 'EVIDENCE_TOO_EARLY_FOR_HISTORICAL'; END IF;
  -- observed: exact key set, every value typed and bound (no NULL can pass: every test is explicit)
  o := e.observed;
  SELECT array_agg(k ORDER BY k) INTO keys FROM jsonb_object_keys(o) k;
  IF keys IS DISTINCT FROM ARRAY['amountMinor','chargeId','currency','executorAccountRef','listingMapId','marker','matchingChargeCount',
       'matchingChargeIds','paymentMethod','paymentProvider','readCount','reservationId','status','title','type'] THEN
    RETURN 'OBSERVED_KEYS';
  END IF;
  marker := 'mvoch1-' || p_intent::text;
  IF jsonb_typeof(o -> 'matchingChargeCount') IS DISTINCT FROM 'number' OR (o ->> 'matchingChargeCount') IS DISTINCT FROM '1' THEN RETURN 'OBSERVED_COUNT'; END IF;
  IF jsonb_typeof(o -> 'matchingChargeIds') IS DISTINCT FROM 'array' OR jsonb_array_length(o -> 'matchingChargeIds') IS DISTINCT FROM 1
     OR jsonb_typeof(o -> 'matchingChargeIds' -> 0) IS DISTINCT FROM 'string' OR (o -> 'matchingChargeIds' ->> 0) IS DISTINCT FROM p_result_ref THEN
    RETURN 'OBSERVED_IDS';
  END IF;
  IF jsonb_typeof(o -> 'chargeId') IS DISTINCT FROM 'string' OR (o ->> 'chargeId') IS DISTINCT FROM p_result_ref THEN RETURN 'OBSERVED_CHARGE_ID'; END IF;
  IF jsonb_typeof(o -> 'reservationId') IS DISTINCT FROM 'string' OR (o ->> 'reservationId') IS DISTINCT FROM i.hostaway_reservation_id THEN RETURN 'OBSERVED_RESERVATION'; END IF;
  IF jsonb_typeof(o -> 'listingMapId') IS DISTINCT FROM 'number' OR (o ->> 'listingMapId') IS DISTINCT FROM i.listing_id::text THEN RETURN 'OBSERVED_LISTING'; END IF;
  IF jsonb_typeof(o -> 'amountMinor') IS DISTINCT FROM 'number' OR (o ->> 'amountMinor') !~ '^[1-9][0-9]{0,15}$'
     OR (o ->> 'amountMinor') IS DISTINCT FROM (p_payload ->> 'amountMinor')
     OR (o ->> 'amountMinor') IS DISTINCT FROM i.captured_minor::text OR (o ->> 'amountMinor') IS DISTINCT FROM booking.plan_charge_minor(i.final_total_minor, i.pay_plan)::text THEN
    RETURN 'OBSERVED_AMOUNT';
  END IF;
  IF jsonb_typeof(o -> 'currency') IS DISTINCT FROM 'string' OR (o ->> 'currency') IS DISTINCT FROM i.currency::text THEN RETURN 'OBSERVED_CURRENCY'; END IF;
  IF (o ->> 'status') IS DISTINCT FROM 'paid' OR jsonb_typeof(o -> 'status') IS DISTINCT FROM 'string' THEN RETURN 'OBSERVED_STATUS'; END IF;
  IF (o ->> 'type') IS DISTINCT FROM 'charge' OR jsonb_typeof(o -> 'type') IS DISTINCT FROM 'string' THEN RETURN 'OBSERVED_TYPE'; END IF;
  IF (o ->> 'paymentProvider') IS DISTINCT FROM 'offline' OR jsonb_typeof(o -> 'paymentProvider') IS DISTINCT FROM 'string' THEN RETURN 'OBSERVED_PROVIDER'; END IF;
  IF jsonb_typeof(o -> 'paymentMethod') IS DISTINCT FROM 'string' OR (o ->> 'paymentMethod') NOT IN ('credit_card', 'other') THEN RETURN 'OBSERVED_METHOD'; END IF;
  IF jsonb_typeof(o -> 'marker') IS DISTINCT FROM 'string' OR (o ->> 'marker') IS DISTINCT FROM marker THEN RETURN 'OBSERVED_MARKER'; END IF;
  IF jsonb_typeof(o -> 'title') IS DISTINCT FROM 'string' OR (o ->> 'title') IS DISTINCT FROM 'maraVilla payment ' || marker THEN RETURN 'OBSERVED_TITLE'; END IF;
  IF jsonb_typeof(o -> 'readCount') IS DISTINCT FROM 'number' OR (o ->> 'readCount') !~ '^[1-9][0-9]{0,2}$' OR (o ->> 'readCount')::integer > 500 THEN
    RETURN 'OBSERVED_READ_COUNT';
  END IF;
  IF jsonb_typeof(o -> 'executorAccountRef') IS DISTINCT FROM 'string' OR (o ->> 'executorAccountRef') !~ '^[A-Za-z0-9._:-]{1,64}$' THEN
    RETURN 'OBSERVED_ACCOUNT_REF_FORMAT';
  END IF;
  RETURN NULL;
END $function$;

-- payment_attempts_guard
CREATE OR REPLACE FUNCTION booking.payment_attempts_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE i booking.intents%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO i FROM booking.intents WHERE id = NEW.intent_id;
    IF i.final_total_minor IS NULL OR NEW.amount_minor <> booking.plan_charge_minor(i.final_total_minor, i.pay_plan) OR NEW.currency <> i.currency THEN
      RAISE EXCEPTION 'payment attempt amount/currency must equal the intent''s confirmed price' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.intent_id <> OLD.intent_id OR NEW.attempt <> OLD.attempt OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.amount_minor <> OLD.amount_minor OR NEW.currency <> OLD.currency OR NEW.created_at <> OLD.created_at
     OR NEW.planned_session_expires_at <> OLD.planned_session_expires_at THEN
    RAISE EXCEPTION 'payment attempt identity and amount are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.checkout_session_id IS NOT NULL AND NEW.checkout_session_id IS DISTINCT FROM OLD.checkout_session_id THEN
    RAISE EXCEPTION 'checkout session id is immutable once recorded' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.payment_intent_id IS NOT NULL AND NEW.payment_intent_id IS DISTINCT FROM OLD.payment_intent_id THEN
    RAISE EXCEPTION 'payment intent id is immutable once recorded' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('completed', 'expired', 'failed', 'not_created') AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'payment attempt % is final', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $function$;

-- guest_notification_facts: three more facts for a deposit booking only (a full-payment envelope is unchanged)
CREATE OR REPLACE FUNCTION booking.guest_notification_facts(p_op uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'booking'
AS $function$
DECLARE o booking.external_operations%ROWTYPE; i booking.intents%ROWTYPE; t text; f jsonb; v_rec uuid; rec booking.external_operations%ROWTYPE;
BEGIN
  SELECT * INTO o FROM booking.external_operations WHERE id = p_op AND op_type = 'guest.notify';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO i FROM booking.intents WHERE id = o.intent_id;
  t := o.payload ->> 'template';
  f := jsonb_build_object('v', 1, 'template', t, 'ref', i.ref, 'checkIn', i.from_date::text, 'checkOut', i.to_date::text,
         'nights', (i.to_date - i.from_date), 'guests', i.guests, 'totalMinor', i.final_total_minor, 'currency', i.currency);
  IF t = 'booking_confirmed' THEN
    v_rec := booking.recording_latest_id(i.id);
    SELECT * INTO rec FROM booking.external_operations WHERE id = v_rec;
    f := f || jsonb_build_object(
      'piId', i.stripe_payment_intent_id,
      'captureLedgerId', (SELECT max(l.id) FROM booking.payment_ledger l WHERE l.intent_id = i.id AND l.entry = 'capture_succeeded'),
      'captureOpId', (SELECT min(c.id::text) FROM booking.external_operations c WHERE c.intent_id = i.id AND c.op_type = 'stripe.capture_payment_intent' AND c.state = 'succeeded'),
      'piEvidenceId', booking.gn_latest_evidence(i.id, 'payment_intent', i.stripe_payment_intent_id),
      'offlineChargeId', i.offline_charge_id, 'recordingOpId', v_rec, 'settledEvidenceId', rec.settled_evidence_id,
      'reservationId', i.hostaway_reservation_id);
    -- 0037 (DEP1): a deposit booking also states what was paid now, the balance and its date (90 days before arrival)
    IF i.pay_plan = 'deposit' THEN
      f := f || jsonb_build_object('paidNowMinor', booking.plan_charge_minor(i.final_total_minor, 'deposit'),
        'balanceMinor', i.final_total_minor - booking.plan_charge_minor(i.final_total_minor, 'deposit'),
        'balanceDueOn', to_char(i.from_date - 90, 'YYYY-MM-DD'));
    END IF;
  ELSE
    f := f || jsonb_build_object(
      'piId', i.stripe_payment_intent_id,
      'piCanceledEvidenceId', (SELECT e.id FROM booking.provider_evidence e WHERE e.intent_id = i.id AND e.kind = 'payment_intent'
                                 AND e.external_ref = i.stripe_payment_intent_id AND e.status = 'canceled'
                               ORDER BY e.observed_at DESC, e.created_at DESC, e.id DESC LIMIT 1),
      'legEvent', (SELECT tr.event_type FROM booking.intent_transitions tr WHERE tr.intent_id = i.id AND tr.version_after = i.version));
    IF t = 'not_completed_not_charged' THEN
      f := f || jsonb_build_object('reservationId', i.hostaway_reservation_id,
        'cancelEvidenceId', booking.gn_latest_evidence(i.id, 'hostaway_reservation', i.hostaway_reservation_id));
    END IF;
  END IF;
  RETURN f;
END $function$;


-- ===== 0038_balance_payments.up.sql (sha256 826b8324db3d16de6a6bc8ffe1ee9553afcfcb65cf2f013f0608a5fdfd2abc18) =====
-- 0038 (DEP1 stage 2, owner decision 2026-12-02): the balance of a deposit booking, charged 90 days before arrival.
--
-- booking.balance_payments        one row per confirmed deposit booking (made by a trigger when the booking is confirmed).
--                                 state: scheduled -> claimed -> paid | failed;  scheduled | failed -> cancelled (booking cancelled);
--                                 failed -> paid (the guest paid through the payment link).
--                                 A charge is attempted at most 3 times (each with the SAME Stripe idempotency key, so Stripe returns the
--                                 first result instead of charging twice). The money facts are written only by the functions below.
-- booking.balance_work(mode, listings)   the runner's work list (read only): charges due today (Mexico City), receipts, failure / reminder
--                                 e-mails, owner alerts, Hostaway recording, payment-link checks. Recipient scope: the 0030 rule.
-- booking.balance_claim / balance_settle / balance_mark / balance_sync_cancellations / balance_link_*   the only writers.
-- EXECUTE: the runtime role. Table: RLS, read for admin / report only.
SET LOCAL lock_timeout = '5s';

CREATE TABLE booking.balance_payments (
  intent_id          uuid PRIMARY KEY REFERENCES booking.intents (id),
  due_on             date NOT NULL,
  amount_minor       bigint NOT NULL CHECK (amount_minor >= 50),
  currency           char(3) NOT NULL CHECK (currency = 'USD'),
  state              text NOT NULL CHECK (state IN ('scheduled', 'claimed', 'paid', 'failed', 'cancelled')),
  attempts           integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  claimed_at         timestamptz,
  worker             text CHECK (worker IS NULL OR worker ~ '^[A-Za-z0-9._:-]{1,80}$'),
  payment_intent_id  text CHECK (payment_intent_id IS NULL OR payment_intent_id ~ '^pi_[A-Za-z0-9_]{1,250}$'),
  charge_ref         text CHECK (charge_ref IS NULL OR charge_ref ~ '^(ch|py)_[A-Za-z0-9]{1,100}$'),
  failure_code       text CHECK (failure_code IS NULL OR booking.is_code(failure_code)),
  failed_at          timestamptz,
  paid_at            timestamptz,
  paid_via           text CHECK (paid_via IS NULL OR paid_via IN ('saved_card', 'link')),
  link_session_id    text CHECK (link_session_id IS NULL OR link_session_id ~ '^cs_(test|live)_[A-Za-z0-9]{1,250}$'),
  link_created_at    timestamptz,
  receipt_sent_at    timestamptz,
  failure_sent_at    timestamptz,
  reminder_sent_at   timestamptz,
  owner_alerted_at   timestamptz,
  hostaway_charge_id text CHECK (hostaway_charge_id IS NULL OR hostaway_charge_id ~ '^[1-9][0-9]{0,15}$'),
  cancelled_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at         timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((state = 'paid') = (paid_at IS NOT NULL)),
  CHECK (state <> 'paid' OR paid_via IS NOT NULL),
  CHECK (state <> 'failed' OR (failed_at IS NOT NULL AND failure_code IS NOT NULL)),
  CHECK ((state = 'claimed') = (claimed_at IS NOT NULL))
);
CREATE INDEX balance_payments_due_idx ON booking.balance_payments (due_on) WHERE state IN ('scheduled', 'claimed');
ALTER TABLE booking.balance_payments ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON booking.balance_payments TO mv_booking_admin, mv_booking_report;
CREATE POLICY admin_ro ON booking.balance_payments FOR SELECT TO mv_booking_admin USING (true);
CREATE POLICY report_ro ON booking.balance_payments FOR SELECT TO mv_booking_report USING (true);

-- the row is made when a deposit booking is confirmed (amount = total - deposit, date = arrival - 90 days)
CREATE FUNCTION booking.balance_schedule() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'booking' AS $$
BEGIN
  IF NEW.state = 'confirmed' AND OLD.state IS DISTINCT FROM 'confirmed' AND NEW.pay_plan = 'deposit' AND NEW.currency = 'USD'
     AND NEW.captured_minor = booking.plan_charge_minor(NEW.final_total_minor, 'deposit') THEN
    INSERT INTO booking.balance_payments (intent_id, due_on, amount_minor, currency, state)
    VALUES (NEW.id, NEW.from_date - 90, NEW.final_total_minor - NEW.captured_minor, 'USD', 'scheduled')
    ON CONFLICT (intent_id) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION booking.balance_schedule() FROM PUBLIC;
CREATE TRIGGER intents_balance_schedule AFTER UPDATE OF state ON booking.intents FOR EACH ROW EXECUTE FUNCTION booking.balance_schedule();

-- a cancelled booking is never charged: scheduled / failed rows of a cancelled booking become cancelled (idempotent)
CREATE FUNCTION booking.balance_sync_cancellations() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'booking' AS $$
DECLARE n integer;
BEGIN
  UPDATE booking.balance_payments b SET state = 'cancelled', cancelled_at = statement_timestamp(), updated_at = statement_timestamp()
   WHERE b.state IN ('scheduled', 'failed')
     AND (EXISTS (SELECT 1 FROM booking.external_cancellations x WHERE x.intent_id = b.intent_id)
          OR EXISTS (SELECT 1 FROM booking.intents i WHERE i.id = b.intent_id AND i.state <> 'confirmed'));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

CREATE FUNCTION booking.balance_work(p_mode text, p_listings integer[]) RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'booking' AS $$
  WITH today AS (SELECT (now() AT TIME ZONE 'America/Mexico_City')::date AS d)
  SELECT jsonb_build_object(
    'intentId', b.intent_id, 'ref', i.ref, 'listingId', i.listing_id, 'from', to_char(i.from_date, 'YYYY-MM-DD'), 'to', to_char(i.to_date, 'YYYY-MM-DD'),
    'dueOn', to_char(b.due_on, 'YYYY-MM-DD'), 'amountMinor', b.amount_minor, 'currency', b.currency, 'totalMinor', i.final_total_minor,
    'depositMinor', i.captured_minor, 'state', b.state, 'attempts', b.attempts, 'depositPi', i.stripe_payment_intent_id,
    'reservationId', i.hostaway_reservation_id, 'paidVia', b.paid_via, 'paymentIntentId', b.payment_intent_id, 'linkSessionId', b.link_session_id,
    'email', g.email, 'firstName', g.first_name, 'recipientOk', coalesce(booking.gn_recipient_in_scope(g.email), false),
    'chargeDue', b.state = 'scheduled' AND b.due_on <= t.d
                 OR (b.state = 'claimed' AND b.claimed_at < statement_timestamp() - interval '15 minutes' AND b.attempts < 3),
    'receiptDue', b.state = 'paid' AND b.receipt_sent_at IS NULL,
    'hostawayDue', b.state = 'paid' AND b.hostaway_charge_id IS NULL AND i.hostaway_reservation_id IS NOT NULL,
    'failureDue', b.state = 'failed' AND b.failure_sent_at IS NULL,
    'reminderDue', b.state = 'failed' AND b.failure_sent_at IS NOT NULL AND b.reminder_sent_at IS NULL AND b.failure_sent_at <= statement_timestamp() - interval '3 days',
    'ownerDue', b.state = 'failed' AND b.owner_alerted_at IS NULL
                AND (b.failure_sent_at <= statement_timestamp() - interval '7 days' OR b.attempts >= 3 OR NOT coalesce(booking.gn_recipient_in_scope(g.email), false)),
    'linkCheckDue', b.state = 'failed' AND b.link_session_id IS NOT NULL)
  FROM booking.balance_payments b
  JOIN booking.intents i ON i.id = b.intent_id
  CROSS JOIN today t
  LEFT JOIN booking.intent_guests g ON g.intent_id = b.intent_id
  WHERE i.environment = p_mode AND i.listing_id = ANY (p_listings) AND (SELECT environment FROM booking.instance) = p_mode
    AND b.state IN ('scheduled', 'claimed', 'paid', 'failed')
    AND NOT (b.state = 'paid' AND b.receipt_sent_at IS NOT NULL AND (b.hostaway_charge_id IS NOT NULL OR i.hostaway_reservation_id IS NULL))
    AND NOT (b.state = 'scheduled' AND b.due_on > t.d)
  ORDER BY b.due_on, b.intent_id
  LIMIT 50
$$;

-- claim one due charge: exclusive for 15 minutes, at most 3 attempts in all; never for a cancelled booking
CREATE FUNCTION booking.balance_claim(p_intent uuid, p_worker text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'booking' AS $$
DECLARE b booking.balance_payments%ROWTYPE; i booking.intents%ROWTYPE;
BEGIN
  IF p_worker IS NULL OR p_worker !~ '^[A-Za-z0-9._:-]{1,80}$' THEN RETURN jsonb_build_object('status', 'refused', 'code', 'WORKER_INVALID'); END IF;
  PERFORM booking.balance_sync_cancellations();
  SELECT * INTO b FROM booking.balance_payments WHERE intent_id = p_intent FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'refused', 'code', 'NOT_FOUND'); END IF;
  SELECT * INTO i FROM booking.intents WHERE id = p_intent;
  IF b.state = 'paid' OR b.state = 'cancelled' OR b.state = 'failed' THEN RETURN jsonb_build_object('status', 'done', 'state', b.state); END IF;
  IF i.state <> 'confirmed' OR (SELECT environment FROM booking.instance) IS DISTINCT FROM i.environment THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'NOT_CONFIRMED');
  END IF;
  IF b.state = 'scheduled' AND b.due_on > (now() AT TIME ZONE 'America/Mexico_City')::date THEN RETURN jsonb_build_object('status', 'refused', 'code', 'NOT_DUE'); END IF;
  IF b.state = 'claimed' AND b.claimed_at >= statement_timestamp() - interval '15 minutes' THEN RETURN jsonb_build_object('status', 'busy'); END IF;
  IF b.attempts >= 3 THEN
    UPDATE booking.balance_payments SET state = 'failed', failure_code = 'ATTEMPTS_EXHAUSTED', failed_at = statement_timestamp(), claimed_at = NULL,
      updated_at = statement_timestamp() WHERE intent_id = p_intent;
    RETURN jsonb_build_object('status', 'done', 'state', 'failed');
  END IF;
  UPDATE booking.balance_payments SET state = 'claimed', attempts = b.attempts + 1, claimed_at = statement_timestamp(), worker = p_worker,
    updated_at = statement_timestamp() WHERE intent_id = p_intent;
  RETURN jsonb_build_object('status', 'claimed', 'attempt', b.attempts + 1, 'amountMinor', b.amount_minor, 'currency', b.currency,
    'depositPi', i.stripe_payment_intent_id, 'idempotencyKey', 'bal:' || p_intent::text || ':1');
END $$;

-- the outcome of a claimed charge: 'paid' (Stripe says succeeded, for exactly this amount) | 'failed' (a definite refusal) |
-- 'unknown' (no answer: the claim stays and lapses; the next attempt reuses the same idempotency key)
CREATE FUNCTION booking.balance_settle(p_intent uuid, p_worker text, p_outcome text, p_pi text, p_charge text, p_amount bigint, p_code text)
  RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'booking' AS $$
DECLARE b booking.balance_payments%ROWTYPE;
BEGIN
  SELECT * INTO b FROM booking.balance_payments WHERE intent_id = p_intent FOR UPDATE;
  IF NOT FOUND OR b.state <> 'claimed' OR b.worker IS DISTINCT FROM p_worker THEN RETURN 'NOT_CLAIMED'; END IF;
  IF p_outcome = 'paid' THEN
    IF p_amount IS DISTINCT FROM b.amount_minor OR p_pi IS NULL OR p_pi !~ '^pi_' THEN RETURN 'AMOUNT_OR_PI_INVALID'; END IF;
    UPDATE booking.balance_payments SET state = 'paid', paid_at = statement_timestamp(), paid_via = 'saved_card', payment_intent_id = p_pi,
      charge_ref = p_charge, claimed_at = NULL, updated_at = statement_timestamp() WHERE intent_id = p_intent;
    RETURN 'PAID';
  ELSIF p_outcome = 'failed' THEN
    UPDATE booking.balance_payments SET state = 'failed', failed_at = statement_timestamp(),
      failure_code = CASE WHEN booking.is_code(p_code) THEN p_code ELSE 'CHARGE_REFUSED' END,
      payment_intent_id = coalesce(CASE WHEN p_pi ~ '^pi_[A-Za-z0-9_]{1,250}$' THEN p_pi END, b.payment_intent_id),
      claimed_at = NULL, updated_at = statement_timestamp() WHERE intent_id = p_intent;
    RETURN 'FAILED';
  END IF;
  RETURN 'UNKNOWN_KEPT';
END $$;

-- one-time marks: receipt / failure / reminder / owner e-mails, the Hostaway record, the payment-link session
CREATE FUNCTION booking.balance_mark(p_intent uuid, p_what text, p_ref text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'booking' AS $$
DECLARE n integer;
BEGIN
  IF p_what = 'receipt' THEN
    UPDATE booking.balance_payments SET receipt_sent_at = statement_timestamp(), updated_at = statement_timestamp() WHERE intent_id = p_intent AND state = 'paid' AND receipt_sent_at IS NULL;
  ELSIF p_what = 'failure' THEN
    UPDATE booking.balance_payments SET failure_sent_at = statement_timestamp(), updated_at = statement_timestamp() WHERE intent_id = p_intent AND state = 'failed' AND failure_sent_at IS NULL;
  ELSIF p_what = 'reminder' THEN
    UPDATE booking.balance_payments SET reminder_sent_at = statement_timestamp(), updated_at = statement_timestamp() WHERE intent_id = p_intent AND state = 'failed' AND reminder_sent_at IS NULL;
  ELSIF p_what = 'owner' THEN
    UPDATE booking.balance_payments SET owner_alerted_at = statement_timestamp(), updated_at = statement_timestamp() WHERE intent_id = p_intent AND state = 'failed' AND owner_alerted_at IS NULL;
  ELSIF p_what = 'hostaway' THEN
    IF p_ref IS NULL OR p_ref !~ '^[1-9][0-9]{0,15}$' THEN RETURN false; END IF;
    UPDATE booking.balance_payments SET hostaway_charge_id = p_ref, updated_at = statement_timestamp() WHERE intent_id = p_intent AND state = 'paid' AND hostaway_charge_id IS NULL;
  ELSE RETURN false;
  END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

-- the payment link (Manage booking): which booking may pay its balance now, by booking ref + the e-mail used at checkout
CREATE FUNCTION booking.balance_link_lookup(p_ref text, p_email text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'booking' AS $$
  SELECT jsonb_build_object('intentId', b.intent_id, 'amountMinor', b.amount_minor, 'currency', b.currency, 'state', b.state,
    'dueOn', to_char(b.due_on, 'YYYY-MM-DD'), 'depositPi', i.stripe_payment_intent_id, 'linkSessionId', b.link_session_id, 'ref', i.ref)
  FROM booking.balance_payments b JOIN booking.intents i ON i.id = b.intent_id JOIN booking.intent_guests g ON g.intent_id = b.intent_id
  WHERE i.ref = p_ref AND lower(g.email) = lower(trim(p_email)) AND i.environment = (SELECT environment FROM booking.instance)
$$;
CREATE FUNCTION booking.balance_link_record(p_intent uuid, p_session text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'booking' AS $$
DECLARE n integer;
BEGIN
  IF p_session IS NULL OR p_session !~ '^cs_(test|live)_[A-Za-z0-9]{1,250}$' THEN RETURN false; END IF;
  UPDATE booking.balance_payments SET link_session_id = p_session, link_created_at = statement_timestamp(), updated_at = statement_timestamp()
   WHERE intent_id = p_intent AND state = 'failed';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;
-- the runner saw the link session paid (Stripe: complete + paid, exactly this amount)
CREATE FUNCTION booking.balance_link_paid(p_intent uuid, p_session text, p_pi text, p_amount bigint) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'booking' AS $$
DECLARE n integer;
BEGIN
  UPDATE booking.balance_payments SET state = 'paid', paid_at = statement_timestamp(), paid_via = 'link',
    payment_intent_id = CASE WHEN p_pi ~ '^pi_[A-Za-z0-9_]{1,250}$' THEN p_pi ELSE payment_intent_id END, updated_at = statement_timestamp()
   WHERE intent_id = p_intent AND state = 'failed' AND link_session_id = p_session AND amount_minor = p_amount;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

REVOKE ALL ON FUNCTION booking.balance_sync_cancellations(), booking.balance_work(text, integer[]), booking.balance_claim(uuid, text),
  booking.balance_settle(uuid, text, text, text, text, bigint, text), booking.balance_mark(uuid, text, text), booking.balance_link_lookup(text, text),
  booking.balance_link_record(uuid, text), booking.balance_link_paid(uuid, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.balance_sync_cancellations(), booking.balance_work(text, integer[]), booking.balance_claim(uuid, text),
  booking.balance_settle(uuid, text, text, text, text, bigint, text), booking.balance_mark(uuid, text, text), booking.balance_link_lookup(text, text),
  booking.balance_link_record(uuid, text), booking.balance_link_paid(uuid, text, text, bigint) TO mv_booking_app;

COMMIT;
SELECT (SELECT environment FROM booking.instance) AS env, to_regclass('booking.balance_payments') IS NOT NULL AS balance_table,
  to_regprocedure('booking.plan_charge_minor(bigint,text)') IS NOT NULL AS plan_fn,
  (SELECT count(*) FROM booking.intents WHERE pay_plan <> 'full') AS deposit_intents;
