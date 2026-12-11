-- OKFIX apply packet: 0044 (owner alert e-mails + the recording worker's own re-check) on the LIVE database, one transaction.
-- Refuses unless: marker live; 0043 present; 0044 not yet present.
BEGIN;
DO $$ BEGIN
  IF (SELECT environment FROM booking.instance) IS DISTINCT FROM 'live' THEN RAISE EXCEPTION 'NOT_LIVE'; END IF;
  IF to_regclass('booking.site_events') IS NULL THEN RAISE EXCEPTION 'NO_0043'; END IF;
  IF to_regclass('booking.owner_alerts') IS NOT NULL THEN RAISE EXCEPTION 'ALREADY_APPLIED'; END IF;
END $$;

-- ===== 0044_okfix_alerts_auto_resolve.up.sql (sha256 e99987cd0957e4ef84cb9a7bcc8355a37c2f5fd20a1082e37304635629c865c3) =====
-- 0044 (OKFIX2 + OKFIX3, owner request 2026-12-11): when a booking stops for a person to check (an open reconciliation case), the pipeline e-mails the
-- owners at info@ ONCE per case. Until now the only signal was GitHub's "workflow run failed" e-mail to the GitHub account.
--   booking.owner_alerts            one row per case that has been e-mailed (case id, provider message id, time).
--   booking.owner_alerts_due(int)   open cases of the last 30 days with no alert yet: case id, kind, booking ref, home, dates.
--   booking.owner_alert_sent(...)   records the e-mail (first write wins; true when this call recorded it).
-- Cases already open when this migration runs are recorded as 'preexisting' (no e-mail for the past). EXECUTE: the runtime role.
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF to_regclass('booking.reconciliation_cases') IS NULL THEN RAISE EXCEPTION 'MIGRATION_0044_PRECONDITION: reconciliation_cases missing'; END IF;
END $$;

CREATE TABLE booking.owner_alerts (
  case_id     uuid PRIMARY KEY REFERENCES booking.reconciliation_cases (id),
  provider_id text NOT NULL CHECK (provider_id ~ '^[A-Za-z0-9-]{1,100}$'),
  sent_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE booking.owner_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON booking.owner_alerts FROM PUBLIC;
GRANT SELECT ON booking.owner_alerts TO mv_booking_admin, mv_booking_report;
CREATE POLICY owner_alerts_read ON booking.owner_alerts FOR SELECT TO mv_booking_admin, mv_booking_report USING (true);

INSERT INTO booking.owner_alerts (case_id, provider_id) SELECT id, 'preexisting' FROM booking.reconciliation_cases WHERE status = 'open';

CREATE FUNCTION booking.owner_alerts_due(p_limit integer)
RETURNS TABLE (case_id uuid, kind text, ref text, listing_id integer, from_date date, to_date date, opened_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
  SELECT c.id, c.kind, i.ref, i.listing_id, i.from_date, i.to_date, c.opened_at
    FROM booking.reconciliation_cases c JOIN booking.intents i ON i.id = c.intent_id
   WHERE c.status = 'open' AND c.opened_at > now() - interval '30 days'
     AND NOT EXISTS (SELECT 1 FROM booking.owner_alerts a WHERE a.case_id = c.id)
   ORDER BY c.opened_at LIMIT least(greatest(p_limit, 1), 10)
$$;

CREATE FUNCTION booking.owner_alert_sent(p_case uuid, p_provider text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
DECLARE n integer;
BEGIN
  INSERT INTO booking.owner_alerts (case_id, provider_id) VALUES (p_case, p_provider) ON CONFLICT (case_id) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

CREATE FUNCTION booking.recording_auto_resolve(p_op uuid, p_evidence uuid, p_worker text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
DECLARE o booking.external_operations%ROWTYPE; e booking.provider_evidence%ROWTYPE; res_id uuid := gen_random_uuid(); ref text; r text; t timestamptz;
BEGIN
  IF p_worker IS NULL OR p_worker !~ '^[A-Za-z0-9._:-]{1,80}$' THEN RAISE EXCEPTION 'AUTO_RESOLVE_WORKER_INVALID' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO o FROM booking.external_operations WHERE id = p_op FOR UPDATE;
  IF NOT FOUND OR o.op_type <> 'hostaway.record_offline_charge' OR o.state <> 'outcome_unknown'
     OR o.error_code NOT IN ('REPLY_REPLY_CHARGE_ID_INVALID', 'REPLY_REPLY_RESULT_NOT_OBJECT') THEN
    RAISE EXCEPTION 'AUTO_RESOLVE_NOT_ELIGIBLE' USING ERRCODE = 'check_violation';
  END IF;
  IF booking.recording_latest_id(o.intent_id) IS DISTINCT FROM o.id THEN RAISE EXCEPTION 'AUTO_RESOLVE_NOT_LATEST' USING ERRCODE = 'check_violation'; END IF;
  IF booking.recording_active_hold_id(o.id) IS NOT NULL THEN RAISE EXCEPTION 'AUTO_RESOLVE_HOLD_ACTIVE' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO e FROM booking.provider_evidence WHERE id = p_evidence;
  IF NOT FOUND OR e.intent_id IS DISTINCT FROM o.intent_id THEN RAISE EXCEPTION 'AUTO_RESOLVE_EVIDENCE' USING ERRCODE = 'check_violation'; END IF;
  ref := e.observed ->> 'chargeId';
  t := clock_timestamp();
  r := booking.recording_proof_refusal(o.intent_id, o.payload, ref, o.dispatched_at, o.created_at, p_evidence, 'owner_historical', t);
  IF r IS NOT NULL THEN RAISE EXCEPTION 'AUTO_RESOLVE_PROOF_REFUSED: %', r USING ERRCODE = 'check_violation'; END IF;
  r := booking.recording_conflict_refusal(o.intent_id, o.dispatched_at, ref, p_evidence);
  IF r IS NOT NULL THEN RAISE EXCEPTION 'AUTO_RESOLVE_CONFLICT: %', r USING ERRCODE = 'check_violation'; END IF;
  -- as booking.admin_resolve_operation(…, 'succeeded', …) for a recording
  INSERT INTO booking.reconciliation_resolutions (id, intent_id, decision, operation_id, evidence_ids, result_ref, resolver, justification_code, resolver_session_user, decided_at)
  VALUES (res_id, o.intent_id, 'operation_succeeded', o.id, ARRAY[p_evidence], ref, 'recording-worker:' || p_worker, 'AUTO_CHARGE_FOUND', session_user, t);
  UPDATE booking.external_operations SET state = 'succeeded', result_ref = ref, completed_at = t, resolution_id = res_id,
         lease_worker_id = NULL, lease_until = NULL, updated_at = t WHERE id = o.id;
  UPDATE booking.reconciliation_cases SET status = 'resolved', resolution = 'recorded', resolved_by = 'recording-worker:' || p_worker, resolved_at = t
   WHERE intent_id = o.intent_id AND opened_by = 'op:' || o.id::text AND status = 'open';
  RETURN booking.link_recording_evidence(o.id, p_evidence);
END $$;

REVOKE ALL ON FUNCTION booking.recording_auto_resolve(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.recording_auto_resolve(uuid, uuid, text) TO mv_booking_app;

REVOKE ALL ON FUNCTION booking.owner_alerts_due(integer), booking.owner_alert_sent(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.owner_alerts_due(integer), booking.owner_alert_sent(uuid, text) TO mv_booking_app;

COMMIT;
SELECT (SELECT environment FROM booking.instance) || ' alerts=' || (to_regclass('booking.owner_alerts') IS NOT NULL)::text
  || ' preexisting=' || (SELECT count(*) FROM booking.owner_alerts)::text
  || ' auto=' || has_function_privilege('mv_booking_app', 'booking.recording_auto_resolve(uuid,uuid,text)', 'EXECUTE')::text AS r;
