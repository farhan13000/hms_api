-- CreateEnum
CREATE TYPE "BillingChargeStatus" AS ENUM ('OPEN', 'BILLED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BillingInvoiceStatus" AS ENUM ('DRAFT', 'FINAL', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BillingPaymentMode" AS ENUM ('CASH', 'UPI', 'CARD', 'CHEQUE');

-- CreateEnum
CREATE TYPE "BillingPaymentStatus" AS ENUM ('CONFIRMED', 'REVERSED');

-- CreateEnum
CREATE TYPE "BillingDiscountReason" AS ENUM ('HARDSHIP', 'STAFF', 'SCHEME', 'COMPLAINT', 'VIP', 'OTHER');

-- CreateEnum
CREATE TYPE "BillingDecisionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "BillingRefundStatus" AS ENUM ('REQUESTED', 'APPROVED', 'PAID', 'REJECTED');

-- CreateEnum
CREATE TYPE "BillingShiftStatus" AS ENUM ('OPEN', 'PENDING_APPROVAL', 'CLOSED');

-- AlterTable
ALTER TABLE "core_number_sequences" ADD COLUMN     "short_fy" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "billing_charges" (
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "visit_id" UUID,
    "service_id" UUID,
    "description" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "rate_paise" BIGINT NOT NULL,
    "gst_rate_bp" INTEGER NOT NULL DEFAULT 0,
    "hsn_sac" TEXT,
    "source_module" TEXT NOT NULL,
    "source_ref" TEXT NOT NULL,
    "status" "BillingChargeStatus" NOT NULL DEFAULT 'OPEN',
    "invoice_id" UUID,
    "cancel_reason" TEXT,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_charges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_invoices" (
    "id" UUID NOT NULL,
    "invoice_no" TEXT,
    "patient_id" UUID NOT NULL,
    "visit_id" UUID,
    "payer_type_id" UUID NOT NULL,
    "status" "BillingInvoiceStatus" NOT NULL DEFAULT 'DRAFT',
    "gross_paise" BIGINT NOT NULL DEFAULT 0,
    "discount_paise" BIGINT NOT NULL DEFAULT 0,
    "taxable_paise" BIGINT NOT NULL DEFAULT 0,
    "gst_paise" BIGINT NOT NULL DEFAULT 0,
    "round_off_paise" BIGINT NOT NULL DEFAULT 0,
    "net_paise" BIGINT NOT NULL DEFAULT 0,
    "paid_paise" BIGINT NOT NULL DEFAULT 0,
    "refunded_paise" BIGINT NOT NULL DEFAULT 0,
    "discount_reason" "BillingDiscountReason",
    "discount_note" TEXT,
    "discount_by_id" UUID,
    "discount_approved_by_id" UUID,
    "finalized_at" TIMESTAMPTZ(3),
    "finalized_by_id" UUID,
    "cancel_reason" TEXT,
    "cancelled_at" TIMESTAMPTZ(3),
    "cancelled_by_id" UUID,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_invoice_lines" (
    "id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "charge_id" UUID,
    "service_id" UUID,
    "description" TEXT NOT NULL,
    "hsn_sac" TEXT,
    "qty" INTEGER NOT NULL,
    "rate_paise" BIGINT NOT NULL,
    "gross_paise" BIGINT NOT NULL,
    "discount_paise" BIGINT NOT NULL DEFAULT 0,
    "taxable_paise" BIGINT NOT NULL,
    "gst_rate_bp" INTEGER NOT NULL,
    "gst_paise" BIGINT NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_invoice_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_discount_requests" (
    "id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "basis_points" INTEGER NOT NULL,
    "reason" "BillingDiscountReason" NOT NULL,
    "note" TEXT,
    "status" "BillingDecisionStatus" NOT NULL DEFAULT 'PENDING',
    "requested_by_id" UUID NOT NULL,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "decision_note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_discount_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_cashier_shifts" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "status" "BillingShiftStatus" NOT NULL DEFAULT 'OPEN',
    "opened_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "opening_cash_paise" BIGINT NOT NULL,
    "closed_at" TIMESTAMPTZ(3),
    "expected" JSONB,
    "counted" JSONB,
    "difference_paise" BIGINT,
    "difference_reason" TEXT,
    "approved_by_id" UUID,
    "approved_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_cashier_shifts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_payments" (
    "id" UUID NOT NULL,
    "receipt_no" TEXT NOT NULL,
    "invoice_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "mode" "BillingPaymentMode" NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "reference" TEXT,
    "shift_id" UUID NOT NULL,
    "status" "BillingPaymentStatus" NOT NULL DEFAULT 'CONFIRMED',
    "received_by_id" UUID NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_refunds" (
    "id" UUID NOT NULL,
    "refund_no" TEXT,
    "invoice_id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "mode" "BillingPaymentMode" NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "BillingRefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "requested_by_id" UUID NOT NULL,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "decision_note" TEXT,
    "paid_by_id" UUID,
    "paid_at" TIMESTAMPTZ(3),
    "reference" TEXT,
    "shift_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_credit_notes" (
    "id" UUID NOT NULL,
    "credit_note_no" TEXT NOT NULL,
    "invoice_id" UUID NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_credit_notes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "billing_charges_patient_id_status_idx" ON "billing_charges"("patient_id", "status");

-- CreateIndex
CREATE INDEX "billing_charges_visit_id_idx" ON "billing_charges"("visit_id");

-- CreateIndex
CREATE INDEX "billing_charges_invoice_id_idx" ON "billing_charges"("invoice_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_charges_source_module_source_ref_key" ON "billing_charges"("source_module", "source_ref");

-- CreateIndex
CREATE UNIQUE INDEX "billing_invoices_invoice_no_key" ON "billing_invoices"("invoice_no");

-- CreateIndex
CREATE INDEX "billing_invoices_patient_id_created_at_idx" ON "billing_invoices"("patient_id", "created_at");

-- CreateIndex
CREATE INDEX "billing_invoices_status_created_at_idx" ON "billing_invoices"("status", "created_at");

-- CreateIndex
CREATE INDEX "billing_invoices_visit_id_idx" ON "billing_invoices"("visit_id");

-- CreateIndex
CREATE INDEX "billing_invoice_lines_invoice_id_sort_order_idx" ON "billing_invoice_lines"("invoice_id", "sort_order");

-- CreateIndex
CREATE INDEX "billing_invoice_lines_charge_id_idx" ON "billing_invoice_lines"("charge_id");

-- CreateIndex
CREATE INDEX "billing_discount_requests_status_created_at_idx" ON "billing_discount_requests"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "billing_discount_requests_pending_key" ON "billing_discount_requests"("invoice_id") WHERE (status = 'PENDING'::"BillingDecisionStatus");

-- CreateIndex
CREATE INDEX "billing_cashier_shifts_status_opened_at_idx" ON "billing_cashier_shifts"("status", "opened_at");

-- CreateIndex
CREATE UNIQUE INDEX "billing_cashier_shifts_open_key" ON "billing_cashier_shifts"("user_id") WHERE (status = 'OPEN'::"BillingShiftStatus");

-- CreateIndex
CREATE UNIQUE INDEX "billing_payments_receipt_no_key" ON "billing_payments"("receipt_no");

-- CreateIndex
CREATE INDEX "billing_payments_invoice_id_idx" ON "billing_payments"("invoice_id");

-- CreateIndex
CREATE INDEX "billing_payments_patient_id_received_at_idx" ON "billing_payments"("patient_id", "received_at");

-- CreateIndex
CREATE INDEX "billing_payments_shift_id_idx" ON "billing_payments"("shift_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_refunds_refund_no_key" ON "billing_refunds"("refund_no");

-- CreateIndex
CREATE INDEX "billing_refunds_invoice_id_idx" ON "billing_refunds"("invoice_id");

-- CreateIndex
CREATE INDEX "billing_refunds_payment_id_idx" ON "billing_refunds"("payment_id");

-- CreateIndex
CREATE INDEX "billing_refunds_status_created_at_idx" ON "billing_refunds"("status", "created_at");

-- CreateIndex
CREATE INDEX "billing_refunds_shift_id_idx" ON "billing_refunds"("shift_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_credit_notes_credit_note_no_key" ON "billing_credit_notes"("credit_note_no");

-- CreateIndex
CREATE UNIQUE INDEX "billing_credit_notes_invoice_id_key" ON "billing_credit_notes"("invoice_id");

-- AddForeignKey
ALTER TABLE "billing_charges" ADD CONSTRAINT "billing_charges_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "billing_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_invoice_lines" ADD CONSTRAINT "billing_invoice_lines_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "billing_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_invoice_lines" ADD CONSTRAINT "billing_invoice_lines_charge_id_fkey" FOREIGN KEY ("charge_id") REFERENCES "billing_charges"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_discount_requests" ADD CONSTRAINT "billing_discount_requests_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "billing_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_payments" ADD CONSTRAINT "billing_payments_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "billing_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_payments" ADD CONSTRAINT "billing_payments_shift_id_fkey" FOREIGN KEY ("shift_id") REFERENCES "billing_cashier_shifts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_refunds" ADD CONSTRAINT "billing_refunds_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "billing_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_refunds" ADD CONSTRAINT "billing_refunds_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "billing_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_refunds" ADD CONSTRAINT "billing_refunds_shift_id_fkey" FOREIGN KEY ("shift_id") REFERENCES "billing_cashier_shifts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_credit_notes" ADD CONSTRAINT "billing_credit_notes_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "billing_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------------------------
-- Hand-written (A07): money rules the database enforces as well as the service.
-- ---------------------------------------------------------------------------------------------------------------
ALTER TABLE "billing_charges" ADD CONSTRAINT "billing_charges_amounts"
  CHECK ("qty" >= 1 AND "rate_paise" >= 0 AND "gst_rate_bp" BETWEEN 0 AND 10000);
ALTER TABLE "billing_charges" ADD CONSTRAINT "billing_charges_billed_has_invoice"
  CHECK (("status" = 'BILLED') = ("invoice_id" IS NOT NULL));

ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_amounts"
  CHECK ("gross_paise" >= 0 AND "discount_paise" >= 0 AND "discount_paise" <= "gross_paise"
    AND "taxable_paise" = "gross_paise" - "discount_paise" AND "gst_paise" >= 0
    AND "net_paise" = "taxable_paise" + "gst_paise" + "round_off_paise"
    AND "round_off_paise" BETWEEN -49 AND 50 AND "net_paise" >= 0);
-- never more paid than the bill; never more refunded than paid
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_paid"
  CHECK ("paid_paise" >= 0 AND "paid_paise" <= "net_paise" AND "refunded_paise" >= 0 AND "refunded_paise" <= "paid_paise");
-- a number exactly when the bill was finalized (a cancelled draft has none)
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_number"
  CHECK (("invoice_no" IS NOT NULL) = ("finalized_at" IS NOT NULL) AND ("status" <> 'FINAL' OR "invoice_no" IS NOT NULL));
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_cancel"
  CHECK (("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL AND "cancel_reason" IS NOT NULL));

ALTER TABLE "billing_invoice_lines" ADD CONSTRAINT "billing_invoice_lines_amounts"
  CHECK ("qty" >= 1 AND "rate_paise" >= 0 AND "gross_paise" = "qty" * "rate_paise"
    AND "discount_paise" BETWEEN 0 AND "gross_paise" AND "taxable_paise" = "gross_paise" - "discount_paise"
    AND "gst_rate_bp" BETWEEN 0 AND 10000 AND "gst_paise" >= 0 AND "amount_paise" = "taxable_paise" + "gst_paise");

ALTER TABLE "billing_discount_requests" ADD CONSTRAINT "billing_discount_requests_amounts"
  CHECK ("amount_paise" > 0 AND "basis_points" BETWEEN 1 AND 10000);
ALTER TABLE "billing_discount_requests" ADD CONSTRAINT "billing_discount_requests_decider"
  CHECK (("status" = 'PENDING') = ("decided_by_id" IS NULL) AND "decided_by_id" IS DISTINCT FROM "requested_by_id");

ALTER TABLE "billing_cashier_shifts" ADD CONSTRAINT "billing_cashier_shifts_amounts"
  CHECK ("opening_cash_paise" >= 0 AND ("status" = 'OPEN') = ("closed_at" IS NULL));
ALTER TABLE "billing_cashier_shifts" ADD CONSTRAINT "billing_cashier_shifts_approver"
  CHECK ("approved_by_id" IS DISTINCT FROM "user_id");

ALTER TABLE "billing_payments" ADD CONSTRAINT "billing_payments_amount" CHECK ("amount_paise" > 0);
ALTER TABLE "billing_refunds" ADD CONSTRAINT "billing_refunds_amount" CHECK ("amount_paise" > 0);
-- two people: the approver is never the requester; a paid refund has its number
ALTER TABLE "billing_refunds" ADD CONSTRAINT "billing_refunds_two_people"
  CHECK ("decided_by_id" IS DISTINCT FROM "requested_by_id"
    AND ("status" = 'REQUESTED') = ("decided_by_id" IS NULL)
    AND ("status" = 'PAID') = ("refund_no" IS NOT NULL AND "paid_at" IS NOT NULL));
ALTER TABLE "billing_credit_notes" ADD CONSTRAINT "billing_credit_notes_amount" CHECK ("amount_paise" >= 0);

-- A final or cancelled bill's lines never change (spec BR-07): the service checks it, this trigger makes sure.
CREATE FUNCTION billing_lines_only_on_draft() RETURNS trigger AS $$
BEGIN
  IF (SELECT status FROM billing_invoices WHERE id = COALESCE(NEW.invoice_id, OLD.invoice_id)) <> 'DRAFT' THEN
    RAISE EXCEPTION 'billing_invoice_lines: the bill is no longer a draft' USING ERRCODE = 'check_violation';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER billing_invoice_lines_draft_only
  BEFORE INSERT OR UPDATE OR DELETE ON "billing_invoice_lines"
  FOR EACH ROW EXECUTE FUNCTION billing_lines_only_on_draft();

-- Billing numbers follow spec M08 (GST allows 16 characters): OP/26-27/0000001, RC/, RF/, CN/. The old default series
-- (INV, RCP, RFD) are switched only while still unused, so a number already given is never re-formatted.
UPDATE "core_number_sequences" SET "prefix" = 'OP', "padding" = 7, "short_fy" = true
  WHERE "doc_type" = 'INVOICE' AND "prefix" = 'INV' AND "next_value" = 1;
UPDATE "core_number_sequences" SET "prefix" = 'RC', "padding" = 7, "short_fy" = true
  WHERE "doc_type" = 'RECEIPT' AND "prefix" = 'RCP' AND "next_value" = 1;
UPDATE "core_number_sequences" SET "prefix" = 'RF', "padding" = 7, "short_fy" = true
  WHERE "doc_type" = 'REFUND' AND "prefix" = 'RFD' AND "next_value" = 1;
