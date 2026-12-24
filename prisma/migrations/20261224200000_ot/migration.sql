-- CreateEnum
CREATE TYPE "OtSide" AS ENUM ('L', 'R', 'BILATERAL', 'NA');

-- CreateEnum
CREATE TYPE "OtAnaesthesiaType" AS ENUM ('GA', 'SA', 'EPIDURAL', 'BLOCK', 'LA', 'MAC');

-- CreateEnum
CREATE TYPE "OtPriority" AS ENUM ('ELECTIVE', 'URGENT', 'EMERGENCY');

-- CreateEnum
CREATE TYPE "OtCaseStatus" AS ENUM ('REQUESTED', 'SCHEDULED', 'PRE_OP_READY', 'IN_OT', 'PACU', 'DONE', 'POSTPONED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OtChecklistStage" AS ENUM ('SIGN_IN', 'TIME_OUT', 'SIGN_OUT');

-- CreateEnum
CREATE TYPE "OtPacFitness" AS ENUM ('FIT', 'FIT_WITH_RISK', 'UNFIT');

-- CreateEnum
CREATE TYPE "OtAnaesthesiaKind" AS ENUM ('DRUG', 'VITALS', 'AIRWAY', 'FLUID', 'BLOOD', 'LOSS', 'EVENT');

-- CreateEnum
CREATE TYPE "OtCountKind" AS ENUM ('SWAB', 'NEEDLE', 'INSTRUMENT', 'SET', 'OTHER');

-- CreateEnum
CREATE TYPE "OtPacuDestination" AS ENUM ('WARD', 'ICU');

-- CreateEnum
CREATE TYPE "OtAddendumRecord" AS ENUM ('CHECKLIST', 'ANAESTHESIA');

-- AlterEnum
ALTER TYPE "StockLedgerType" ADD VALUE 'OT_USE';

-- AlterTable
ALTER TABLE "stock_stores" ADD COLUMN     "is_consignment" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "ot_theatres" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "complex" TEXT NOT NULL DEFAULT 'MAIN',
    "emergency_reserved" BOOLEAN NOT NULL DEFAULT false,
    "store_id" UUID,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ot_theatres_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_procedures" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "side_required" BOOLEAN NOT NULL DEFAULT true,
    "default_minutes" INTEGER NOT NULL DEFAULT 60,
    "implant_expected" BOOLEAN NOT NULL DEFAULT false,
    "surgeon_service_id" UUID,
    "anaesthetist_service_id" UUID,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ot_procedures_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_privileges" (
    "id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "procedure_id" UUID NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ot_privileges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_cases" (
    "id" UUID NOT NULL,
    "case_no" TEXT NOT NULL,
    "patient_id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "procedure_id" UUID NOT NULL,
    "procedure_detail" TEXT NOT NULL DEFAULT '',
    "diagnosis" TEXT NOT NULL DEFAULT '',
    "side" "OtSide" NOT NULL,
    "surgeon_id" UUID NOT NULL,
    "assistant" TEXT,
    "anaesthetist_id" UUID,
    "anaesthesia_type" "OtAnaesthesiaType" NOT NULL,
    "priority" "OtPriority" NOT NULL DEFAULT 'ELECTIVE',
    "status" "OtCaseStatus" NOT NULL DEFAULT 'REQUESTED',
    "theatre_id" UUID,
    "sched_start" TIMESTAMPTZ(3),
    "sched_end" TIMESTAMPTZ(3),
    "expected_minutes" INTEGER NOT NULL,
    "requirements" TEXT NOT NULL DEFAULT '',
    "emr_order_id" UUID,
    "emergency_override" JSONB,
    "in_ot_at" TIMESTAMPTZ(3),
    "induction_at" TIMESTAMPTZ(3),
    "incision_at" TIMESTAMPTZ(3),
    "closure_at" TIMESTAMPTZ(3),
    "out_at" TIMESTAMPTZ(3),
    "pacu_out_at" TIMESTAMPTZ(3),
    "pacu_destination" "OtPacuDestination",
    "handover" JSONB,
    "pacu_discharged_by_id" UUID,
    "anaesthesia_signed_by_id" UUID,
    "anaesthesia_signed_at" TIMESTAMPTZ(3),
    "reason" TEXT,
    "requested_by_id" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ot_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_pacs" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "asa" INTEGER NOT NULL,
    "asa_emergency" BOOLEAN NOT NULL DEFAULT false,
    "airway" JSONB NOT NULL,
    "comorbidities" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "investigations" TEXT NOT NULL DEFAULT '',
    "plan" TEXT NOT NULL DEFAULT '',
    "fitness" "OtPacFitness" NOT NULL,
    "valid_till" DATE NOT NULL,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ot_pacs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_preops" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "items" JSONB NOT NULL,
    "complete" BOOLEAN NOT NULL,
    "by_id" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ot_preops_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_checklists" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "stage" "OtChecklistStage" NOT NULL,
    "items" JSONB NOT NULL,
    "team" JSONB NOT NULL,
    "completed_by_id" UUID NOT NULL,
    "completed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ot_checklists_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_anaesthesia_entries" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "kind" "OtAnaesthesiaKind" NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "data" JSONB NOT NULL,
    "by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ot_anaesthesia_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_notes" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ot_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_counts" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "kind" "OtCountKind" NOT NULL,
    "item" TEXT NOT NULL,
    "start_qty" INTEGER NOT NULL,
    "added_qty" INTEGER NOT NULL DEFAULT 0,
    "final_qty" INTEGER,
    "by_id" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ot_counts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_specimens" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "description" TEXT NOT NULL,
    "site" TEXT,
    "histopathology" BOOLEAN NOT NULL DEFAULT true,
    "labelled" BOOLEAN NOT NULL DEFAULT true,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ot_specimens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_implants" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "lot" TEXT NOT NULL,
    "serial" TEXT,
    "udi" TEXT,
    "gtin" TEXT,
    "manual" BOOLEAN NOT NULL DEFAULT false,
    "verified_by_id" UUID,
    "sticker_file_key" TEXT,
    "store_id" UUID NOT NULL,
    "consignment" BOOLEAN NOT NULL DEFAULT false,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ot_implants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_consumption" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "picks" JSONB NOT NULL,
    "note" TEXT,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ot_consumption_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_pacu_entries" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "aldrete" JSONB NOT NULL,
    "aldrete_total" INTEGER NOT NULL,
    "pain" INTEGER NOT NULL,
    "vitals" JSONB,
    "note" TEXT,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ot_pacu_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ot_addenda" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "record" "OtAddendumRecord" NOT NULL,
    "stage" "OtChecklistStage",
    "text" TEXT NOT NULL,
    "by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ot_addenda_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ot_theatres_code_key" ON "ot_theatres"("code");

-- CreateIndex
CREATE UNIQUE INDEX "ot_procedures_code_key" ON "ot_procedures"("code");

-- CreateIndex
CREATE UNIQUE INDEX "ot_privileges_doctor_id_procedure_id_key" ON "ot_privileges"("doctor_id", "procedure_id");

-- CreateIndex
CREATE UNIQUE INDEX "ot_cases_case_no_key" ON "ot_cases"("case_no");

-- CreateIndex
CREATE INDEX "ot_cases_theatre_id_sched_start_idx" ON "ot_cases"("theatre_id", "sched_start");

-- CreateIndex
CREATE INDEX "ot_cases_surgeon_id_sched_start_idx" ON "ot_cases"("surgeon_id", "sched_start");

-- CreateIndex
CREATE INDEX "ot_cases_anaesthetist_id_sched_start_idx" ON "ot_cases"("anaesthetist_id", "sched_start");

-- CreateIndex
CREATE INDEX "ot_cases_patient_id_idx" ON "ot_cases"("patient_id");

-- CreateIndex
CREATE INDEX "ot_cases_admission_id_idx" ON "ot_cases"("admission_id");

-- CreateIndex
CREATE INDEX "ot_cases_status_idx" ON "ot_cases"("status");

-- CreateIndex
CREATE INDEX "ot_pacs_case_id_at_idx" ON "ot_pacs"("case_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "ot_preops_case_id_key" ON "ot_preops"("case_id");

-- CreateIndex
CREATE UNIQUE INDEX "ot_checklists_case_id_stage_key" ON "ot_checklists"("case_id", "stage");

-- CreateIndex
CREATE INDEX "ot_anaesthesia_entries_case_id_at_idx" ON "ot_anaesthesia_entries"("case_id", "at");

-- CreateIndex
CREATE INDEX "ot_notes_case_id_at_idx" ON "ot_notes"("case_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "ot_counts_case_id_kind_item_key" ON "ot_counts"("case_id", "kind", "item");

-- CreateIndex
CREATE INDEX "ot_specimens_case_id_idx" ON "ot_specimens"("case_id");

-- CreateIndex
CREATE INDEX "ot_implants_lot_serial_idx" ON "ot_implants"("lot", "serial");

-- CreateIndex
CREATE INDEX "ot_implants_case_id_idx" ON "ot_implants"("case_id");

-- CreateIndex
CREATE INDEX "ot_implants_patient_id_idx" ON "ot_implants"("patient_id");

-- CreateIndex
CREATE UNIQUE INDEX "ot_implants_item_id_lot_serial_key" ON "ot_implants"("item_id", "lot", "serial");

-- CreateIndex
CREATE INDEX "ot_consumption_case_id_idx" ON "ot_consumption"("case_id");

-- CreateIndex
CREATE INDEX "ot_pacu_entries_case_id_at_idx" ON "ot_pacu_entries"("case_id", "at");

-- CreateIndex
CREATE INDEX "ot_addenda_case_id_idx" ON "ot_addenda"("case_id");

-- AddForeignKey
ALTER TABLE "ot_privileges" ADD CONSTRAINT "ot_privileges_procedure_id_fkey" FOREIGN KEY ("procedure_id") REFERENCES "ot_procedures"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_cases" ADD CONSTRAINT "ot_cases_procedure_id_fkey" FOREIGN KEY ("procedure_id") REFERENCES "ot_procedures"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_cases" ADD CONSTRAINT "ot_cases_theatre_id_fkey" FOREIGN KEY ("theatre_id") REFERENCES "ot_theatres"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_pacs" ADD CONSTRAINT "ot_pacs_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_preops" ADD CONSTRAINT "ot_preops_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_checklists" ADD CONSTRAINT "ot_checklists_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_anaesthesia_entries" ADD CONSTRAINT "ot_anaesthesia_entries_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_notes" ADD CONSTRAINT "ot_notes_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_counts" ADD CONSTRAINT "ot_counts_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_specimens" ADD CONSTRAINT "ot_specimens_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_implants" ADD CONSTRAINT "ot_implants_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_consumption" ADD CONSTRAINT "ot_consumption_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_pacu_entries" ADD CONSTRAINT "ot_pacu_entries_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ot_addenda" ADD CONSTRAINT "ot_addenda_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ot_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written (A20): value checks
ALTER TABLE "ot_procedures" ADD CONSTRAINT "ot_procedures_minutes_positive" CHECK ("default_minutes" > 0);
ALTER TABLE "ot_cases" ADD CONSTRAINT "ot_cases_minutes_positive" CHECK ("expected_minutes" > 0);
ALTER TABLE "ot_cases" ADD CONSTRAINT "ot_cases_sched_order" CHECK ("sched_end" IS NULL OR "sched_end" > "sched_start");
ALTER TABLE "ot_pacs" ADD CONSTRAINT "ot_pacs_asa_range" CHECK ("asa" BETWEEN 1 AND 6);
ALTER TABLE "ot_counts" ADD CONSTRAINT "ot_counts_qty_nonnegative"
  CHECK ("start_qty" >= 0 AND "added_qty" >= 0 AND ("final_qty" IS NULL OR "final_qty" >= 0));
ALTER TABLE "ot_consumption" ADD CONSTRAINT "ot_consumption_qty_positive" CHECK ("qty" > 0);
ALTER TABLE "ot_pacu_entries" ADD CONSTRAINT "ot_pacu_scores_range"
  CHECK ("aldrete_total" BETWEEN 0 AND 10 AND "pain" BETWEEN 0 AND 10);

-- Hand-written (A20): the WHO checklist stages and the anaesthesia record entries are written once (spec BR-19);
-- corrections go in ot_addenda.
CREATE OR REPLACE FUNCTION ot_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only (use an addendum)', TG_TABLE_NAME USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ot_checklists_append_only BEFORE UPDATE OR DELETE ON "ot_checklists"
  FOR EACH ROW EXECUTE FUNCTION ot_append_only();
CREATE TRIGGER ot_anaesthesia_append_only BEFORE UPDATE OR DELETE ON "ot_anaesthesia_entries"
  FOR EACH ROW EXECUTE FUNCTION ot_append_only();
CREATE TRIGGER ot_addenda_append_only BEFORE UPDATE OR DELETE ON "ot_addenda"
  FOR EACH ROW EXECUTE FUNCTION ot_append_only();
