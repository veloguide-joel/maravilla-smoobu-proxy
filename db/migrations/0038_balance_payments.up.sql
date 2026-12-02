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
