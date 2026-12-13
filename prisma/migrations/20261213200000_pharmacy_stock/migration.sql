-- CreateEnum
CREATE TYPE "BillingInvoiceKind" AS ENUM ('OP', 'PHARMACY');

-- CreateEnum
CREATE TYPE "BillingCreditNoteKind" AS ENUM ('CANCEL', 'RETURN');

-- CreateEnum
CREATE TYPE "StockSchedule" AS ENUM ('NONE', 'H', 'H1', 'X');

-- CreateEnum
CREATE TYPE "StockLedgerType" AS ENUM ('PURCHASE', 'PURCHASE_RETURN', 'SALE', 'RETURN', 'ADJUST', 'EXPIRE');

-- CreateEnum
CREATE TYPE "StockGrnStatus" AS ENUM ('DRAFT', 'FINAL', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PharmacySaleStatus" AS ENUM ('COMPLETED', 'CANCELLED');

-- DropIndex
DROP INDEX "billing_credit_notes_invoice_id_key";

-- AlterTable
ALTER TABLE "billing_credit_notes" ADD COLUMN     "kind" "BillingCreditNoteKind" NOT NULL DEFAULT 'CANCEL',
ADD COLUMN     "lines" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "billing_invoice_lines" ADD COLUMN     "tax_inclusive" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "billing_invoices" ADD COLUMN     "credited_paise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "customer_mobile" TEXT,
ADD COLUMN     "customer_name" TEXT,
ADD COLUMN     "kind" "BillingInvoiceKind" NOT NULL DEFAULT 'OP',
ALTER COLUMN "patient_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "billing_payments" ALTER COLUMN "patient_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "stock_items" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "generic_name" TEXT,
    "form" TEXT,
    "strength" TEXT,
    "manufacturer" TEXT,
    "schedule" "StockSchedule" NOT NULL DEFAULT 'NONE',
    "hsn" TEXT,
    "gst_rate_bp" INTEGER NOT NULL DEFAULT 0,
    "pack_size" INTEGER NOT NULL DEFAULT 1,
    "unit" TEXT NOT NULL DEFAULT 'unit',
    "barcode" TEXT,
    "reorder_level" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "stock_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_suppliers" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "gstin" TEXT,
    "drug_licence_no" TEXT,
    "contact_name" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "address" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "stock_suppliers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_stores" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "is_main" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_stores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_batches" (
    "id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "batch_no" TEXT NOT NULL,
    "expiry" DATE NOT NULL,
    "mrp_paise" BIGINT NOT NULL,
    "purchase_rate_paise" BIGINT NOT NULL,
    "supplier_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_balances" (
    "id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "stock_balances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_ledger" (
    "id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "type" "StockLedgerType" NOT NULL,
    "qty" INTEGER NOT NULL,
    "balance_after" INTEGER NOT NULL,
    "ref_type" TEXT NOT NULL,
    "ref_id" TEXT NOT NULL,
    "note" TEXT,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_grns" (
    "id" UUID NOT NULL,
    "grn_no" TEXT,
    "supplier_id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "invoice_no" TEXT NOT NULL,
    "invoice_date" DATE NOT NULL,
    "status" "StockGrnStatus" NOT NULL DEFAULT 'DRAFT',
    "taxable_paise" BIGINT NOT NULL DEFAULT 0,
    "gst_paise" BIGINT NOT NULL DEFAULT 0,
    "total_paise" BIGINT NOT NULL DEFAULT 0,
    "note" TEXT,
    "created_by_id" UUID NOT NULL,
    "finalized_at" TIMESTAMPTZ(3),
    "finalized_by_id" UUID,
    "cancel_reason" TEXT,
    "cancelled_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "stock_grns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_grn_lines" (
    "id" UUID NOT NULL,
    "grn_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "batch_no" TEXT NOT NULL,
    "expiry" DATE NOT NULL,
    "qty" INTEGER NOT NULL,
    "free_qty" INTEGER NOT NULL DEFAULT 0,
    "rate_paise" BIGINT NOT NULL,
    "mrp_paise" BIGINT NOT NULL,
    "gst_rate_bp" INTEGER NOT NULL,
    "taxable_paise" BIGINT NOT NULL,
    "gst_paise" BIGINT NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "batch_id" UUID,
    "sort_order" INTEGER NOT NULL,

    CONSTRAINT "stock_grn_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_purchase_returns" (
    "id" UUID NOT NULL,
    "return_no" TEXT NOT NULL,
    "supplier_id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "total_paise" BIGINT NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_purchase_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_purchase_return_lines" (
    "id" UUID NOT NULL,
    "return_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "rate_paise" BIGINT NOT NULL,
    "amount_paise" BIGINT NOT NULL,

    CONSTRAINT "stock_purchase_return_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_sales" (
    "id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "patient_id" UUID,
    "customer_name" TEXT,
    "customer_mobile" TEXT,
    "prescriber_name" TEXT,
    "prescriber_reg_no" TEXT,
    "rx_ref" TEXT,
    "rx_date" DATE,
    "invoice_id" UUID NOT NULL,
    "invoice_no" TEXT NOT NULL,
    "status" "PharmacySaleStatus" NOT NULL DEFAULT 'COMPLETED',
    "total_paise" BIGINT NOT NULL,
    "cancel_reason" TEXT,
    "cancelled_at" TIMESTAMPTZ(3),
    "cancelled_by_id" UUID,
    "sold_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pharmacy_sales_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_sale_lines" (
    "id" UUID NOT NULL,
    "sale_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "rate_paise" BIGINT NOT NULL,
    "mrp_paise" BIGINT NOT NULL,
    "gst_rate_bp" INTEGER NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "invoice_line_id" UUID NOT NULL,
    "returned_qty" INTEGER NOT NULL DEFAULT 0,
    "sort_order" INTEGER NOT NULL,

    CONSTRAINT "pharmacy_sale_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_sale_returns" (
    "id" UUID NOT NULL,
    "sale_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "credit_note_no" TEXT NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pharmacy_sale_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_sale_return_lines" (
    "id" UUID NOT NULL,
    "return_id" UUID NOT NULL,
    "sale_line_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "amount_paise" BIGINT NOT NULL,

    CONSTRAINT "pharmacy_sale_return_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_h1_register" (
    "id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "patient_id" UUID,
    "patient_name" TEXT NOT NULL,
    "prescriber_name" TEXT NOT NULL,
    "prescriber_reg_no" TEXT NOT NULL,
    "rx_ref" TEXT NOT NULL,
    "qty_out" INTEGER NOT NULL DEFAULT 0,
    "qty_in" INTEGER NOT NULL DEFAULT 0,
    "balance" INTEGER NOT NULL,
    "sale_id" UUID NOT NULL,
    "return_id" UUID,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pharmacy_h1_register_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stock_items_code_key" ON "stock_items"("code");

-- CreateIndex
CREATE UNIQUE INDEX "stock_items_barcode_key" ON "stock_items"("barcode");

-- CreateIndex
CREATE INDEX "stock_items_name_idx" ON "stock_items"("name");

-- CreateIndex
CREATE INDEX "stock_suppliers_name_idx" ON "stock_suppliers"("name");

-- CreateIndex
CREATE UNIQUE INDEX "stock_stores_code_key" ON "stock_stores"("code");

-- CreateIndex
CREATE INDEX "stock_batches_expiry_idx" ON "stock_batches"("expiry");

-- CreateIndex
CREATE UNIQUE INDEX "stock_batches_item_id_batch_no_key" ON "stock_batches"("item_id", "batch_no");

-- CreateIndex
CREATE INDEX "stock_balances_item_id_idx" ON "stock_balances"("item_id");

-- CreateIndex
CREATE UNIQUE INDEX "stock_balances_store_id_batch_id_key" ON "stock_balances"("store_id", "batch_id");

-- CreateIndex
CREATE INDEX "stock_ledger_batch_id_at_idx" ON "stock_ledger"("batch_id", "at");

-- CreateIndex
CREATE INDEX "stock_ledger_item_id_at_idx" ON "stock_ledger"("item_id", "at");

-- CreateIndex
CREATE INDEX "stock_ledger_ref_type_ref_id_idx" ON "stock_ledger"("ref_type", "ref_id");

-- CreateIndex
CREATE UNIQUE INDEX "stock_grns_grn_no_key" ON "stock_grns"("grn_no");

-- CreateIndex
CREATE INDEX "stock_grns_status_created_at_idx" ON "stock_grns"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "stock_grns_supplier_invoice_key" ON "stock_grns"("supplier_id", "invoice_no") WHERE (status <> 'CANCELLED'::"StockGrnStatus");

-- CreateIndex
CREATE INDEX "stock_grn_lines_grn_id_sort_order_idx" ON "stock_grn_lines"("grn_id", "sort_order");

-- CreateIndex
CREATE UNIQUE INDEX "stock_purchase_returns_return_no_key" ON "stock_purchase_returns"("return_no");

-- CreateIndex
CREATE INDEX "stock_purchase_returns_created_at_idx" ON "stock_purchase_returns"("created_at");

-- CreateIndex
CREATE INDEX "stock_purchase_return_lines_return_id_idx" ON "stock_purchase_return_lines"("return_id");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_sales_invoice_id_key" ON "pharmacy_sales"("invoice_id");

-- CreateIndex
CREATE INDEX "pharmacy_sales_created_at_idx" ON "pharmacy_sales"("created_at");

-- CreateIndex
CREATE INDEX "pharmacy_sales_patient_id_created_at_idx" ON "pharmacy_sales"("patient_id", "created_at");

-- CreateIndex
CREATE INDEX "pharmacy_sale_lines_sale_id_sort_order_idx" ON "pharmacy_sale_lines"("sale_id", "sort_order");

-- CreateIndex
CREATE INDEX "pharmacy_sale_lines_item_id_idx" ON "pharmacy_sale_lines"("item_id");

-- CreateIndex
CREATE INDEX "pharmacy_sale_returns_sale_id_idx" ON "pharmacy_sale_returns"("sale_id");

-- CreateIndex
CREATE INDEX "pharmacy_sale_returns_created_at_idx" ON "pharmacy_sale_returns"("created_at");

-- CreateIndex
CREATE INDEX "pharmacy_sale_return_lines_return_id_idx" ON "pharmacy_sale_return_lines"("return_id");

-- CreateIndex
CREATE INDEX "pharmacy_h1_register_at_idx" ON "pharmacy_h1_register"("at");

-- CreateIndex
CREATE INDEX "pharmacy_h1_register_item_id_at_idx" ON "pharmacy_h1_register"("item_id", "at");

-- CreateIndex
CREATE INDEX "billing_credit_notes_invoice_id_idx" ON "billing_credit_notes"("invoice_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_credit_notes_cancel_key" ON "billing_credit_notes"("invoice_id") WHERE (kind = 'CANCEL'::"BillingCreditNoteKind");

-- CreateIndex
CREATE INDEX "billing_invoices_kind_created_at_idx" ON "billing_invoices"("kind", "created_at");

-- AddForeignKey
ALTER TABLE "stock_batches" ADD CONSTRAINT "stock_batches_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "stock_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_balances" ADD CONSTRAINT "stock_balances_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "stock_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_grn_lines" ADD CONSTRAINT "stock_grn_lines_grn_id_fkey" FOREIGN KEY ("grn_id") REFERENCES "stock_grns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_purchase_return_lines" ADD CONSTRAINT "stock_purchase_return_lines_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "stock_purchase_returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_sale_lines" ADD CONSTRAINT "pharmacy_sale_lines_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "pharmacy_sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_sale_returns" ADD CONSTRAINT "pharmacy_sale_returns_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "pharmacy_sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_sale_return_lines" ADD CONSTRAINT "pharmacy_sale_return_lines_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "pharmacy_sale_returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------------------------
-- Hand-written (A08): rules the database enforces as well as the service.
-- ---------------------------------------------------------------------------------------------------------------

-- Billing: pharmacy bills carry MRP with GST in it, so their GST is worked back out of the amount
-- (taxable + gst = gross - discount) instead of added on top (taxable = gross - discount).
ALTER TABLE "billing_invoices" DROP CONSTRAINT "billing_invoices_amounts";
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_amounts"
  CHECK ("gross_paise" >= 0 AND "discount_paise" >= 0 AND "discount_paise" <= "gross_paise"
    AND "taxable_paise" >= 0 AND "gst_paise" >= 0
    AND (("kind" = 'OP' AND "taxable_paise" = "gross_paise" - "discount_paise")
      OR ("kind" = 'PHARMACY' AND "taxable_paise" + "gst_paise" = "gross_paise" - "discount_paise"))
    AND "net_paise" = "taxable_paise" + "gst_paise" + "round_off_paise"
    AND "round_off_paise" BETWEEN -49 AND 50 AND "net_paise" >= 0);
-- a bill is for a patient; only a pharmacy walk-in may have a name instead
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_customer"
  CHECK ("patient_id" IS NOT NULL OR ("kind" = 'PHARMACY' AND length(trim("customer_name")) > 0));
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_credited"
  CHECK ("credited_paise" >= 0 AND "credited_paise" <= "net_paise");

ALTER TABLE "billing_invoice_lines" DROP CONSTRAINT "billing_invoice_lines_amounts";
ALTER TABLE "billing_invoice_lines" ADD CONSTRAINT "billing_invoice_lines_amounts"
  CHECK ("qty" >= 1 AND "rate_paise" >= 0 AND "gross_paise" = "qty" * "rate_paise"
    AND "discount_paise" BETWEEN 0 AND "gross_paise" AND "taxable_paise" >= 0
    AND "gst_rate_bp" BETWEEN 0 AND 10000 AND "gst_paise" >= 0
    AND ((NOT "tax_inclusive" AND "taxable_paise" = "gross_paise" - "discount_paise"
          AND "amount_paise" = "taxable_paise" + "gst_paise")
      OR ("tax_inclusive" AND "amount_paise" = "gross_paise" - "discount_paise"
          AND "taxable_paise" + "gst_paise" = "amount_paise")));

ALTER TABLE "billing_credit_notes" ADD CONSTRAINT "billing_credit_notes_return_amount"
  CHECK ("kind" = 'CANCEL' OR "amount_paise" > 0);

-- Stock: never below zero (spec BR-02); the ledger is never edited or deleted (spec BR-01).
ALTER TABLE "stock_balances" ADD CONSTRAINT "stock_balances_qty" CHECK ("qty" >= 0);
ALTER TABLE "stock_ledger" ADD CONSTRAINT "stock_ledger_qty" CHECK ("qty" <> 0 AND "balance_after" >= 0);
ALTER TABLE "stock_items" ADD CONSTRAINT "stock_items_numbers"
  CHECK ("gst_rate_bp" BETWEEN 0 AND 10000 AND "pack_size" >= 1 AND "reorder_level" >= 0);
ALTER TABLE "stock_batches" ADD CONSTRAINT "stock_batches_prices"
  CHECK ("mrp_paise" >= 0 AND "purchase_rate_paise" >= 0);
ALTER TABLE "stock_grns" ADD CONSTRAINT "stock_grns_amounts"
  CHECK ("taxable_paise" >= 0 AND "gst_paise" >= 0 AND "total_paise" = "taxable_paise" + "gst_paise"
    AND ("status" = 'FINAL') = ("grn_no" IS NOT NULL AND "finalized_at" IS NOT NULL));
ALTER TABLE "stock_grn_lines" ADD CONSTRAINT "stock_grn_lines_amounts"
  CHECK ("qty" >= 0 AND "free_qty" >= 0 AND "qty" + "free_qty" >= 1 AND "rate_paise" >= 0
    AND "mrp_paise" >= 0 AND "gst_rate_bp" BETWEEN 0 AND 10000
    AND "taxable_paise" = "qty" * "rate_paise" AND "gst_paise" >= 0
    AND "amount_paise" = "taxable_paise" + "gst_paise");
ALTER TABLE "stock_purchase_return_lines" ADD CONSTRAINT "stock_purchase_return_lines_amounts"
  CHECK ("qty" >= 1 AND "amount_paise" = "qty" * "rate_paise");

CREATE FUNCTION stock_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '%: rows are never changed or deleted', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER stock_ledger_append_only
  BEFORE UPDATE OR DELETE ON "stock_ledger"
  FOR EACH ROW EXECUTE FUNCTION stock_append_only();

-- Pharmacy
ALTER TABLE "pharmacy_sales" ADD CONSTRAINT "pharmacy_sales_customer"
  CHECK ("patient_id" IS NOT NULL OR length(trim("customer_name")) > 0);
ALTER TABLE "pharmacy_sales" ADD CONSTRAINT "pharmacy_sales_cancel"
  CHECK (("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL AND "cancel_reason" IS NOT NULL));
ALTER TABLE "pharmacy_sale_lines" ADD CONSTRAINT "pharmacy_sale_lines_amounts"
  CHECK ("qty" >= 1 AND "rate_paise" >= 0 AND "rate_paise" <= "mrp_paise"
    AND "returned_qty" BETWEEN 0 AND "qty" AND "amount_paise" >= 0);
ALTER TABLE "pharmacy_sale_return_lines" ADD CONSTRAINT "pharmacy_sale_return_lines_qty"
  CHECK ("qty" >= 1 AND "amount_paise" >= 0);
ALTER TABLE "pharmacy_h1_register" ADD CONSTRAINT "pharmacy_h1_register_qty"
  CHECK ("qty_out" >= 0 AND "qty_in" >= 0 AND "qty_out" + "qty_in" >= 1 AND "balance" >= 0);
CREATE TRIGGER pharmacy_h1_register_append_only
  BEFORE UPDATE OR DELETE ON "pharmacy_h1_register"
  FOR EACH ROW EXECUTE FUNCTION stock_append_only();

-- Pharmacy bills are GST invoices too (16 characters at most): PH/26-27/0000001. Switched only while unused.
UPDATE "core_number_sequences" SET "prefix" = 'PH', "padding" = 7, "short_fy" = true
  WHERE "doc_type" = 'PHARMACY_SALE' AND "prefix" = 'PHS' AND "next_value" = 1;
