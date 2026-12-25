-- CreateEnum
CREATE TYPE "StockItemCategory" AS ENUM ('DRUG', 'SURGICAL', 'IMPLANT', 'REAGENT', 'LINEN', 'HOUSEKEEPING', 'STATIONERY', 'ENGINEERING', 'EQUIPMENT');

-- CreateEnum
CREATE TYPE "StockTracking" AS ENUM ('NONE', 'BATCH', 'BATCH_EXPIRY', 'SERIAL');

-- CreateEnum
CREATE TYPE "StockVed" AS ENUM ('V', 'E', 'D');

-- CreateEnum
CREATE TYPE "StockAbc" AS ENUM ('A', 'B', 'C');

-- CreateEnum
CREATE TYPE "StockFsn" AS ENUM ('F', 'S', 'N');

-- CreateEnum
CREATE TYPE "StockGstStatus" AS ENUM ('UNVERIFIED', 'ACTIVE', 'SUSPENDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "StockMsmeType" AS ENUM ('MICRO', 'SMALL', 'MEDIUM');

-- CreateEnum
CREATE TYPE "StockVendorStatus" AS ENUM ('PENDING_KYC', 'ACTIVE', 'BLOCKED');

-- CreateEnum
CREATE TYPE "StockRejectReason" AS ENUM ('SHELF_LIFE', 'DAMAGE', 'SPEC', 'TEMP', 'EXCESS');

-- CreateEnum
CREATE TYPE "MaterialsContractStatus" AS ENUM ('ACTIVE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MaterialsPrSource" AS ENUM ('MANUAL', 'AUTO_REORDER', 'PHARMACY', 'CAPITAL');

-- CreateEnum
CREATE TYPE "MaterialsUrgency" AS ENUM ('ROUTINE', 'URGENT');

-- CreateEnum
CREATE TYPE "MaterialsPrStatus" AS ENUM ('SUBMITTED', 'APPROVED', 'REJECTED', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MaterialsRoute" AS ENUM ('CONTRACT', 'SINGLE_QUOTE', 'RFQ', 'TENDER');

-- CreateEnum
CREATE TYPE "MaterialsRfqStatus" AS ENUM ('OPEN', 'OPENED', 'AWARDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MaterialsTechnical" AS ENUM ('PENDING', 'PASS', 'FAIL');

-- CreateEnum
CREATE TYPE "MaterialsPoType" AS ENUM ('STANDARD', 'CONTRACT', 'EMERGENCY', 'CAPITAL');

-- CreateEnum
CREATE TYPE "MaterialsPoStatus" AS ENUM ('DRAFT', 'APPROVED', 'SENT', 'ACKNOWLEDGED', 'PARTIAL', 'RECEIVED', 'CLOSED', 'SHORT_CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MaterialsInvoiceStatus" AS ENUM ('MATCHED', 'EXCEPTION', 'APPROVED', 'PAID', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MaterialsMatchResult" AS ENUM ('MATCHED', 'QTY_DIFF', 'RATE_DIFF', 'TAX_DIFF', 'NO_GRN');

-- CreateEnum
CREATE TYPE "MaterialsIndentStatus" AS ENUM ('RAISED', 'APPROVED', 'REJECTED', 'PARTIAL', 'ISSUED', 'RECEIVED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MaterialsIssueStatus" AS ENUM ('IN_TRANSIT', 'RECEIVED');

-- CreateEnum
CREATE TYPE "AssetsCriticality" AS ENUM ('CRITICAL', 'HIGH', 'NORMAL');

-- CreateEnum
CREATE TYPE "AssetsAmcType" AS ENUM ('NONE', 'AMC', 'CMC');

-- CreateEnum
CREATE TYPE "AssetsStatus" AS ENUM ('IN_SERVICE', 'DOWN', 'UNDER_REPAIR', 'ON_LOAN', 'CONDEMNED', 'DISPOSED');

-- CreateEnum
CREATE TYPE "AssetsPlanKind" AS ENUM ('PPM', 'CALIBRATION');

-- CreateEnum
CREATE TYPE "AssetsTicketType" AS ENUM ('BREAKDOWN', 'PPM', 'CALIBRATION');

-- CreateEnum
CREATE TYPE "AssetsPriority" AS ENUM ('P1', 'P2', 'P3');

-- CreateEnum
CREATE TYPE "AssetsTicketStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CANCELLED');

-- AlterEnum
ALTER TYPE "StockLedgerType" ADD VALUE 'CONSUME';

-- AlterEnum
ALTER TYPE "StockStoreType" ADD VALUE 'DEPARTMENT';

-- AlterTable
ALTER TABLE "stock_grn_lines" ADD COLUMN     "mfg_date" DATE,
ADD COLUMN     "po_line_id" UUID,
ADD COLUMN     "qc_note" TEXT,
ADD COLUMN     "received_qty" INTEGER,
ADD COLUMN     "reject_reason" "StockRejectReason",
ADD COLUMN     "rejected_qty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "serials" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "shelf_life_override" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "stock_grns" ADD COLUMN     "irn" TEXT,
ADD COLUMN     "po_id" UUID;

-- AlterTable
ALTER TABLE "stock_items" ADD COLUMN     "abc" "StockAbc",
ADD COLUMN     "category" "StockItemCategory" NOT NULL DEFAULT 'DRUG',
ADD COLUMN     "fsn" "StockFsn",
ADD COLUMN     "is_billable" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "is_capital" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "is_consignment" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "lead_days" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "max_level" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "min_shelf_life_pct" INTEGER,
ADD COLUMN     "price_cap_paise" BIGINT,
ADD COLUMN     "purchase_unit" TEXT,
ADD COLUMN     "safety_stock" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "spec" TEXT,
ADD COLUMN     "tracking" "StockTracking" NOT NULL DEFAULT 'BATCH_EXPIRY',
ADD COLUMN     "ved" "StockVed";

-- AlterTable
ALTER TABLE "stock_stores" ADD COLUMN     "department_id" UUID;

-- AlterTable
ALTER TABLE "stock_suppliers" ADD COLUMN     "bank_account_no" TEXT,
ADD COLUMN     "bank_ifsc" TEXT,
ADD COLUMN     "bank_name" TEXT,
ADD COLUMN     "bank_verified" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "bank_verified_at" TIMESTAMPTZ(3),
ADD COLUMN     "bank_verified_by_id" UUID,
ADD COLUMN     "blocked_reason" TEXT,
ADD COLUMN     "code" TEXT,
ADD COLUMN     "gst_checked_at" TIMESTAMPTZ(3),
ADD COLUMN     "gst_status" "StockGstStatus" NOT NULL DEFAULT 'UNVERIFIED',
ADD COLUMN     "licences" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "msme_agreement_days" INTEGER,
ADD COLUMN     "msme_type" "StockMsmeType",
ADD COLUMN     "msme_udyam" TEXT,
ADD COLUMN     "pan" TEXT,
ADD COLUMN     "payment_terms_days" INTEGER NOT NULL DEFAULT 30,
ADD COLUMN     "status" "StockVendorStatus" NOT NULL DEFAULT 'ACTIVE';

-- CreateTable
CREATE TABLE "materials_rate_contracts" (
    "id" UUID NOT NULL,
    "vendor_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "rate_paise" BIGINT NOT NULL,
    "valid_from" DATE NOT NULL,
    "valid_to" DATE NOT NULL,
    "moq" INTEGER NOT NULL DEFAULT 0,
    "lead_days" INTEGER NOT NULL DEFAULT 0,
    "terms" TEXT,
    "status" "MaterialsContractStatus" NOT NULL DEFAULT 'ACTIVE',
    "cancel_reason" TEXT,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "materials_rate_contracts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_requisitions" (
    "id" UUID NOT NULL,
    "pr_no" TEXT NOT NULL,
    "source" "MaterialsPrSource" NOT NULL DEFAULT 'MANUAL',
    "urgency" "MaterialsUrgency" NOT NULL DEFAULT 'ROUTINE',
    "store_id" UUID,
    "department_id" UUID,
    "justification" TEXT,
    "status" "MaterialsPrStatus" NOT NULL DEFAULT 'SUBMITTED',
    "est_value_paise" BIGINT NOT NULL,
    "required_level" INTEGER NOT NULL,
    "requested_by_id" UUID NOT NULL,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "decision_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "materials_requisitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_requisition_lines" (
    "id" UUID NOT NULL,
    "pr_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "est_rate_paise" BIGINT NOT NULL,
    "est_value_paise" BIGINT NOT NULL,
    "route" "MaterialsRoute" NOT NULL,
    "contract_id" UUID,
    "ordered_qty" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "sort_order" INTEGER NOT NULL,

    CONSTRAINT "materials_requisition_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_rfqs" (
    "id" UUID NOT NULL,
    "rfq_no" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "closes_at" TIMESTAMPTZ(3) NOT NULL,
    "status" "MaterialsRfqStatus" NOT NULL DEFAULT 'OPEN',
    "vendor_ids" UUID[],
    "opened_at" TIMESTAMPTZ(3),
    "opened_by_id" UUID,
    "awarded_vendor_id" UUID,
    "deviation_reason" TEXT,
    "awarded_by_id" UUID,
    "awarded_at" TIMESTAMPTZ(3),
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "materials_rfqs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_rfq_lines" (
    "id" UUID NOT NULL,
    "rfq_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "spec" TEXT,
    "pr_line_id" UUID,
    "sort_order" INTEGER NOT NULL,

    CONSTRAINT "materials_rfq_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_quotes" (
    "id" UUID NOT NULL,
    "rfq_id" UUID NOT NULL,
    "vendor_id" UUID NOT NULL,
    "lines" JSONB NOT NULL,
    "total_paise" BIGINT NOT NULL,
    "technical" "MaterialsTechnical" NOT NULL DEFAULT 'PENDING',
    "technical_note" TEXT,
    "entered_by_id" UUID NOT NULL,
    "submitted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "materials_quotes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_pos" (
    "id" UUID NOT NULL,
    "po_no" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "vendor_id" UUID NOT NULL,
    "type" "MaterialsPoType" NOT NULL DEFAULT 'STANDARD',
    "status" "MaterialsPoStatus" NOT NULL DEFAULT 'DRAFT',
    "store_id" UUID NOT NULL,
    "pr_id" UUID,
    "rfq_id" UUID,
    "payment_terms_days" INTEGER NOT NULL,
    "delivery_by" DATE,
    "taxable_paise" BIGINT NOT NULL,
    "gst_paise" BIGINT NOT NULL,
    "total_paise" BIGINT NOT NULL,
    "required_level" INTEGER NOT NULL,
    "note" TEXT,
    "created_by_id" UUID NOT NULL,
    "approved_by_id" UUID,
    "approved_at" TIMESTAMPTZ(3),
    "sent_at" TIMESTAMPTZ(3),
    "acknowledged_at" TIMESTAMPTZ(3),
    "closed_at" TIMESTAMPTZ(3),
    "cancel_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "materials_pos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_po_lines" (
    "id" UUID NOT NULL,
    "po_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "item_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "rate_paise" BIGINT NOT NULL,
    "gst_rate_bp" INTEGER NOT NULL,
    "taxable_paise" BIGINT NOT NULL,
    "gst_paise" BIGINT NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "received_qty" INTEGER NOT NULL DEFAULT 0,
    "invoiced_qty" INTEGER NOT NULL DEFAULT 0,
    "pr_line_id" UUID,
    "contract_id" UUID,

    CONSTRAINT "materials_po_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_po_revisions" (
    "id" UUID NOT NULL,
    "po_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "materials_po_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_invoices" (
    "id" UUID NOT NULL,
    "vendor_id" UUID NOT NULL,
    "invoice_no" TEXT NOT NULL,
    "invoice_date" DATE NOT NULL,
    "irn" TEXT,
    "po_id" UUID NOT NULL,
    "status" "MaterialsInvoiceStatus" NOT NULL,
    "match_result" "MaterialsMatchResult" NOT NULL,
    "taxable_paise" BIGINT NOT NULL,
    "gst_paise" BIGINT NOT NULL,
    "total_paise" BIGINT NOT NULL,
    "due_date" DATE NOT NULL,
    "is_msme" BOOLEAN NOT NULL DEFAULT false,
    "override_reason" TEXT,
    "override_by_id" UUID,
    "approved_by_id" UUID,
    "approved_at" TIMESTAMPTZ(3),
    "paid_on" DATE,
    "utr" TEXT,
    "erp_voucher" TEXT,
    "cancel_reason" TEXT,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "materials_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_invoice_lines" (
    "id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "po_line_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "rate_paise" BIGINT NOT NULL,
    "gst_rate_bp" INTEGER NOT NULL,
    "taxable_paise" BIGINT NOT NULL,
    "gst_paise" BIGINT NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "result" "MaterialsMatchResult" NOT NULL,
    "detail" TEXT,
    "sort_order" INTEGER NOT NULL,

    CONSTRAINT "materials_invoice_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_indents" (
    "id" UUID NOT NULL,
    "indent_no" TEXT NOT NULL,
    "to_store_id" UUID NOT NULL,
    "from_store_id" UUID NOT NULL,
    "urgency" "MaterialsUrgency" NOT NULL DEFAULT 'ROUTINE',
    "status" "MaterialsIndentStatus" NOT NULL DEFAULT 'RAISED',
    "note" TEXT,
    "raised_by_id" UUID NOT NULL,
    "approved_by_id" UUID,
    "approved_at" TIMESTAMPTZ(3),
    "reject_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "materials_indents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_indent_lines" (
    "id" UUID NOT NULL,
    "indent_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "approved_qty" INTEGER,
    "issued_qty" INTEGER NOT NULL DEFAULT 0,
    "received_qty" INTEGER NOT NULL DEFAULT 0,
    "sort_order" INTEGER NOT NULL,

    CONSTRAINT "materials_indent_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_issues" (
    "id" UUID NOT NULL,
    "issue_no" TEXT NOT NULL,
    "indent_id" UUID NOT NULL,
    "status" "MaterialsIssueStatus" NOT NULL DEFAULT 'IN_TRANSIT',
    "issued_by_id" UUID NOT NULL,
    "issued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "received_by_id" UUID,
    "received_at" TIMESTAMPTZ(3),
    "note" TEXT,

    CONSTRAINT "materials_issues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "materials_issue_lines" (
    "id" UUID NOT NULL,
    "issue_id" UUID NOT NULL,
    "indent_line_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "received_qty" INTEGER,

    CONSTRAINT "materials_issue_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assets_assets" (
    "id" UUID NOT NULL,
    "tag" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "asset_type" TEXT NOT NULL,
    "item_id" UUID,
    "grn_id" UUID,
    "make" TEXT,
    "model" TEXT,
    "serial_no" TEXT,
    "location" TEXT,
    "department_id" UUID,
    "criticality" "AssetsCriticality" NOT NULL DEFAULT 'NORMAL',
    "cost_paise" BIGINT,
    "installed_on" DATE,
    "warranty_to" DATE,
    "amc_type" "AssetsAmcType" NOT NULL DEFAULT 'NONE',
    "amc_vendor_id" UUID,
    "amc_to" DATE,
    "status" "AssetsStatus" NOT NULL DEFAULT 'IN_SERVICE',
    "loan_vendor_id" UUID,
    "loan_return_by" DATE,
    "condemn_reason" TEXT,
    "condemn_proposed_by_id" UUID,
    "condemn_proposed_at" TIMESTAMPTZ(3),
    "condemn_approved_by_id" UUID,
    "condemned_at" TIMESTAMPTZ(3),
    "disposed_at" TIMESTAMPTZ(3),
    "disposal_ref" TEXT,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "assets_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assets_plans" (
    "id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "kind" "AssetsPlanKind" NOT NULL,
    "months" INTEGER NOT NULL,
    "checklist" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "next_due" DATE NOT NULL,
    "last_done_on" DATE,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "assets_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assets_tickets" (
    "id" UUID NOT NULL,
    "ticket_no" TEXT NOT NULL,
    "asset_id" UUID NOT NULL,
    "type" "AssetsTicketType" NOT NULL,
    "priority" "AssetsPriority" NOT NULL,
    "status" "AssetsTicketStatus" NOT NULL DEFAULT 'OPEN',
    "symptom" TEXT,
    "plan_id" UUID,
    "due_on" DATE,
    "reported_by_id" UUID NOT NULL,
    "reported_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "assigned_to_id" UUID,
    "responded_at" TIMESTAMPTZ(3),
    "resolved_at" TIMESTAMPTZ(3),
    "resolution" TEXT,
    "standby_asset_id" UUID,
    "vendor_call" TEXT,
    "parts" TEXT,
    "checklist" JSONB,
    "certificate_no" TEXT,
    "took_down" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "assets_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assets_downtimes" (
    "id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "ticket_id" UUID,
    "from" TIMESTAMPTZ(3) NOT NULL,
    "to" TIMESTAMPTZ(3),

    CONSTRAINT "assets_downtimes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "materials_rate_contracts_item_id_valid_to_idx" ON "materials_rate_contracts"("item_id", "valid_to");

-- CreateIndex
CREATE INDEX "materials_rate_contracts_vendor_id_idx" ON "materials_rate_contracts"("vendor_id");

-- CreateIndex
CREATE UNIQUE INDEX "materials_requisitions_pr_no_key" ON "materials_requisitions"("pr_no");

-- CreateIndex
CREATE INDEX "materials_requisitions_status_created_at_idx" ON "materials_requisitions"("status", "created_at");

-- CreateIndex
CREATE INDEX "materials_requisition_lines_pr_id_sort_order_idx" ON "materials_requisition_lines"("pr_id", "sort_order");

-- CreateIndex
CREATE INDEX "materials_requisition_lines_item_id_idx" ON "materials_requisition_lines"("item_id");

-- CreateIndex
CREATE UNIQUE INDEX "materials_rfqs_rfq_no_key" ON "materials_rfqs"("rfq_no");

-- CreateIndex
CREATE INDEX "materials_rfqs_status_closes_at_idx" ON "materials_rfqs"("status", "closes_at");

-- CreateIndex
CREATE INDEX "materials_rfq_lines_rfq_id_sort_order_idx" ON "materials_rfq_lines"("rfq_id", "sort_order");

-- CreateIndex
CREATE UNIQUE INDEX "materials_quotes_rfq_id_vendor_id_key" ON "materials_quotes"("rfq_id", "vendor_id");

-- CreateIndex
CREATE UNIQUE INDEX "materials_pos_po_no_key" ON "materials_pos"("po_no");

-- CreateIndex
CREATE INDEX "materials_pos_status_created_at_idx" ON "materials_pos"("status", "created_at");

-- CreateIndex
CREATE INDEX "materials_pos_vendor_id_idx" ON "materials_pos"("vendor_id");

-- CreateIndex
CREATE INDEX "materials_po_lines_item_id_idx" ON "materials_po_lines"("item_id");

-- CreateIndex
CREATE UNIQUE INDEX "materials_po_lines_po_id_line_no_key" ON "materials_po_lines"("po_id", "line_no");

-- CreateIndex
CREATE UNIQUE INDEX "materials_po_revisions_po_id_version_key" ON "materials_po_revisions"("po_id", "version");

-- CreateIndex
CREATE INDEX "materials_invoices_status_due_date_idx" ON "materials_invoices"("status", "due_date");

-- CreateIndex
CREATE INDEX "materials_invoices_po_id_idx" ON "materials_invoices"("po_id");

-- CreateIndex
CREATE UNIQUE INDEX "materials_invoices_vendor_no_key" ON "materials_invoices"("vendor_id", "invoice_no") WHERE (status <> 'CANCELLED'::"MaterialsInvoiceStatus");

-- CreateIndex
CREATE INDEX "materials_invoice_lines_invoice_id_sort_order_idx" ON "materials_invoice_lines"("invoice_id", "sort_order");

-- CreateIndex
CREATE INDEX "materials_invoice_lines_po_line_id_idx" ON "materials_invoice_lines"("po_line_id");

-- CreateIndex
CREATE UNIQUE INDEX "materials_indents_indent_no_key" ON "materials_indents"("indent_no");

-- CreateIndex
CREATE INDEX "materials_indents_status_created_at_idx" ON "materials_indents"("status", "created_at");

-- CreateIndex
CREATE INDEX "materials_indents_to_store_id_idx" ON "materials_indents"("to_store_id");

-- CreateIndex
CREATE INDEX "materials_indent_lines_indent_id_sort_order_idx" ON "materials_indent_lines"("indent_id", "sort_order");

-- CreateIndex
CREATE UNIQUE INDEX "materials_issues_issue_no_key" ON "materials_issues"("issue_no");

-- CreateIndex
CREATE INDEX "materials_issues_indent_id_idx" ON "materials_issues"("indent_id");

-- CreateIndex
CREATE INDEX "materials_issue_lines_issue_id_idx" ON "materials_issue_lines"("issue_id");

-- CreateIndex
CREATE UNIQUE INDEX "assets_assets_tag_key" ON "assets_assets"("tag");

-- CreateIndex
CREATE UNIQUE INDEX "assets_assets_serial_no_key" ON "assets_assets"("serial_no");

-- CreateIndex
CREATE INDEX "assets_assets_status_idx" ON "assets_assets"("status");

-- CreateIndex
CREATE INDEX "assets_assets_department_id_idx" ON "assets_assets"("department_id");

-- CreateIndex
CREATE INDEX "assets_plans_next_due_idx" ON "assets_plans"("next_due");

-- CreateIndex
CREATE INDEX "assets_plans_asset_id_idx" ON "assets_plans"("asset_id");

-- CreateIndex
CREATE UNIQUE INDEX "assets_tickets_ticket_no_key" ON "assets_tickets"("ticket_no");

-- CreateIndex
CREATE INDEX "assets_tickets_status_priority_idx" ON "assets_tickets"("status", "priority");

-- CreateIndex
CREATE INDEX "assets_tickets_asset_id_reported_at_idx" ON "assets_tickets"("asset_id", "reported_at");

-- CreateIndex
CREATE INDEX "assets_tickets_plan_id_status_idx" ON "assets_tickets"("plan_id", "status");

-- CreateIndex
CREATE INDEX "assets_downtimes_asset_id_from_idx" ON "assets_downtimes"("asset_id", "from");

-- CreateIndex
CREATE INDEX "stock_grns_po_id_idx" ON "stock_grns"("po_id");

-- CreateIndex
CREATE INDEX "stock_items_category_name_idx" ON "stock_items"("category", "name");

-- CreateIndex
CREATE UNIQUE INDEX "stock_suppliers_code_key" ON "stock_suppliers"("code");

-- CreateIndex
CREATE INDEX "stock_suppliers_gstin_idx" ON "stock_suppliers"("gstin");

-- AddForeignKey
ALTER TABLE "materials_requisition_lines" ADD CONSTRAINT "materials_requisition_lines_pr_id_fkey" FOREIGN KEY ("pr_id") REFERENCES "materials_requisitions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "materials_rfq_lines" ADD CONSTRAINT "materials_rfq_lines_rfq_id_fkey" FOREIGN KEY ("rfq_id") REFERENCES "materials_rfqs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "materials_quotes" ADD CONSTRAINT "materials_quotes_rfq_id_fkey" FOREIGN KEY ("rfq_id") REFERENCES "materials_rfqs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "materials_po_lines" ADD CONSTRAINT "materials_po_lines_po_id_fkey" FOREIGN KEY ("po_id") REFERENCES "materials_pos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "materials_po_revisions" ADD CONSTRAINT "materials_po_revisions_po_id_fkey" FOREIGN KEY ("po_id") REFERENCES "materials_pos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "materials_invoice_lines" ADD CONSTRAINT "materials_invoice_lines_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "materials_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "materials_indent_lines" ADD CONSTRAINT "materials_indent_lines_indent_id_fkey" FOREIGN KEY ("indent_id") REFERENCES "materials_indents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "materials_issues" ADD CONSTRAINT "materials_issues_indent_id_fkey" FOREIGN KEY ("indent_id") REFERENCES "materials_indents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "materials_issue_lines" ADD CONSTRAINT "materials_issue_lines_issue_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "materials_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assets_plans" ADD CONSTRAINT "assets_plans_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets_assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assets_tickets" ADD CONSTRAINT "assets_tickets_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets_assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written guards (A22): quantities never go below zero and received / invoiced never pass what was ordered
-- (an amendment may not cut a line below what has already arrived).
ALTER TABLE "materials_po_lines" ADD CONSTRAINT "materials_po_lines_qty_check"
  CHECK (qty > 0 AND received_qty >= 0 AND invoiced_qty >= 0 AND invoiced_qty <= received_qty);
ALTER TABLE "materials_requisition_lines" ADD CONSTRAINT "materials_requisition_lines_qty_check"
  CHECK (qty > 0 AND ordered_qty >= 0);
ALTER TABLE "materials_indent_lines" ADD CONSTRAINT "materials_indent_lines_qty_check"
  CHECK (qty > 0 AND issued_qty >= 0 AND received_qty >= 0 AND received_qty <= issued_qty);
