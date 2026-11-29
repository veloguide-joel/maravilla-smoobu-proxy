-- 0035 (XC2, owner decision 2026-11-29): after a cancellation is recorded, the guest is told; when the refund made in Stripe is seen,
-- it is recorded and the guest is told the amount.
--
-- What is added (nothing existing is altered):
--   booking.cancellation_notices          one row per booking per kind ('cancelled' | 'refunded'): the claim / sent / held record of that e-mail.
--   booking.cancellation_followups(...)   the runner's work list: recently recorded cancellations, their refund disposition, which e-mails are due.
--   booking.record_detected_refund(...)   records a refund the runner READ from Stripe, through the reviewed 0027 function
--                                         booking.admin_attest_external_refund (every 0027 rule applies; a refund is never reduced).
--                                         Amount 0 writes nothing: "no refund" is never inferred, the disposition stays 'pending'.
--   booking.cancellation_notice_claim(...) / booking.cancellation_notice_done(...)   at most one e-mail per booking per kind: a claim is
--                                         exclusive for 15 minutes, at most 5 attempts, then held. The recipient must pass the same
--                                         scope rule as confirmations (0030: TEST = *.invalid or the Resend sink only; LIVE = real addresses).
--   booking.external_refund_public(uuid)  the guest view of the refunded amount (Manage booking).
-- LIVE only: cancellations recorded BEFORE this migration get held rows, so no e-mail is ever sent for a past cancellation.
-- EXECUTE: the runtime role. Table: RLS, read for admin / report only.
SET LOCAL lock_timeout = '5s';

CREATE TABLE booking.cancellation_notices (
  id             uuid PRIMARY KEY,
  intent_id      uuid NOT NULL REFERENCES booking.intents (id),
  kind           text NOT NULL CHECK (kind IN ('cancelled', 'refunded')),
  state          text NOT NULL CHECK (state IN ('claimed', 'sent', 'held')),
  refunded_minor bigint CHECK (refunded_minor IS NULL OR refunded_minor > 0),
  attempts       integer NOT NULL CHECK (attempts BETWEEN 0 AND 5),
  claimed_at     timestamptz,
  worker         text CHECK (worker IS NULL OR worker ~ '^[A-Za-z0-9._:-]{1,80}$'),
  sent_at        timestamptz,
  provider_ref   text CHECK (provider_ref IS NULL OR provider_ref ~ '^[A-Za-z0-9._:/#-]{1,120}$'),
  hold_code      text CHECK (hold_code IS NULL OR booking.is_code(hold_code)),
  created_at     timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (intent_id, kind),
  CHECK ((state = 'held') = (hold_code IS NOT NULL)),
  CHECK ((state = 'sent') = (sent_at IS NOT NULL))
);
ALTER TABLE booking.cancellation_notices ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON booking.cancellation_notices TO mv_booking_admin, mv_booking_report;
CREATE POLICY admin_ro ON booking.cancellation_notices FOR SELECT TO mv_booking_admin USING (true);
CREATE POLICY report_ro ON booking.cancellation_notices FOR SELECT TO mv_booking_report USING (true);

INSERT INTO booking.cancellation_notices (id, intent_id, kind, state, attempts, hold_code)
SELECT gen_random_uuid(), x.intent_id, k.kind, 'held', 0, 'PREDATES_NOTICES'
  FROM booking.external_cancellations x CROSS JOIN (VALUES ('cancelled'), ('refunded')) AS k (kind)
 WHERE (SELECT count(*) = 1 AND min(environment) = 'live' FROM booking.instance);

CREATE FUNCTION booking.cancellation_followups(p_environment text, p_listings integer[], p_not_before timestamptz)
RETURNS TABLE (intent_id uuid, payment_intent_id text, reservation_id text, refund_status text, cancel_notice_due boolean, refund_notice_due boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
  SELECT i.id, i.stripe_payment_intent_id, x.hostaway_reservation_id, f.refund_status,
         NOT EXISTS (SELECT 1 FROM booking.cancellation_notices n WHERE n.intent_id = i.id AND n.kind = 'cancelled' AND n.state IN ('sent', 'held')),
         f.refund_status IN ('partial', 'full')
           AND NOT EXISTS (SELECT 1 FROM booking.cancellation_notices n WHERE n.intent_id = i.id AND n.kind = 'refunded' AND n.state IN ('sent', 'held'))
    FROM booking.external_cancellations x
    JOIN booking.intents i ON i.id = x.intent_id
    JOIN LATERAL (SELECT a.refund_status FROM booking.external_refund_attestations a WHERE a.cancellation_id = x.id ORDER BY a.seq DESC LIMIT 1) f ON true
   WHERE i.environment = p_environment AND i.listing_id = ANY (p_listings) AND i.created_at >= p_not_before
     AND x.recorded_at >= statement_timestamp() - interval '60 days'
   ORDER BY x.recorded_at, i.id
   LIMIT 200
$$;

CREATE FUNCTION booking.record_detected_refund(p_intent uuid, p_refunded_minor bigint, p_provider_ref text, p_worker text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
DECLARE x booking.external_cancellations%ROWTYPE; last booking.external_refund_attestations%ROWTYPE; st text; msg text;
BEGIN
  IF p_intent IS NULL OR p_refunded_minor IS NULL OR p_refunded_minor < 0 OR p_provider_ref IS NULL OR p_provider_ref !~ '^(ch|py)_[A-Za-z0-9]{1,100}$'
     OR p_worker IS NULL OR p_worker !~ '^[A-Za-z0-9._:-]{1,80}$' THEN
    RAISE EXCEPTION 'XR_ARGUMENT_INVALID' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO x FROM booking.external_cancellations WHERE intent_id = p_intent;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'refused', 'code', 'NOT_CANCELLED'); END IF;
  IF p_refunded_minor = 0 THEN RETURN jsonb_build_object('status', 'none_yet'); END IF;
  SELECT * INTO last FROM booking.external_refund_attestations WHERE cancellation_id = x.id ORDER BY seq DESC LIMIT 1;
  IF last.refund_status IN ('partial', 'full') AND last.refunded_minor >= p_refunded_minor THEN
    RETURN jsonb_build_object('status', 'already', 'refundStatus', last.refund_status, 'refundedMinor', last.refunded_minor);
  END IF;
  IF p_refunded_minor > x.captured_minor THEN RETURN jsonb_build_object('status', 'refused', 'code', 'REFUND_EXCEEDS_CAPTURED'); END IF;
  st := CASE WHEN p_refunded_minor = x.captured_minor THEN 'full' ELSE 'partial' END;
  BEGIN
    PERFORM booking.admin_attest_external_refund(x.id, st, p_refunded_minor, p_provider_ref, 'system', 'runner-detected:stripe-api',
                                                 'auto-xr-' || p_intent::text || ':' || p_refunded_minor::text);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS msg = MESSAGE_TEXT;
    RETURN jsonb_build_object('status', 'refused', 'code', coalesce(substring(msg from '^[A-Z][A-Z0-9_]{2,63}'), 'RECORD_REFUSED'));
  END;
  RETURN jsonb_build_object('status', 'recorded', 'refundStatus', st, 'refundedMinor', p_refunded_minor);
END $$;

CREATE FUNCTION booking.cancellation_notice_claim(p_intent uuid, p_kind text, p_worker text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
DECLARE i booking.intents%ROWTYPE; x booking.external_cancellations%ROWTYPE; f booking.external_refund_attestations%ROWTYPE;
        n booking.cancellation_notices%ROWTYPE; g booking.intent_guests%ROWTYPE; has_n boolean; has_g boolean; nid uuid; amt bigint := NULL;
BEGIN
  IF p_intent IS NULL OR p_kind IS NULL OR p_kind NOT IN ('cancelled', 'refunded') OR p_worker IS NULL OR p_worker !~ '^[A-Za-z0-9._:-]{1,80}$' THEN
    RAISE EXCEPTION 'XN_ARGUMENT_INVALID' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO i FROM booking.intents WHERE id = p_intent FOR UPDATE;                       -- serialises claims per booking
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'refused', 'code', 'INTENT_NOT_FOUND'); END IF;
  SELECT * INTO x FROM booking.external_cancellations WHERE intent_id = p_intent;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'refused', 'code', 'NOT_CANCELLED'); END IF;
  IF p_kind = 'refunded' THEN
    SELECT * INTO f FROM booking.external_refund_attestations WHERE cancellation_id = x.id ORDER BY seq DESC LIMIT 1;
    IF f.refund_status IS NULL OR f.refund_status NOT IN ('partial', 'full') THEN RETURN jsonb_build_object('status', 'refused', 'code', 'NO_REFUND'); END IF;
    amt := f.refunded_minor;
  END IF;
  SELECT * INTO n FROM booking.cancellation_notices WHERE intent_id = p_intent AND kind = p_kind FOR UPDATE;
  has_n := FOUND;
  IF has_n THEN
    IF n.state IN ('sent', 'held') THEN RETURN jsonb_build_object('status', 'done', 'state', n.state); END IF;
    IF n.claimed_at > clock_timestamp() - interval '15 minutes' THEN RETURN jsonb_build_object('status', 'busy'); END IF;
    IF n.attempts >= 5 THEN
      UPDATE booking.cancellation_notices SET state = 'held', hold_code = 'ATTEMPTS_EXHAUSTED' WHERE id = n.id;
      RETURN jsonb_build_object('status', 'held', 'code', 'ATTEMPTS_EXHAUSTED');
    END IF;
  END IF;
  SELECT * INTO g FROM booking.intent_guests WHERE intent_id = p_intent;
  has_g := FOUND;
  IF NOT has_g OR NOT booking.gn_recipient_in_scope(g.email) THEN
    IF has_n THEN UPDATE booking.cancellation_notices SET state = 'held', hold_code = 'RECIPIENT_OUT_OF_SCOPE' WHERE id = n.id;
    ELSE INSERT INTO booking.cancellation_notices (id, intent_id, kind, state, attempts, hold_code)
         VALUES (gen_random_uuid(), p_intent, p_kind, 'held', 0, 'RECIPIENT_OUT_OF_SCOPE');
    END IF;
    RETURN jsonb_build_object('status', 'held', 'code', 'RECIPIENT_OUT_OF_SCOPE');
  END IF;
  IF has_n THEN
    nid := n.id;
    UPDATE booking.cancellation_notices SET attempts = attempts + 1, claimed_at = clock_timestamp(), worker = p_worker, refunded_minor = amt WHERE id = nid;
  ELSE
    nid := gen_random_uuid();
    INSERT INTO booking.cancellation_notices (id, intent_id, kind, state, refunded_minor, attempts, claimed_at, worker)
    VALUES (nid, p_intent, p_kind, 'claimed', amt, 1, clock_timestamp(), p_worker);
  END IF;
  RETURN jsonb_build_object('status', 'claimed', 'id', nid, 'email', g.email, 'firstName', g.first_name, 'ref', i.ref,
                            'from', i.from_date::text, 'to', i.to_date::text, 'listingId', i.listing_id, 'refundedMinor', amt, 'currency', x.currency::text);
END $$;

CREATE FUNCTION booking.cancellation_notice_done(p_id uuid, p_worker text, p_provider_ref text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
DECLARE c integer;
BEGIN
  UPDATE booking.cancellation_notices SET state = 'sent', sent_at = clock_timestamp(), provider_ref = p_provider_ref
   WHERE id = p_id AND state = 'claimed' AND worker = p_worker;
  GET DIAGNOSTICS c = ROW_COUNT;
  RETURN c = 1;
END $$;

CREATE FUNCTION booking.external_refund_public(p_intent uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
  SELECT (SELECT jsonb_build_object('refundedMinor', a.refunded_minor, 'currency', a.currency::text)
            FROM booking.external_refund_attestations a
           WHERE a.cancellation_id = x.id ORDER BY a.seq DESC LIMIT 1)
    FROM booking.external_cancellations x
   WHERE x.intent_id = p_intent
     AND (SELECT a.refund_status FROM booking.external_refund_attestations a WHERE a.cancellation_id = x.id ORDER BY a.seq DESC LIMIT 1) IN ('partial', 'full')
$$;

REVOKE ALL ON FUNCTION booking.cancellation_followups(text, integer[], timestamptz), booking.record_detected_refund(uuid, bigint, text, text),
  booking.cancellation_notice_claim(uuid, text, text), booking.cancellation_notice_done(uuid, text, text), booking.external_refund_public(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.cancellation_followups(text, integer[], timestamptz), booking.record_detected_refund(uuid, bigint, text, text),
  booking.cancellation_notice_claim(uuid, text, text), booking.cancellation_notice_done(uuid, text, text), booking.external_refund_public(uuid) TO mv_booking_app;
