-- 0032 (HS3, owner decision 2026-11-28): the interest list for vacation-rental owners ("List your property" page).
--
-- One new table and two functions; nothing existing is touched. The web runtime (mv_booking_app) can ONLY add a row and mark its own
-- notice as sent, through the two SECURITY DEFINER functions below: it cannot read, change or delete sign-ups. The owner reads the list
-- in the database dashboard; the admin and report roles get SELECT. Sign-ups are contact requests from the public: every length and
-- shape is checked here as well as in the API, and nothing in this table is used by the booking, payment or notification pipeline.
SET LOCAL lock_timeout = '5s';
CREATE TABLE booking.host_interest (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at        timestamptz NOT NULL DEFAULT statement_timestamp(),
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email             text NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  property_location text CHECK (property_location IS NULL OR length(property_location) BETWEEN 1 AND 200),
  homes             text NOT NULL CHECK (homes IN ('1', '2-4', '5+')),
  airbnb_url        text CHECK (airbnb_url IS NULL OR (length(airbnb_url) BETWEEN 12 AND 500 AND airbnb_url ~ '^https://[^\s]+$')),
  notified_at       timestamptz
);
ALTER TABLE booking.host_interest ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON booking.host_interest FROM PUBLIC;
GRANT SELECT ON booking.host_interest TO mv_booking_admin, mv_booking_report;

CREATE FUNCTION booking.host_interest_add(p_name text, p_email text, p_location text, p_homes text, p_airbnb text) RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
  INSERT INTO booking.host_interest (name, email, property_location, homes, airbnb_url)
  VALUES (p_name, p_email, p_location, p_homes, p_airbnb) RETURNING id
$$;
CREATE FUNCTION booking.host_interest_notified(p_id uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
  WITH u AS (UPDATE booking.host_interest SET notified_at = statement_timestamp() WHERE id = p_id AND notified_at IS NULL RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM u)
$$;
REVOKE ALL ON FUNCTION booking.host_interest_add(text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION booking.host_interest_notified(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.host_interest_add(text, text, text, text, text) TO mv_booking_app;
GRANT EXECUTE ON FUNCTION booking.host_interest_notified(uuid) TO mv_booking_app;
