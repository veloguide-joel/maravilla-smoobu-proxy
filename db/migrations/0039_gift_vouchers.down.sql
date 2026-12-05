-- 0039 down: removes the gift vouchers (the vouchers in it are deleted with the table).
SET LOCAL lock_timeout = '5s';
DROP FUNCTION booking.gift_voucher_issue(text, text, text);
DROP TABLE booking.gift_voucher;
