-- AlterTable
ALTER TABLE "billing_discount_requests" ADD COLUMN     "bill_amount_paise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "lines" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "billing_invoice_lines" ADD COLUMN     "line_discount_paise" BIGINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "billing_invoices" ADD COLUMN     "bill_discount_paise" BIGINT NOT NULL DEFAULT 0;

-- Hand-written: bills made before this step had only bill discounts.
UPDATE "billing_invoices" SET "bill_discount_paise" = "discount_paise";
UPDATE "billing_discount_requests" SET "bill_amount_paise" = "amount_paise";

ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_bill_discount"
  CHECK ("bill_discount_paise" BETWEEN 0 AND "discount_paise");
ALTER TABLE "billing_invoice_lines" ADD CONSTRAINT "billing_invoice_lines_line_discount"
  CHECK ("line_discount_paise" BETWEEN 0 AND "discount_paise");
ALTER TABLE "billing_discount_requests" ADD CONSTRAINT "billing_discount_requests_bill_amount"
  CHECK ("bill_amount_paise" BETWEEN 0 AND "amount_paise");
