-- CreateEnum
CREATE TYPE "BillingPaymentKind" AS ENUM ('PAYMENT', 'DEPOSIT');

-- CreateEnum
CREATE TYPE "BillingIpAccountStatus" AS ENUM ('OPEN', 'FINALISED', 'SETTLED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "BillingInvoiceKind" ADD VALUE 'IP';
ALTER TYPE "BillingInvoiceKind" ADD VALUE 'CORPORATE';

-- AlterTable
ALTER TABLE "billing_charges" ADD COLUMN     "admission_id" UUID;

-- AlterTable
ALTER TABLE "billing_invoices" ADD COLUMN     "admission_id" UUID,
ADD COLUMN     "corporate_id" UUID;

-- AlterTable
ALTER TABLE "billing_invoice_lines" ADD COLUMN     "list_amount_paise" BIGINT,
ADD COLUMN     "package_included" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "billing_payments" ADD COLUMN     "account_id" UUID,
ADD COLUMN     "kind" "BillingPaymentKind" NOT NULL DEFAULT 'PAYMENT',
ALTER COLUMN "invoice_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "billing_refunds" ADD COLUMN     "account_id" UUID,
ALTER COLUMN "invoice_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "billing_corporates" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "gstin" TEXT,
    "address" TEXT,
    "credit_limit_paise" BIGINT NOT NULL DEFAULT 0,
    "credit_days" INTEGER NOT NULL DEFAULT 30,
    "exclusions" JSONB NOT NULL DEFAULT '[]',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_corporates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_tariffs" (
    "id" UUID NOT NULL,
    "service_id" UUID NOT NULL,
    "bed_category" "IpdBedCategory",
    "corporate_id" UUID,
    "rate_paise" BIGINT NOT NULL,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_tariffs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_packages" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "stay_days" INTEGER NOT NULL,
    "bed_category" "IpdBedCategory",
    "inclusions" JSONB NOT NULL DEFAULT '[]',
    "exclusions" JSONB NOT NULL DEFAULT '[]',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_packages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_ip_accounts" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "ip_no" TEXT NOT NULL,
    "corporate_id" UUID,
    "package_id" UUID,
    "package_charge_ref" TEXT,
    "status" "BillingIpAccountStatus" NOT NULL DEFAULT 'OPEN',
    "finalised_at" TIMESTAMPTZ(3),
    "finalised_by_id" UUID,
    "credit_override_reason" TEXT,
    "settled_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_ip_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_deposit_adjustments" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "reversed_at" TIMESTAMPTZ(3),
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_deposit_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_corporates_code_key" ON "billing_corporates"("code");

-- CreateIndex
CREATE INDEX "billing_tariffs_service_id_effective_from_idx" ON "billing_tariffs"("service_id", "effective_from");

-- CreateIndex
CREATE UNIQUE INDEX "billing_packages_code_key" ON "billing_packages"("code");

-- CreateIndex
CREATE UNIQUE INDEX "billing_ip_accounts_admission_id_key" ON "billing_ip_accounts"("admission_id");

-- CreateIndex
CREATE INDEX "billing_ip_accounts_patient_id_idx" ON "billing_ip_accounts"("patient_id");

-- CreateIndex
CREATE INDEX "billing_ip_accounts_status_idx" ON "billing_ip_accounts"("status");

-- CreateIndex
CREATE INDEX "billing_ip_accounts_corporate_id_idx" ON "billing_ip_accounts"("corporate_id");

-- CreateIndex
CREATE INDEX "billing_deposit_adjustments_account_id_idx" ON "billing_deposit_adjustments"("account_id");

-- CreateIndex
CREATE INDEX "billing_deposit_adjustments_payment_id_idx" ON "billing_deposit_adjustments"("payment_id");

-- CreateIndex
CREATE INDEX "billing_deposit_adjustments_invoice_id_idx" ON "billing_deposit_adjustments"("invoice_id");

-- CreateIndex
CREATE INDEX "billing_charges_admission_id_status_idx" ON "billing_charges"("admission_id", "status");

-- CreateIndex
CREATE INDEX "billing_invoices_admission_id_idx" ON "billing_invoices"("admission_id");

-- CreateIndex
CREATE INDEX "billing_invoices_corporate_id_status_idx" ON "billing_invoices"("corporate_id", "status");

-- CreateIndex
CREATE INDEX "billing_payments_account_id_idx" ON "billing_payments"("account_id");

-- CreateIndex
CREATE INDEX "billing_refunds_account_id_idx" ON "billing_refunds"("account_id");

-- AddForeignKey
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_corporate_id_fkey" FOREIGN KEY ("corporate_id") REFERENCES "billing_corporates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_payments" ADD CONSTRAINT "billing_payments_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "billing_ip_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_refunds" ADD CONSTRAINT "billing_refunds_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "billing_ip_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_tariffs" ADD CONSTRAINT "billing_tariffs_corporate_id_fkey" FOREIGN KEY ("corporate_id") REFERENCES "billing_corporates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_ip_accounts" ADD CONSTRAINT "billing_ip_accounts_corporate_id_fkey" FOREIGN KEY ("corporate_id") REFERENCES "billing_corporates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_ip_accounts" ADD CONSTRAINT "billing_ip_accounts_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "billing_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_deposit_adjustments" ADD CONSTRAINT "billing_deposit_adjustments_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "billing_ip_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_deposit_adjustments" ADD CONSTRAINT "billing_deposit_adjustments_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "billing_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_deposit_adjustments" ADD CONSTRAINT "billing_deposit_adjustments_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "billing_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---- hand-written (A14) -------------------------------------------------------------------------------------------
-- A payment is against a bill; a deposit is on an inpatient account; never both.
ALTER TABLE "billing_payments" ADD CONSTRAINT "billing_payments_target" CHECK (
  ("kind" = 'PAYMENT' AND "invoice_id" IS NOT NULL AND "account_id" IS NULL)
  OR ("kind" = 'DEPOSIT' AND "account_id" IS NOT NULL AND "invoice_id" IS NULL));
-- A refund gives back a bill's payment or an inpatient deposit.
ALTER TABLE "billing_refunds" ADD CONSTRAINT "billing_refunds_target"
  CHECK (("invoice_id" IS NULL) <> ("account_id" IS NULL));
ALTER TABLE "billing_deposit_adjustments" ADD CONSTRAINT "billing_deposit_adjustments_amount"
  CHECK ("amount_paise" > 0);
-- Inpatient bills carry the admission; only the company's share carries the company. (kind::text: a new enum
-- value cannot be used as a literal in the transaction that adds it.)
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_inpatient" CHECK (
  ("kind"::text IN ('IP', 'CORPORATE')) = ("admission_id" IS NOT NULL)
  AND ("kind"::text = 'CORPORATE') = ("corporate_id" IS NOT NULL));
-- A line covered by the package is billed at ₹0 and remembers what it would have cost.
ALTER TABLE "billing_invoice_lines" ADD CONSTRAINT "billing_invoice_lines_package" CHECK (
  NOT "package_included" OR ("rate_paise" = 0 AND "list_amount_paise" IS NOT NULL AND "list_amount_paise" >= 0));
ALTER TABLE "billing_corporates" ADD CONSTRAINT "billing_corporates_terms"
  CHECK ("credit_limit_paise" >= 0 AND "credit_days" BETWEEN 0 AND 365);
ALTER TABLE "billing_tariffs" ADD CONSTRAINT "billing_tariffs_values"
  CHECK ("rate_paise" >= 0 AND ("effective_to" IS NULL OR "effective_to" >= "effective_from"));
ALTER TABLE "billing_packages" ADD CONSTRAINT "billing_packages_values"
  CHECK ("amount_paise" >= 0 AND "stay_days" BETWEEN 1 AND 365);
ALTER TABLE "billing_ip_accounts" ADD CONSTRAINT "billing_ip_accounts_dates" CHECK (
  ("status" = 'OPEN') = ("finalised_at" IS NULL) AND ("status" = 'SETTLED') = ("settled_at" IS NOT NULL));

-- Open question 55: inpatient charges made before A14 (consultant visits, ward medicines) get their admission:
-- the patient's stay during which the charge was made.
UPDATE "billing_charges" c SET "admission_id" = a."id"
FROM "ipd_admissions" a
WHERE c."admission_id" IS NULL
  AND c."source_module" IN ('IPD_VISIT', 'PHARMACY_IP')
  AND c."patient_id" = a."patient_id"
  AND c."created_at" >= a."admitted_at"
  AND c."created_at" <= COALESCE(a."discharged_at", now());
