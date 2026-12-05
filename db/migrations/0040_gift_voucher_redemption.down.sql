-- 0040 down: removes the redemption functions (vouchers and their hold columns stay; 0039 owns them).
SET LOCAL lock_timeout = '5s';
DROP FUNCTION booking.gift_voucher_lock(uuid);
DROP FUNCTION booking.gift_voucher_hold(text, uuid);
DROP FUNCTION booking.gift_voucher_holder_dead(uuid);
