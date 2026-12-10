-- Added by hand (A05): trigram matching for fuzzy name search (index patient_patients_search_name_trgm_idx).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- CreateEnum
CREATE TYPE "PatientStatus" AS ENUM ('PRE_REGISTERED', 'ACTIVE', 'MERGED', 'INACTIVE', 'DECEASED');

-- CreateEnum
CREATE TYPE "PatientTitle" AS ENUM ('MR', 'MRS', 'MS', 'MASTER', 'BABY', 'DR');

-- CreateEnum
CREATE TYPE "PatientGender" AS ENUM ('M', 'F', 'OTHER', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "PatientRelativeType" AS ENUM ('FATHER', 'HUSBAND', 'MOTHER', 'GUARDIAN');

-- CreateEnum
CREATE TYPE "PatientCategory" AS ENUM ('GENERAL', 'SENIOR', 'STAFF', 'BPL', 'VIP', 'CORPORATE');

-- CreateEnum
CREATE TYPE "PatientPayer" AS ENUM ('CASH', 'INSURANCE', 'SCHEME', 'CORPORATE');

-- CreateEnum
CREATE TYPE "PatientRegistrationSource" AS ENUM ('COUNTER', 'APP', 'KIOSK', 'ER', 'CALL_CENTRE', 'NEWBORN', 'MIGRATION');

-- CreateEnum
CREATE TYPE "PatientBloodGroup" AS ENUM ('A_POS', 'A_NEG', 'B_POS', 'B_NEG', 'AB_POS', 'AB_NEG', 'O_POS', 'O_NEG');

-- CreateEnum
CREATE TYPE "PatientMaritalStatus" AS ENUM ('SINGLE', 'MARRIED', 'WIDOWED', 'DIVORCED', 'SEPARATED');

-- CreateEnum
CREATE TYPE "PatientAlertSeverity" AS ENUM ('LOW', 'MEDIUM', 'HIGH');

-- CreateTable
CREATE TABLE "patient_patients" (
    "id" UUID NOT NULL,
    "uhid" TEXT NOT NULL,
    "status" "PatientStatus" NOT NULL DEFAULT 'ACTIVE',
    "merged_into_id" UUID,
    "title" "PatientTitle",
    "first_name" TEXT NOT NULL,
    "middle_name" TEXT,
    "last_name" TEXT,
    "search_name" TEXT NOT NULL,
    "gender" "PatientGender" NOT NULL,
    "date_of_birth" DATE NOT NULL,
    "dob_estimated" BOOLEAN NOT NULL DEFAULT false,
    "relative_name" TEXT,
    "relative_type" "PatientRelativeType",
    "mobile" TEXT NOT NULL,
    "alt_mobile" TEXT,
    "email" TEXT,
    "address_line" TEXT,
    "city" TEXT,
    "district" TEXT,
    "state" TEXT,
    "pincode" TEXT,
    "blood_group" "PatientBloodGroup",
    "marital_status" "PatientMaritalStatus",
    "category" "PatientCategory" NOT NULL DEFAULT 'GENERAL',
    "default_payer" "PatientPayer" NOT NULL DEFAULT 'CASH',
    "guardian_name" TEXT,
    "guardian_relation" TEXT,
    "guardian_mobile" TEXT,
    "emergency_contact_name" TEXT,
    "emergency_contact_relation" TEXT,
    "emergency_contact_mobile" TEXT,
    "abha_number" TEXT,
    "is_mlc" BOOLEAN NOT NULL DEFAULT false,
    "photo_file_key" TEXT,
    "profile_complete" BOOLEAN NOT NULL DEFAULT false,
    "registration_source" "PatientRegistrationSource" NOT NULL DEFAULT 'COUNTER',
    "registered_by_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "patient_patients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patient_alerts" (
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "severity" "PatientAlertSeverity" NOT NULL DEFAULT 'MEDIUM',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "patient_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patient_merges" (
    "id" UUID NOT NULL,
    "survivor_id" UUID NOT NULL,
    "merged_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "snapshot_before" JSONB NOT NULL,
    "merged_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "patient_merges_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "patient_patients_uhid_key" ON "patient_patients"("uhid");

-- CreateIndex
CREATE UNIQUE INDEX "patient_patients_abha_number_key" ON "patient_patients"("abha_number");

-- CreateIndex
CREATE INDEX "patient_patients_mobile_idx" ON "patient_patients"("mobile");

-- CreateIndex
CREATE INDEX "patient_patients_date_of_birth_gender_idx" ON "patient_patients"("date_of_birth", "gender");

-- CreateIndex
CREATE INDEX "patient_patients_merged_into_id_idx" ON "patient_patients"("merged_into_id");

-- CreateIndex
CREATE INDEX "patient_patients_search_name_trgm_idx" ON "patient_patients" USING GIN ("search_name" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "patient_alerts_patient_id_is_active_idx" ON "patient_alerts"("patient_id", "is_active");

-- CreateIndex
CREATE INDEX "patient_merges_survivor_id_idx" ON "patient_merges"("survivor_id");

-- CreateIndex
CREATE INDEX "patient_merges_merged_id_idx" ON "patient_merges"("merged_id");

-- AddForeignKey
ALTER TABLE "patient_patients" ADD CONSTRAINT "patient_patients_merged_into_id_fkey" FOREIGN KEY ("merged_into_id") REFERENCES "patient_patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_alerts" ADD CONSTRAINT "patient_alerts_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patient_patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Added by hand (A05): rules the database itself enforces.
ALTER TABLE "patient_patients" ADD CONSTRAINT "patient_patients_mobile_format" CHECK ("mobile" ~ '^[6-9][0-9]{9}$');
ALTER TABLE "patient_patients" ADD CONSTRAINT "patient_patients_pincode_format"
  CHECK ("pincode" IS NULL OR "pincode" ~ '^[0-9]{6}$');
ALTER TABLE "patient_patients" ADD CONSTRAINT "patient_patients_merged_consistent"
  CHECK (("status" = 'MERGED') = ("merged_into_id" IS NOT NULL) AND ("merged_into_id" IS NULL OR "merged_into_id" <> "id"));
ALTER TABLE "patient_patients" ADD CONSTRAINT "patient_patients_version_positive" CHECK ("version" >= 1);
