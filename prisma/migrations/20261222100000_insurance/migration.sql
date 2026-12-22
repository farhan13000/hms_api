-- CreateEnum
CREATE TYPE "BillingInsurancePayerType" AS ENUM ('INSURER', 'TPA', 'PMJAY', 'CGHS', 'ECHS', 'STATE_SCHEME');

-- CreateEnum
CREATE TYPE "BillingInsuranceChannel" AS ENUM ('NHCX', 'TMS', 'PORTAL', 'EMAIL');

-- CreateEnum
CREATE TYPE "BillingPreauthStatus" AS ENUM ('DRAFT', 'SENT', 'QUERY', 'APPROVED', 'ENHANCEMENT_SENT', 'FINAL_SENT', 'FINAL_APPROVED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BillingClaimStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'QUERY', 'SETTLED', 'SHORT_PAID', 'REJECTED', 'APPEALED', 'WRITTEN_OFF', 'RECOVERED', 'CANCELLED');

-- AlterTable
ALTER TABLE "billing_invoices" ADD COLUMN     "payer_share_paise" BIGINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "billing_tariffs" ADD COLUMN     "insurance_payer_id" UUID;

-- AlterTable
ALTER TABLE "billing_packages" ADD COLUMN     "insurance_payer_id" UUID;

-- CreateTable
CREATE TABLE "billing_insurance_payers" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "BillingInsurancePayerType" NOT NULL,
    "channel" "BillingInsuranceChannel" NOT NULL DEFAULT 'PORTAL',
    "gstin" TEXT,
    "claim_days" INTEGER NOT NULL DEFAULT 30,
    "tds_bp" INTEGER NOT NULL DEFAULT 1000,
    "preauth_docs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "claim_docs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_insurance_payers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_insurance_policies" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "payer_id" UUID NOT NULL,
    "tpa_id" UUID,
    "policy_no" TEXT NOT NULL,
    "member_id" TEXT,
    "holder_name" TEXT,
    "valid_from" DATE,
    "valid_to" DATE,
    "sum_insured_paise" BIGINT,
    "room_rent_cap_paise" BIGINT,
    "proportionate" BOOLEAN NOT NULL DEFAULT true,
    "copay_bp" INTEGER NOT NULL DEFAULT 0,
    "cashless" BOOLEAN NOT NULL DEFAULT true,
    "exclusions" JSONB NOT NULL DEFAULT '[]',
    "eligibility_notes" TEXT,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_insurance_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_preauths" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "status" "BillingPreauthStatus" NOT NULL DEFAULT 'DRAFT',
    "payer_ref" TEXT,
    "icd10" TEXT,
    "procedure" TEXT,
    "estimate_paise" BIGINT NOT NULL,
    "approved_paise" BIGINT NOT NULL DEFAULT 0,
    "query_from" "BillingPreauthStatus",
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_preauths_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_preauth_events" (
    "id" UUID NOT NULL,
    "preauth_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "from_status" "BillingPreauthStatus",
    "to_status" "BillingPreauthStatus" NOT NULL,
    "amount_paise" BIGINT,
    "note" TEXT,
    "actor_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_preauth_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_insurance_documents" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "preauth_id" UUID,
    "claim_id" UUID,
    "kind" TEXT NOT NULL,
    "file_key" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "uploaded_by_id" UUID NOT NULL,
    "uploaded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_insurance_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_claims" (
    "id" UUID NOT NULL,
    "claim_no" TEXT NOT NULL,
    "account_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "payer_id" UUID NOT NULL,
    "status" "BillingClaimStatus" NOT NULL DEFAULT 'DRAFT',
    "expected_paise" BIGINT NOT NULL,
    "absorbed_paise" BIGINT NOT NULL DEFAULT 0,
    "settled_paise" BIGINT NOT NULL DEFAULT 0,
    "tds_paise" BIGINT NOT NULL DEFAULT 0,
    "written_off_paise" BIGINT NOT NULL DEFAULT 0,
    "recovered_paise" BIGINT NOT NULL DEFAULT 0,
    "payer_ref" TEXT,
    "due_by" DATE NOT NULL,
    "submitted_at" TIMESTAMPTZ(3),
    "query_from" "BillingClaimStatus",
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_claims_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_claim_events" (
    "id" UUID NOT NULL,
    "claim_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "from_status" "BillingClaimStatus",
    "to_status" "BillingClaimStatus" NOT NULL,
    "amount_paise" BIGINT,
    "note" TEXT,
    "actor_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_claim_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_claim_settlements" (
    "id" UUID NOT NULL,
    "claim_id" UUID NOT NULL,
    "utr" TEXT NOT NULL,
    "paid_on" DATE NOT NULL,
    "gross_paise" BIGINT NOT NULL,
    "tds_paise" BIGINT NOT NULL DEFAULT 0,
    "net_paise" BIGINT NOT NULL,
    "deductions" JSONB NOT NULL DEFAULT '[]',
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_claim_settlements_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_insurance_payers_code_key" ON "billing_insurance_payers"("code");

-- CreateIndex
CREATE UNIQUE INDEX "billing_insurance_policies_account_id_key" ON "billing_insurance_policies"("account_id");

-- CreateIndex
CREATE INDEX "billing_insurance_policies_payer_id_idx" ON "billing_insurance_policies"("payer_id");

-- CreateIndex
CREATE INDEX "billing_preauths_account_id_created_at_idx" ON "billing_preauths"("account_id", "created_at");

-- CreateIndex
CREATE INDEX "billing_preauth_events_preauth_id_at_idx" ON "billing_preauth_events"("preauth_id", "at");

-- CreateIndex
CREATE INDEX "billing_insurance_documents_account_id_idx" ON "billing_insurance_documents"("account_id");

-- CreateIndex
CREATE INDEX "billing_insurance_documents_claim_id_idx" ON "billing_insurance_documents"("claim_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_claims_claim_no_key" ON "billing_claims"("claim_no");

-- CreateIndex
CREATE INDEX "billing_claims_payer_id_status_idx" ON "billing_claims"("payer_id", "status");

-- CreateIndex
CREATE INDEX "billing_claims_account_id_idx" ON "billing_claims"("account_id");

-- CreateIndex
CREATE INDEX "billing_claim_events_claim_id_at_idx" ON "billing_claim_events"("claim_id", "at");

-- CreateIndex
CREATE INDEX "billing_claim_settlements_paid_on_idx" ON "billing_claim_settlements"("paid_on");

-- CreateIndex
CREATE UNIQUE INDEX "billing_claim_settlements_claim_id_utr_key" ON "billing_claim_settlements"("claim_id", "utr");

-- AddForeignKey
ALTER TABLE "billing_tariffs" ADD CONSTRAINT "billing_tariffs_insurance_payer_id_fkey" FOREIGN KEY ("insurance_payer_id") REFERENCES "billing_insurance_payers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_packages" ADD CONSTRAINT "billing_packages_insurance_payer_id_fkey" FOREIGN KEY ("insurance_payer_id") REFERENCES "billing_insurance_payers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_insurance_policies" ADD CONSTRAINT "billing_insurance_policies_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "billing_ip_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_insurance_policies" ADD CONSTRAINT "billing_insurance_policies_payer_id_fkey" FOREIGN KEY ("payer_id") REFERENCES "billing_insurance_payers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_insurance_policies" ADD CONSTRAINT "billing_insurance_policies_tpa_id_fkey" FOREIGN KEY ("tpa_id") REFERENCES "billing_insurance_payers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_preauths" ADD CONSTRAINT "billing_preauths_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "billing_ip_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_preauth_events" ADD CONSTRAINT "billing_preauth_events_preauth_id_fkey" FOREIGN KEY ("preauth_id") REFERENCES "billing_preauths"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_insurance_documents" ADD CONSTRAINT "billing_insurance_documents_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "billing_ip_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_insurance_documents" ADD CONSTRAINT "billing_insurance_documents_preauth_id_fkey" FOREIGN KEY ("preauth_id") REFERENCES "billing_preauths"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_insurance_documents" ADD CONSTRAINT "billing_insurance_documents_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "billing_claims"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_claims" ADD CONSTRAINT "billing_claims_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "billing_ip_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_claims" ADD CONSTRAINT "billing_claims_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "billing_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_claims" ADD CONSTRAINT "billing_claims_payer_id_fkey" FOREIGN KEY ("payer_id") REFERENCES "billing_insurance_payers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_claim_events" ADD CONSTRAINT "billing_claim_events_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "billing_claims"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_claim_settlements" ADD CONSTRAINT "billing_claim_settlements_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "billing_claims"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---- hand-written (A15): money rules the database itself enforces ----------------------------------------------

-- the insurer's share of a bill is never negative nor more than the bill
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_payer_share"
  CHECK ("payer_share_paise" >= 0 AND "payer_share_paise" <= "net_paise");

ALTER TABLE "billing_insurance_payers" ADD CONSTRAINT "billing_insurance_payers_terms"
  CHECK ("claim_days" BETWEEN 0 AND 365 AND "tds_bp" BETWEEN 0 AND 10000);

ALTER TABLE "billing_insurance_policies" ADD CONSTRAINT "billing_insurance_policies_amounts"
  CHECK ("copay_bp" BETWEEN 0 AND 10000
     AND ("sum_insured_paise" IS NULL OR "sum_insured_paise" > 0)
     AND ("room_rent_cap_paise" IS NULL OR "room_rent_cap_paise" > 0)
     AND ("valid_to" IS NULL OR "valid_from" IS NULL OR "valid_to" >= "valid_from"));

ALTER TABLE "billing_preauths" ADD CONSTRAINT "billing_preauths_amounts"
  CHECK ("estimate_paise" > 0 AND "approved_paise" >= 0);

-- a claim is never closed for more than was asked
ALTER TABLE "billing_claims" ADD CONSTRAINT "billing_claims_amounts"
  CHECK ("expected_paise" > 0 AND "absorbed_paise" >= 0 AND "settled_paise" >= 0 AND "tds_paise" >= 0
     AND "written_off_paise" >= 0 AND "recovered_paise" >= 0
     AND "settled_paise" + "written_off_paise" + "recovered_paise" <= "expected_paise");

-- a remittance adds up: net = gross - TDS
ALTER TABLE "billing_claim_settlements" ADD CONSTRAINT "billing_claim_settlements_amounts"
  CHECK ("gross_paise" > 0 AND "tds_paise" >= 0 AND "net_paise" = "gross_paise" - "tds_paise");

-- at most one live pre-authorisation per stay, and one live claim per bill
CREATE UNIQUE INDEX "billing_preauths_one_live" ON "billing_preauths" ("account_id")
  WHERE "status" NOT IN ('REJECTED', 'CANCELLED');
CREATE UNIQUE INDEX "billing_claims_one_live" ON "billing_claims" ("invoice_id")
  WHERE "status" <> 'CANCELLED';
