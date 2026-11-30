-- 0036 down: linked units no longer block each other for direct bookings. Existing claims are untouched.
SET LOCAL lock_timeout = '5s';
DROP TRIGGER claims_link_guard ON booking.inventory_claims;
DROP FUNCTION booking.claims_link_guard();
DROP TABLE booking.listing_links;
DROP FUNCTION booking.listing_links_guard();
