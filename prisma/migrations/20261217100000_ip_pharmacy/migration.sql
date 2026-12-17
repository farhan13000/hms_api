-- CreateEnum
CREATE TYPE "StockStoreType" AS ENUM ('MAIN', 'IP', 'WARD', 'OT', 'ICU', 'ER');

-- CreateEnum
CREATE TYPE "PharmacyReviewStatus" AS ENUM ('VERIFIED', 'QUERY');

-- CreateEnum
CREATE TYPE "PharmacyIndentType" AS ENUM ('PATIENT', 'CART_FILL', 'FLOOR_STOCK', 'CRASH_CART', 'TRANSFER');

-- CreateEnum
CREATE TYPE "PharmacyIndentStatus" AS ENUM ('RAISED', 'PICKED', 'CHECKED', 'DISPATCHED', 'RECEIVED', 'PARTIAL', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PharmacyPriority" AS ENUM ('STAT', 'URGENT', 'ROUTINE');

-- CreateEnum
CREATE TYPE "PharmacyPickResolution" AS ENUM ('RESTOCKED', 'LOST');

-- CreateEnum
CREATE TYPE "PharmacyReturnKind" AS ENUM ('WARD', 'DISCHARGE');

-- CreateEnum
CREATE TYPE "PharmacyReturnStatus" AS ENUM ('REQUESTED', 'ACCEPTED', 'REJECTED');

-- CreateEnum
CREATE TYPE "PharmacyReturnCondition" AS ENUM ('RESALEABLE', 'QUARANTINE', 'DAMAGED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "StockLedgerType" ADD VALUE 'ISSUE';
ALTER TYPE "StockLedgerType" ADD VALUE 'TRANSFER_OUT';
ALTER TYPE "StockLedgerType" ADD VALUE 'TRANSFER_IN';
ALTER TYPE "StockLedgerType" ADD VALUE 'WARD_USE';
ALTER TYPE "StockLedgerType" ADD VALUE 'WASTAGE';

-- AlterEnum
ALTER TYPE "StockSchedule" ADD VALUE 'NDPS';

-- AlterTable
ALTER TABLE "billing_charges" ADD COLUMN     "credited_qty" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "stock_stores" ADD COLUMN     "has_controlled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "is_active" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "type" "StockStoreType" NOT NULL DEFAULT 'MAIN',
ADD COLUMN     "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "ward_id" UUID;

-- CreateTable
CREATE TABLE "billing_charge_credits" (
    "id" UUID NOT NULL,
    "charge_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "source_module" TEXT NOT NULL,
    "source_ref" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_charge_credits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_order_reviews" (
    "order_id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "status" "PharmacyReviewStatus" NOT NULL,
    "item_id" UUID,
    "units_per_dose" INTEGER NOT NULL DEFAULT 1,
    "note" TEXT NOT NULL DEFAULT '',
    "query_text" TEXT,
    "answer_text" TEXT,
    "answered_by_id" UUID,
    "answered_at" TIMESTAMPTZ(3),
    "reviewed_by_id" UUID NOT NULL,
    "reviewed_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "pharmacy_order_reviews_pkey" PRIMARY KEY ("order_id")
);

-- CreateTable
CREATE TABLE "pharmacy_indents" (
    "id" UUID NOT NULL,
    "indent_no" TEXT NOT NULL,
    "type" "PharmacyIndentType" NOT NULL,
    "status" "PharmacyIndentStatus" NOT NULL DEFAULT 'RAISED',
    "priority" "PharmacyPriority" NOT NULL DEFAULT 'ROUTINE',
    "from_store_id" UUID NOT NULL,
    "to_store_id" UUID,
    "ward_id" UUID,
    "admission_id" UUID,
    "patient_id" UUID,
    "cart_fill_date" DATE,
    "note" TEXT NOT NULL DEFAULT '',
    "raised_by_id" UUID NOT NULL,
    "picked_by_id" UUID,
    "picked_at" TIMESTAMPTZ(3),
    "checked_by_id" UUID,
    "checked_at" TIMESTAMPTZ(3),
    "dispatched_by_id" UUID,
    "dispatched_at" TIMESTAMPTZ(3),
    "witness_by_id" UUID,
    "received_by_id" UUID,
    "received_at" TIMESTAMPTZ(3),
    "cancel_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "pharmacy_indents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_indent_lines" (
    "id" UUID NOT NULL,
    "indent_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "order_id" UUID,
    "qty" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL,

    CONSTRAINT "pharmacy_indent_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_indent_picks" (
    "id" UUID NOT NULL,
    "indent_id" UUID NOT NULL,
    "line_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "received_qty" INTEGER,
    "resolution" "PharmacyPickResolution",
    "resolve_reason" TEXT,
    "resolved_by_id" UUID,
    "resolved_at" TIMESTAMPTZ(3),
    "returned_qty" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "pharmacy_indent_picks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_ip_returns" (
    "id" UUID NOT NULL,
    "return_no" TEXT NOT NULL,
    "kind" "PharmacyReturnKind" NOT NULL,
    "status" "PharmacyReturnStatus" NOT NULL DEFAULT 'REQUESTED',
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "requested_by_id" UUID NOT NULL,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "reject_reason" TEXT,
    "credit_paise" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pharmacy_ip_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_ip_return_lines" (
    "id" UUID NOT NULL,
    "return_id" UUID NOT NULL,
    "pick_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "accepted_qty" INTEGER,
    "condition" "PharmacyReturnCondition",

    CONSTRAINT "pharmacy_ip_return_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_par_levels" (
    "store_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "par_qty" INTEGER NOT NULL,
    "updated_by_id" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "pharmacy_par_levels_pkey" PRIMARY KEY ("store_id","item_id")
);

-- CreateTable
CREATE TABLE "pharmacy_controlled_entries" (
    "id" UUID NOT NULL,
    "ref_type" TEXT NOT NULL,
    "ref_id" TEXT NOT NULL,
    "patient_id" UUID,
    "patient_name" TEXT,
    "ward" TEXT,
    "prescriber_name" TEXT,
    "prescriber_reg_no" TEXT,
    "sign_by_id" UUID NOT NULL,
    "witness_by_id" UUID,
    "remarks" TEXT,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pharmacy_controlled_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "billing_charge_credits_charge_id_idx" ON "billing_charge_credits"("charge_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_charge_credits_source_module_source_ref_key" ON "billing_charge_credits"("source_module", "source_ref");

-- CreateIndex
CREATE INDEX "pharmacy_order_reviews_admission_id_idx" ON "pharmacy_order_reviews"("admission_id");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_indents_indent_no_key" ON "pharmacy_indents"("indent_no");

-- CreateIndex
CREATE INDEX "pharmacy_indents_status_priority_idx" ON "pharmacy_indents"("status", "priority");

-- CreateIndex
CREATE INDEX "pharmacy_indents_ward_id_status_idx" ON "pharmacy_indents"("ward_id", "status");

-- CreateIndex
CREATE INDEX "pharmacy_indents_admission_id_idx" ON "pharmacy_indents"("admission_id");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_indents_admission_id_cart_fill_date_key" ON "pharmacy_indents"("admission_id", "cart_fill_date");

-- CreateIndex
CREATE INDEX "pharmacy_indent_lines_indent_id_idx" ON "pharmacy_indent_lines"("indent_id");

-- CreateIndex
CREATE INDEX "pharmacy_indent_lines_order_id_idx" ON "pharmacy_indent_lines"("order_id");

-- CreateIndex
CREATE INDEX "pharmacy_indent_picks_indent_id_idx" ON "pharmacy_indent_picks"("indent_id");

-- CreateIndex
CREATE INDEX "pharmacy_indent_picks_line_id_idx" ON "pharmacy_indent_picks"("line_id");

-- CreateIndex
CREATE INDEX "pharmacy_indent_picks_batch_id_idx" ON "pharmacy_indent_picks"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_ip_returns_return_no_key" ON "pharmacy_ip_returns"("return_no");

-- CreateIndex
CREATE INDEX "pharmacy_ip_returns_admission_id_status_idx" ON "pharmacy_ip_returns"("admission_id", "status");

-- CreateIndex
CREATE INDEX "pharmacy_ip_returns_status_kind_idx" ON "pharmacy_ip_returns"("status", "kind");

-- CreateIndex
CREATE INDEX "pharmacy_ip_return_lines_return_id_idx" ON "pharmacy_ip_return_lines"("return_id");

-- CreateIndex
CREATE INDEX "pharmacy_ip_return_lines_pick_id_idx" ON "pharmacy_ip_return_lines"("pick_id");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_controlled_entries_ref_type_ref_id_key" ON "pharmacy_controlled_entries"("ref_type", "ref_id");

-- CreateIndex
CREATE INDEX "stock_stores_ward_id_idx" ON "stock_stores"("ward_id");

-- AddForeignKey
ALTER TABLE "billing_charge_credits" ADD CONSTRAINT "billing_charge_credits_charge_id_fkey" FOREIGN KEY ("charge_id") REFERENCES "billing_charges"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_indent_lines" ADD CONSTRAINT "pharmacy_indent_lines_indent_id_fkey" FOREIGN KEY ("indent_id") REFERENCES "pharmacy_indents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_indent_picks" ADD CONSTRAINT "pharmacy_indent_picks_indent_id_fkey" FOREIGN KEY ("indent_id") REFERENCES "pharmacy_indents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_indent_picks" ADD CONSTRAINT "pharmacy_indent_picks_line_id_fkey" FOREIGN KEY ("line_id") REFERENCES "pharmacy_indent_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_ip_return_lines" ADD CONSTRAINT "pharmacy_ip_return_lines_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "pharmacy_ip_returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_ip_return_lines" ADD CONSTRAINT "pharmacy_ip_return_lines_pick_id_fkey" FOREIGN KEY ("pick_id") REFERENCES "pharmacy_indent_picks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------------------------
-- Hand-written (A13): rules the database enforces as well as the service.
-- ---------------------------------------------------------------------------------------------------------------
-- the seeded main store keeps its type
UPDATE "stock_stores" SET "type" = 'MAIN' WHERE "is_main";
ALTER TABLE "stock_stores" ADD CONSTRAINT "stock_stores_ward_has_ward"
  CHECK (("type" = 'WARD') = ("ward_id" IS NOT NULL));

-- an open charge can give back at most what it charged
ALTER TABLE "billing_charges" ADD CONSTRAINT "billing_charges_credited"
  CHECK ("credited_qty" >= 0 AND "credited_qty" <= "qty");
ALTER TABLE "billing_charge_credits" ADD CONSTRAINT "billing_charge_credits_amounts"
  CHECK ("qty" >= 1 AND "amount_paise" >= 0);

ALTER TABLE "pharmacy_order_reviews" ADD CONSTRAINT "pharmacy_order_reviews_units"
  CHECK ("units_per_dose" BETWEEN 1 AND 100);
ALTER TABLE "pharmacy_indent_lines" ADD CONSTRAINT "pharmacy_indent_lines_qty" CHECK ("qty" >= 1);
-- received and returned units never exceed what was picked / received
ALTER TABLE "pharmacy_indent_picks" ADD CONSTRAINT "pharmacy_indent_picks_qty"
  CHECK ("qty" >= 1
         AND ("received_qty" IS NULL OR "received_qty" BETWEEN 0 AND "qty")
         AND "returned_qty" >= 0 AND "returned_qty" <= COALESCE("received_qty", 0));
ALTER TABLE "pharmacy_ip_return_lines" ADD CONSTRAINT "pharmacy_ip_return_lines_qty"
  CHECK ("qty" >= 1 AND ("accepted_qty" IS NULL OR "accepted_qty" BETWEEN 0 AND "qty"));
ALTER TABLE "pharmacy_ip_returns" ADD CONSTRAINT "pharmacy_ip_returns_credit" CHECK ("credit_paise" >= 0);
ALTER TABLE "pharmacy_par_levels" ADD CONSTRAINT "pharmacy_par_levels_qty" CHECK ("par_qty" >= 0);
-- patient issues have a patient; store deliveries have a receiving store
ALTER TABLE "pharmacy_indents" ADD CONSTRAINT "pharmacy_indents_target" CHECK (
  ("type" IN ('PATIENT', 'CART_FILL') AND "admission_id" IS NOT NULL AND "patient_id" IS NOT NULL AND "to_store_id" IS NULL)
  OR ("type" NOT IN ('PATIENT', 'CART_FILL') AND "to_store_id" IS NOT NULL AND "admission_id" IS NULL));

-- controlled register details are never edited or deleted (same rule as the stock ledger)
CREATE TRIGGER pharmacy_controlled_entries_append_only
  BEFORE UPDATE OR DELETE ON "pharmacy_controlled_entries"
  FOR EACH ROW EXECUTE FUNCTION stock_append_only();
