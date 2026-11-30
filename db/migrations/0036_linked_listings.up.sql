-- 0036 (LINK1, owner decision 2026-11-29): some homes are sold more than one way (a two-bedroom that is also sold as its one-bedroom
-- and its studio). A direct booking of one must stop its partners from being booked here for the same nights.
--
-- Hostaway does not link these units today (the link is made in the legacy channel manager, which does not see a booking made here
-- until it is mirrored). So the rule lives where the nights are held: booking.inventory_claims.
--   booking.listing_links      parent listing -> child listing (a child has exactly one parent; a parent is never a child).
--   booking.claims_link_guard  BEFORE INSERT on booking.inventory_claims: a claim on a PARENT is refused while an active claim on any of
--                              its CHILDREN overlaps; a claim on a CHILD is refused while an active claim on its PARENT overlaps.
--                              Two children of the same parent do not block each other. The refusal is SQLSTATE 23P01
--                              (exclusion_violation), the same code as the existing same-listing rule, so every caller already
--                              answers DATES_CLAIMED. Inserts in one link group are serialised by an advisory transaction lock.
-- Existing claims are not touched. Listings without a link are unaffected (one indexed look-up, no lock).
SET LOCAL lock_timeout = '5s';

CREATE TABLE booking.listing_links (
  child_listing_id  integer PRIMARY KEY,
  parent_listing_id integer NOT NULL,
  CHECK (child_listing_id <> parent_listing_id)
);
CREATE INDEX listing_links_parent_idx ON booking.listing_links (parent_listing_id);
ALTER TABLE booking.listing_links ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON booking.listing_links TO mv_booking_admin, mv_booking_report;
CREATE POLICY admin_ro ON booking.listing_links FOR SELECT TO mv_booking_admin USING (true);
CREATE POLICY report_ro ON booking.listing_links FOR SELECT TO mv_booking_report USING (true);

CREATE FUNCTION booking.listing_links_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM booking.listing_links l WHERE l.child_listing_id = NEW.parent_listing_id)
     OR EXISTS (SELECT 1 FROM booking.listing_links l WHERE l.parent_listing_id = NEW.child_listing_id) THEN
    RAISE EXCEPTION 'LINK_NESTING_NOT_ALLOWED' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER listing_links_guard BEFORE INSERT OR UPDATE ON booking.listing_links FOR EACH ROW EXECUTE FUNCTION booking.listing_links_guard();

INSERT INTO booking.listing_links (parent_listing_id, child_listing_id) VALUES
  (628396, 628397), (628396, 628398),     -- Victoria View #201: two-bedroom = one-bedroom + studio
  (628393, 628394), (628393, 628395);     -- Las Vueltas Unit B: two-bedroom = one-bedroom + studio

CREATE FUNCTION booking.claims_link_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, booking AS $$
DECLARE grp integer;
BEGIN
  SELECT l.parent_listing_id INTO grp FROM booking.listing_links l WHERE l.child_listing_id = NEW.listing_id;
  IF grp IS NULL THEN
    SELECT l.parent_listing_id INTO grp FROM booking.listing_links l WHERE l.parent_listing_id = NEW.listing_id LIMIT 1;
  END IF;
  IF grp IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('booking.listing_links'), grp);
  IF EXISTS (
    SELECT 1 FROM booking.inventory_claims c
     WHERE c.released_at IS NULL AND c.stay && NEW.stay AND c.intent_id <> NEW.intent_id
       AND ( (NEW.listing_id =  grp AND c.listing_id IN (SELECT l.child_listing_id FROM booking.listing_links l WHERE l.parent_listing_id = grp))
          OR (NEW.listing_id <> grp AND c.listing_id = grp) )
  ) THEN
    RAISE EXCEPTION 'LINKED_LISTING_CLAIMED' USING ERRCODE = 'exclusion_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION booking.claims_link_guard(), booking.listing_links_guard() FROM PUBLIC;
CREATE TRIGGER claims_link_guard BEFORE INSERT ON booking.inventory_claims FOR EACH ROW EXECUTE FUNCTION booking.claims_link_guard();
