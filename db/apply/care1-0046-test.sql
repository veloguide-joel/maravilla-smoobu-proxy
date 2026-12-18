-- CARE1 apply packet: 0046 (property-care requests) on the TEST database, one transaction.
-- Refuses unless: marker test; host_interest (0032) present; 0046 not yet present.
BEGIN;
DO $$ BEGIN
  IF (SELECT environment FROM booking.instance) IS DISTINCT FROM 'test' THEN RAISE EXCEPTION 'NOT_TEST'; END IF;
  IF to_regclass('booking.host_interest') IS NULL THEN RAISE EXCEPTION 'PRECONDITION: 0032 missing'; END IF;
  IF to_regclass('booking.care_request') IS NOT NULL THEN RAISE EXCEPTION 'ALREADY_APPLIED'; END IF;
END $$;

-- ===== 0046_care_request.up.sql (sha256 e6f1f8a641b90f86418ae9a7c58640260c44cd7dc9ea4c7f84164508654c275c) =====
SET LOCAL lock_timeout = '10s';
-- 0046 (CARE1, owner request 2026-12-18): property-care requests from the guest site's CasaSure page ("For Owners" > Property care).
--
-- Same shape as 0032 (host interest): one new table and two functions; nothing existing is touched. The web runtime (mv_booking_app) can
-- ONLY add a row and mark its own notice as sent, through the SECURITY DEFINER functions below; it cannot read, change or delete
-- requests. The admin and report roles get SELECT. Every length and value is checked here as well as in the API.
CREATE TABLE booking.care_request (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at     timestamptz NOT NULL DEFAULT statement_timestamp(),
  kind           text NOT NULL CHECK (kind IN ('care', 'verify', 'inspect')),
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email          text NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  phone          text CHECK (phone IS NULL OR length(phone) BETWEEN 4 AND 40),
  lang           text NOT NULL CHECK (lang IN ('en', 'es')),
  address        text CHECK (address IS NULL OR length(address) BETWEEN 1 AND 200),
  property_type  text CHECK (property_type IS NULL OR property_type IN ('condo', 'house', 'villa', 'other')),
  bedrooms       text CHECK (bedrooms IS NULL OR bedrooms IN ('studio', '1', '2', '3', '4+')),
  rented         text CHECK (rented IS NULL OR rented IN ('airbnb', 'micasadirect', 'planning', 'no')),
  presence       text CHECK (presence IS NULL OR presence IN ('rarely', 'part', 'most')),
  services       text[] NOT NULL DEFAULT '{}' CHECK (cardinality(services) <= 6
                   AND services <@ ARRAY['response', 'inspections', 'cleaning', 'bills', 'repairs', 'advice']::text[]),
  notes          text CHECK (notes IS NULL OR length(notes) BETWEEN 1 AND 1500),
  notified_at    timestamptz
);
ALTER TABLE booking.care_request ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON booking.care_request FROM PUBLIC;
GRANT SELECT ON booking.care_request TO mv_booking_admin, mv_booking_report;

CREATE FUNCTION booking.care_request_add(p_kind text, p_name text, p_email text, p_phone text, p_lang text, p_address text, p_type text,
  p_bedrooms text, p_rented text, p_presence text, p_services text[], p_notes text) RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
  INSERT INTO booking.care_request (kind, name, email, phone, lang, address, property_type, bedrooms, rented, presence, services, notes)
  VALUES (p_kind, p_name, p_email, p_phone, p_lang, p_address, p_type, p_bedrooms, p_rented, p_presence, coalesce(p_services, '{}'), p_notes) RETURNING id
$$;
CREATE FUNCTION booking.care_request_notified(p_id uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
  WITH u AS (UPDATE booking.care_request SET notified_at = statement_timestamp() WHERE id = p_id AND notified_at IS NULL RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM u)
$$;
REVOKE ALL ON FUNCTION booking.care_request_add(text, text, text, text, text, text, text, text, text, text, text[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION booking.care_request_notified(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.care_request_add(text, text, text, text, text, text, text, text, text, text, text[], text) TO mv_booking_app;
GRANT EXECUTE ON FUNCTION booking.care_request_notified(uuid) TO mv_booking_app;

COMMIT;
