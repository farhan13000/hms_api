-- A14 fix: the bill totals rule knew only OP and PHARMACY bills, so inpatient (IP) and company (CORPORATE) bills
-- were refused. They are checked like OP bills: rates are before GST, taxable = gross - discount.
ALTER TABLE "billing_invoices" DROP CONSTRAINT "billing_invoices_amounts";
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_amounts"
  CHECK ("gross_paise" >= 0 AND "discount_paise" >= 0 AND "discount_paise" <= "gross_paise"
    AND "taxable_paise" >= 0 AND "gst_paise" >= 0
    AND (("kind" IN ('OP', 'IP', 'CORPORATE') AND "taxable_paise" = "gross_paise" - "discount_paise")
      OR ("kind" = 'PHARMACY' AND "taxable_paise" + "gst_paise" = "gross_paise" - "discount_paise"))
    AND "net_paise" = "taxable_paise" + "gst_paise" + "round_off_paise"
    AND "round_off_paise" BETWEEN -49 AND 50 AND "net_paise" >= 0);
