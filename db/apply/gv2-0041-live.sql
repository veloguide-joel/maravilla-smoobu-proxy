-- GV2 apply packet: 0041 (voucher-aware price invariants) on the LIVE database, one transaction.
-- Refuses unless: marker live; 0029 tax column present; 0041 not yet present.
BEGIN;
DO $$ BEGIN
  IF (SELECT environment FROM booking.instance) IS DISTINCT FROM 'live' THEN RAISE EXCEPTION 'NOT_LIVE'; END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'booking' AND table_name = 'intents' AND column_name = 'tax_minor') THEN RAISE EXCEPTION 'NO_0029'; END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'booking' AND table_name = 'intents' AND column_name = 'voucher_minor') THEN RAISE EXCEPTION 'ALREADY_APPLIED'; END IF;
END $$;

-- ===== 0041_gift_voucher_price.up.sql (sha256 e4c6c83b0f61b3680c978d41fa7586f9b08099331c7b26b4ea18ab8843b66bc2) =====
-- 0041 (GV2, owner rules 2026-12-04/05): the stored price learns about the gift voucher.
--
-- A voucher price (lib/checkout/final-price.js) carries voucherMinor (exactly 5000, USD 50) and voucherCode; the voucher comes off the
-- pre-tax direct price, after the Book Direct discount and before tax. Like 0029 did for tax, this only teaches the arithmetic invariant:
--
--   voucher_minor        GENERATED from price_snapshot->>'voucherMinor' (0 for every price without a voucher) -- no writer can set it apart
--   price_arithmetic     standard_total_minor - discount_minor - voucher_minor + tax_minor = final_total_minor
--   price_tax_policy     a taxed price's preTaxTotalMinor = standard_total_minor - discount_minor - voucher_minor
--   price_voucher        voucher_minor is 0, or 5000 in USD with a well-formed voucherCode
--
-- Every existing row has no voucherMinor, so voucher_minor = 0 and both invariants read exactly as before. No data is modified.
SET LOCAL lock_timeout = '5s';

ALTER TABLE booking.intents
  ADD COLUMN voucher_minor bigint GENERATED ALWAYS AS (COALESCE((price_snapshot ->> 'voucherMinor')::bigint, 0)) STORED;

ALTER TABLE booking.intents
  DROP CONSTRAINT price_arithmetic,
  ADD CONSTRAINT price_arithmetic CHECK (final_total_minor IS NULL OR (
    discount_minor <= eligible_minor AND eligible_minor <= standard_total_minor
    AND tax_minor >= 0
    AND standard_total_minor - discount_minor - voucher_minor + tax_minor = final_total_minor)),
  DROP CONSTRAINT price_tax_policy,
  ADD CONSTRAINT price_tax_policy CHECK (
    (tax_minor > 0) = (price_snapshot IS NOT NULL AND price_snapshot ? 'taxPolicyVersion')
    AND (price_snapshot IS NULL OR NOT (price_snapshot ? 'taxPolicyVersion')
         OR (price_snapshot ->> 'version' = 'final-price-v2'
             AND (price_snapshot ->> 'preTaxTotalMinor')::bigint = standard_total_minor - discount_minor - voucher_minor))),
  ADD CONSTRAINT price_voucher CHECK (
    voucher_minor = 0
    OR (voucher_minor = 5000 AND currency = 'USD'
        AND COALESCE(price_snapshot ->> 'voucherCode', '') ~ '^HOLA-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$'));

COMMIT;
SELECT (SELECT environment FROM booking.instance) || ' voucher_col=' || EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'booking' AND table_name = 'intents' AND column_name = 'voucher_minor')::text
  || ' price_voucher=' || EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'price_voucher')::text
  || ' rows_with_voucher=' || (SELECT count(*) FROM booking.intents WHERE voucher_minor <> 0)::text AS r;
