-- 0041 down. Refused once any voucher price exists: its total could not satisfy the 0029 arithmetic. Otherwise restores 0029 exactly.
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM booking.intents WHERE voucher_minor <> 0) THEN
    RAISE EXCEPTION 'MIGRATION_0041_DOWN_REFUSED: voucher prices exist' USING ERRCODE = 'restrict_violation';
  END IF;
END $$;
ALTER TABLE booking.intents
  DROP CONSTRAINT price_voucher,
  DROP CONSTRAINT price_tax_policy,
  DROP CONSTRAINT price_arithmetic,
  ADD CONSTRAINT price_arithmetic CHECK (final_total_minor IS NULL OR (
    discount_minor <= eligible_minor AND eligible_minor <= standard_total_minor
    AND tax_minor >= 0
    AND standard_total_minor - discount_minor + tax_minor = final_total_minor)),
  ADD CONSTRAINT price_tax_policy CHECK (
    (tax_minor > 0) = (price_snapshot IS NOT NULL AND price_snapshot ? 'taxPolicyVersion')
    AND (price_snapshot IS NULL OR NOT (price_snapshot ? 'taxPolicyVersion')
         OR (price_snapshot ->> 'version' = 'final-price-v2'
             AND (price_snapshot ->> 'preTaxTotalMinor')::bigint = standard_total_minor - discount_minor)));
ALTER TABLE booking.intents DROP COLUMN voucher_minor;
