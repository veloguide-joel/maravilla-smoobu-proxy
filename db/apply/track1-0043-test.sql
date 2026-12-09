-- TRACK1 apply packet: 0043 (anonymous split-stay events) on the TEST database, one transaction.
-- Refuses unless: marker test; rate_limit_hit present; 0043 not yet present.
BEGIN;
DO $$ BEGIN
  IF (SELECT environment FROM booking.instance) IS DISTINCT FROM 'test' THEN RAISE EXCEPTION 'NOT_TEST'; END IF;
  IF to_regclass('booking.site_events') IS NOT NULL THEN RAISE EXCEPTION 'ALREADY_APPLIED'; END IF;
END $$;
SET LOCAL lock_timeout = '10s';

-- ===== 0043_site_events.up.sql (sha256 89d1808acbd97b36619a011e4f22da44ad55c6d2ef4b687bc54e105531cbd2e5) =====
-- 0043 (TRACK1, owner request 2026-12-09): anonymous site events, starting with "split your stay" — was it shown, was a part clicked —
-- so the owners can see whether splits are used before building a combined checkout. No personal data: no name, email, address, IP or
-- browser id; only the event, the searched dates and party size, and (for a click) which part and home.
DO $$ BEGIN
  IF to_regprocedure('booking.rate_limit_hit(text,integer,integer)') IS NULL THEN RAISE EXCEPTION 'MIGRATION_0043_PRECONDITION: rate_limit_hit missing'; END IF;
END $$;

CREATE TABLE booking.site_events (
  id          bigserial PRIMARY KEY,
  event       text NOT NULL CHECK (event IN ('split_shown', 'split_click')),
  from_date   date NOT NULL,
  to_date     date NOT NULL CHECK (to_date > from_date AND to_date <= from_date + 60),
  guests      smallint NOT NULL CHECK (guests BETWEEN 1 AND 30),
  pairs       smallint CHECK (pairs BETWEEN 0 AND 10),
  part        smallint CHECK (part IN (1, 2)),
  listing_id  bigint CHECK (listing_id > 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((event = 'split_shown' AND pairs IS NOT NULL AND part IS NULL AND listing_id IS NULL)
      OR (event = 'split_click' AND pairs IS NULL AND part IS NOT NULL AND listing_id IS NOT NULL))
);
CREATE INDEX site_events_created_idx ON booking.site_events (created_at);
ALTER TABLE booking.site_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON booking.site_events FROM PUBLIC;
GRANT SELECT ON booking.site_events TO mv_booking_admin;
CREATE POLICY admin_read ON booking.site_events FOR SELECT TO mv_booking_admin USING (true);

CREATE FUNCTION booking.site_event_record(p_event text, p_from date, p_to date, p_guests integer, p_pairs integer, p_part integer, p_listing bigint)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
  INSERT INTO booking.site_events (event, from_date, to_date, guests, pairs, part, listing_id) VALUES (p_event, p_from, p_to, p_guests, p_pairs, p_part, p_listing)
$$;
REVOKE ALL ON FUNCTION booking.site_event_record(text, date, date, integer, integer, integer, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION booking.site_event_record(text, date, date, integer, integer, integer, bigint) TO mv_booking_app;

COMMIT;
SELECT (SELECT environment FROM booking.instance) || ' table=' || (to_regclass('booking.site_events') IS NOT NULL)::text
  || ' record=' || has_function_privilege('mv_booking_app', 'booking.site_event_record(text,date,date,integer,integer,integer,bigint)', 'EXECUTE')::text AS r;
