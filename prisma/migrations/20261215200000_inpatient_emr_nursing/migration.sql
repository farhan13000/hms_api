-- CreateEnum
CREATE TYPE "EmrOrderCategory" AS ENUM ('MEDICATION', 'LAB', 'RADIOLOGY', 'PROCEDURE', 'DIET', 'NURSING');

-- CreateEnum
CREATE TYPE "EmrOrderPriority" AS ENUM ('ROUTINE', 'URGENT', 'STAT');

-- CreateEnum
CREATE TYPE "EmrOrderStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'CANCELLED', 'DISCONTINUED');

-- CreateEnum
CREATE TYPE "EmrIpNoteType" AS ENUM ('PROGRESS', 'CONSULTANT_VISIT', 'REFERRAL');

-- CreateEnum
CREATE TYPE "EmrDeathStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'APPROVED');

-- CreateEnum
CREATE TYPE "EmrDeathManner" AS ENUM ('NATURAL', 'ACCIDENT', 'SUICIDE', 'HOMICIDE', 'PENDING_INVESTIGATION');

-- CreateEnum
CREATE TYPE "NursingRiskKind" AS ENUM ('MORSE', 'BRADEN');

-- CreateEnum
CREATE TYPE "NursingIoDirection" AS ENUM ('INTAKE', 'OUTPUT');

-- CreateEnum
CREATE TYPE "NursingShift" AS ENUM ('MORNING', 'EVENING', 'NIGHT');

-- CreateEnum
CREATE TYPE "NursingTaskStatus" AS ENUM ('OPEN', 'DONE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "NursingDoseStatus" AS ENUM ('DUE', 'GIVEN', 'HELD', 'REFUSED', 'CANCELLED');

-- AlterTable
ALTER TABLE "emr_vitals" ADD COLUMN     "admission_id" UUID,
ADD COLUMN     "consciousness" TEXT,
ADD COLUMN     "news2" INTEGER,
ADD COLUMN     "on_oxygen" BOOLEAN,
ALTER COLUMN "visit_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "emr_orders" (
    "id" UUID NOT NULL,
    "order_no" TEXT NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "category" "EmrOrderCategory" NOT NULL,
    "priority" "EmrOrderPriority" NOT NULL DEFAULT 'ROUTINE',
    "status" "EmrOrderStatus" NOT NULL DEFAULT 'ACTIVE',
    "title" TEXT NOT NULL,
    "code" TEXT,
    "every_hours" INTEGER,
    "details" JSONB,
    "note" TEXT NOT NULL DEFAULT '',
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "stop_at" TIMESTAMPTZ(3),
    "warnings" JSONB,
    "ordered_by_id" UUID NOT NULL,
    "stopped_by_id" UUID,
    "stopped_at" TIMESTAMPTZ(3),
    "stop_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "emr_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emr_medication_orders" (
    "order_id" UUID NOT NULL,
    "stock_item_id" UUID,
    "drug_name" TEXT NOT NULL,
    "generic_name" TEXT NOT NULL,
    "dose" DECIMAL(10,3) NOT NULL,
    "dose_unit" TEXT NOT NULL,
    "route" "EmrRxRoute" NOT NULL,
    "frequency" TEXT NOT NULL,
    "prn" BOOLEAN NOT NULL DEFAULT false,
    "timing" "EmrRxTiming" NOT NULL DEFAULT 'ANY_TIME',
    "duration_days" INTEGER,
    "instructions" TEXT NOT NULL DEFAULT '',
    "high_risk" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "emr_medication_orders_pkey" PRIMARY KEY ("order_id")
);

-- CreateTable
CREATE TABLE "emr_ip_notes" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "type" "EmrIpNoteType" NOT NULL,
    "subjective" TEXT NOT NULL DEFAULT '',
    "objective" TEXT NOT NULL DEFAULT '',
    "assessment" TEXT NOT NULL DEFAULT '',
    "plan" TEXT NOT NULL DEFAULT '',
    "refer_to_department_id" UUID,
    "refer_to_doctor_id" UUID,
    "doctor_id" UUID,
    "event_at" TIMESTAMPTZ(3) NOT NULL,
    "status" "EmrDocStatus" NOT NULL DEFAULT 'DRAFT',
    "author_id" UUID NOT NULL,
    "signed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "emr_ip_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emr_ip_note_addenda" (
    "id" UUID NOT NULL,
    "note_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "author_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "emr_ip_note_addenda_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emr_discharge_summaries" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "status" "EmrDocStatus" NOT NULL DEFAULT 'DRAFT',
    "final_diagnosis" TEXT NOT NULL DEFAULT '',
    "icd10_code" TEXT,
    "other_diagnoses" TEXT NOT NULL DEFAULT '',
    "presenting_complaints" TEXT NOT NULL DEFAULT '',
    "procedures" TEXT NOT NULL DEFAULT '',
    "investigations" TEXT NOT NULL DEFAULT '',
    "hospital_course" TEXT NOT NULL DEFAULT '',
    "condition_at_discharge" TEXT NOT NULL DEFAULT '',
    "medications" JSONB NOT NULL DEFAULT '[]',
    "advice_en" TEXT NOT NULL DEFAULT '',
    "advice_hi" TEXT NOT NULL DEFAULT '',
    "follow_up_date" DATE,
    "follow_up_note" TEXT NOT NULL DEFAULT '',
    "created_by_id" UUID NOT NULL,
    "updated_by_id" UUID NOT NULL,
    "signed_by_id" UUID,
    "signed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "emr_discharge_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emr_discharge_summary_addenda" (
    "id" UUID NOT NULL,
    "summary_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "author_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "emr_discharge_summary_addenda_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emr_death_records" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "status" "EmrDeathStatus" NOT NULL DEFAULT 'DRAFT',
    "death_at" TIMESTAMPTZ(3),
    "cause_a" TEXT NOT NULL DEFAULT '',
    "interval_a" TEXT NOT NULL DEFAULT '',
    "cause_b" TEXT NOT NULL DEFAULT '',
    "interval_b" TEXT NOT NULL DEFAULT '',
    "cause_c" TEXT NOT NULL DEFAULT '',
    "interval_c" TEXT NOT NULL DEFAULT '',
    "other_conditions" TEXT NOT NULL DEFAULT '',
    "manner" "EmrDeathManner" NOT NULL DEFAULT 'NATURAL',
    "pregnancy_related" BOOLEAN,
    "autopsy" BOOLEAN NOT NULL DEFAULT false,
    "summary" TEXT NOT NULL DEFAULT '',
    "created_by_id" UUID NOT NULL,
    "updated_by_id" UUID NOT NULL,
    "submitted_by_id" UUID,
    "submitted_at" TIMESTAMPTZ(3),
    "approved_by_id" UUID,
    "approved_at" TIMESTAMPTZ(3),
    "return_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "emr_death_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nursing_assessments" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "data" JSONB NOT NULL,
    "created_by_id" UUID NOT NULL,
    "updated_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "nursing_assessments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nursing_risk_scores" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "kind" "NursingRiskKind" NOT NULL,
    "items" JSONB NOT NULL,
    "score" INTEGER NOT NULL,
    "level" TEXT NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nursing_risk_scores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nursing_io_entries" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "direction" "NursingIoDirection" NOT NULL,
    "kind" TEXT NOT NULL,
    "volume_ml" INTEGER NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "at" TIMESTAMPTZ(3) NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nursing_io_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nursing_notes" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "shift" "NursingShift" NOT NULL,
    "text" TEXT NOT NULL,
    "event_at" TIMESTAMPTZ(3) NOT NULL,
    "late_entry" BOOLEAN NOT NULL DEFAULT false,
    "author_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nursing_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nursing_handovers" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "shift" "NursingShift" NOT NULL,
    "situation" TEXT NOT NULL,
    "background" TEXT NOT NULL DEFAULT '',
    "assessment" TEXT NOT NULL DEFAULT '',
    "recommendation" TEXT NOT NULL DEFAULT '',
    "given_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nursing_handovers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nursing_tasks" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "order_id" UUID,
    "title" TEXT NOT NULL,
    "due_at" TIMESTAMPTZ(3),
    "status" "NursingTaskStatus" NOT NULL DEFAULT 'OPEN',
    "note" TEXT NOT NULL DEFAULT '',
    "done_by_id" UUID,
    "done_at" TIMESTAMPTZ(3),
    "cancel_reason" TEXT,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "nursing_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nursing_mar_doses" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "scheduled_at" TIMESTAMPTZ(3) NOT NULL,
    "dose" DECIMAL(10,3) NOT NULL,
    "prn" BOOLEAN NOT NULL DEFAULT false,
    "status" "NursingDoseStatus" NOT NULL DEFAULT 'DUE',
    "given_at" TIMESTAMPTZ(3),
    "dose_given" DECIMAL(10,3),
    "scanned_code" TEXT,
    "patient_scan_ok" BOOLEAN,
    "drug_scan_ok" BOOLEAN,
    "late" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "recorded_by_id" UUID,
    "witness_by_id" UUID,
    "recorded_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nursing_mar_doses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "emr_orders_order_no_key" ON "emr_orders"("order_no");

-- CreateIndex
CREATE INDEX "emr_orders_admission_id_status_idx" ON "emr_orders"("admission_id", "status");

-- CreateIndex
CREATE INDEX "emr_orders_patient_id_created_at_idx" ON "emr_orders"("patient_id", "created_at");

-- CreateIndex
CREATE INDEX "emr_ip_notes_admission_id_event_at_idx" ON "emr_ip_notes"("admission_id", "event_at");

-- CreateIndex
CREATE INDEX "emr_ip_note_addenda_note_id_at_idx" ON "emr_ip_note_addenda"("note_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "emr_discharge_summaries_admission_id_key" ON "emr_discharge_summaries"("admission_id");

-- CreateIndex
CREATE INDEX "emr_discharge_summary_addenda_summary_id_at_idx" ON "emr_discharge_summary_addenda"("summary_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "emr_death_records_admission_id_key" ON "emr_death_records"("admission_id");

-- CreateIndex
CREATE UNIQUE INDEX "nursing_assessments_admission_id_key" ON "nursing_assessments"("admission_id");

-- CreateIndex
CREATE INDEX "nursing_risk_scores_admission_id_kind_at_idx" ON "nursing_risk_scores"("admission_id", "kind", "at");

-- CreateIndex
CREATE INDEX "nursing_io_entries_admission_id_at_idx" ON "nursing_io_entries"("admission_id", "at");

-- CreateIndex
CREATE INDEX "nursing_notes_admission_id_event_at_idx" ON "nursing_notes"("admission_id", "event_at");

-- CreateIndex
CREATE INDEX "nursing_handovers_admission_id_created_at_idx" ON "nursing_handovers"("admission_id", "created_at");

-- CreateIndex
CREATE INDEX "nursing_tasks_admission_id_status_idx" ON "nursing_tasks"("admission_id", "status");

-- CreateIndex
CREATE INDEX "nursing_mar_doses_admission_id_scheduled_at_idx" ON "nursing_mar_doses"("admission_id", "scheduled_at");

-- CreateIndex
CREATE UNIQUE INDEX "nursing_mar_doses_order_id_scheduled_at_key" ON "nursing_mar_doses"("order_id", "scheduled_at");

-- CreateIndex
CREATE INDEX "emr_vitals_admission_id_at_idx" ON "emr_vitals"("admission_id", "at");

-- AddForeignKey
ALTER TABLE "emr_medication_orders" ADD CONSTRAINT "emr_medication_orders_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "emr_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "emr_ip_note_addenda" ADD CONSTRAINT "emr_ip_note_addenda_note_id_fkey" FOREIGN KEY ("note_id") REFERENCES "emr_ip_notes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "emr_discharge_summary_addenda" ADD CONSTRAINT "emr_discharge_summary_addenda_summary_id_fkey" FOREIGN KEY ("summary_id") REFERENCES "emr_discharge_summaries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ============================================================================================
-- Hand-written (A12): one-of keys, value checks, and the locks that make signed records final.
-- ============================================================================================

-- Vitals belong to an OPD visit or an IPD admission, never both, never neither.
ALTER TABLE "emr_vitals" ADD CONSTRAINT "emr_vitals_visit_or_admission"
  CHECK (("visit_id" IS NULL) <> ("admission_id" IS NULL));
ALTER TABLE "emr_vitals" ADD CONSTRAINT "emr_vitals_news2_inputs"
  CHECK (("consciousness" IS NULL OR "consciousness" IN ('A', 'C', 'V', 'P', 'U')) AND ("news2" IS NULL OR "news2" BETWEEN 0 AND 20));

ALTER TABLE "emr_orders" ADD CONSTRAINT "emr_orders_values"
  CHECK (length(trim("title")) > 0
     AND ("every_hours" IS NULL OR "every_hours" BETWEEN 1 AND 24)
     AND ("stop_at" IS NULL OR "stop_at" >= "start_at")
     AND (("status" IN ('CANCELLED', 'DISCONTINUED')) = ("stopped_at" IS NOT NULL AND "stopped_by_id" IS NOT NULL AND "stop_reason" IS NOT NULL)));
ALTER TABLE "emr_medication_orders" ADD CONSTRAINT "emr_medication_orders_values"
  CHECK ("dose" > 0 AND ("duration_days" IS NULL OR "duration_days" BETWEEN 1 AND 365));

ALTER TABLE "emr_ip_notes" ADD CONSTRAINT "emr_ip_notes_signed"
  CHECK (("status" = 'SIGNED') = ("signed_at" IS NOT NULL));
ALTER TABLE "emr_discharge_summaries" ADD CONSTRAINT "emr_discharge_summaries_signed"
  CHECK (("status" = 'SIGNED') = ("signed_at" IS NOT NULL AND "signed_by_id" IS NOT NULL AND length(trim("final_diagnosis")) > 0));
ALTER TABLE "emr_ip_note_addenda" ADD CONSTRAINT "emr_ip_note_addenda_text"
  CHECK (length(trim("text")) > 0 AND length(trim("reason")) >= 3);
ALTER TABLE "emr_discharge_summary_addenda" ADD CONSTRAINT "emr_discharge_summary_addenda_text"
  CHECK (length(trim("text")) > 0 AND length(trim("reason")) >= 3);

-- A death record is approved by someone other than the person who submitted it.
ALTER TABLE "emr_death_records" ADD CONSTRAINT "emr_death_records_approval"
  CHECK (("status" = 'DRAFT' OR ("submitted_at" IS NOT NULL AND "submitted_by_id" IS NOT NULL AND "death_at" IS NOT NULL AND length(trim("cause_a")) > 0))
     AND (("status" = 'APPROVED') = ("approved_at" IS NOT NULL AND "approved_by_id" IS NOT NULL))
     AND ("approved_by_id" IS NULL OR "approved_by_id" <> "submitted_by_id"));

ALTER TABLE "nursing_risk_scores" ADD CONSTRAINT "nursing_risk_scores_values" CHECK ("score" >= 0);
ALTER TABLE "nursing_io_entries" ADD CONSTRAINT "nursing_io_entries_values" CHECK ("volume_ml" BETWEEN 1 AND 20000);
ALTER TABLE "nursing_notes" ADD CONSTRAINT "nursing_notes_text" CHECK (length(trim("text")) > 0);
ALTER TABLE "nursing_handovers" ADD CONSTRAINT "nursing_handovers_text" CHECK (length(trim("situation")) > 0);
ALTER TABLE "nursing_tasks" ADD CONSTRAINT "nursing_tasks_values"
  CHECK (length(trim("title")) > 0
     AND (("status" = 'DONE') = ("done_at" IS NOT NULL AND "done_by_id" IS NOT NULL))
     AND (("status" = 'CANCELLED') = ("cancel_reason" IS NOT NULL)));
ALTER TABLE "nursing_mar_doses" ADD CONSTRAINT "nursing_mar_doses_values"
  CHECK ("dose" > 0
     AND (("status" = 'GIVEN') = ("given_at" IS NOT NULL AND "dose_given" IS NOT NULL AND "recorded_by_id" IS NOT NULL))
     AND ("status" NOT IN ('HELD', 'REFUSED') OR ("reason" IS NOT NULL AND "recorded_by_id" IS NOT NULL))
     AND ("witness_by_id" IS NULL OR "witness_by_id" <> "recorded_by_id"));

-- Signed IP notes and discharge summaries are never changed or deleted (A09's function).
CREATE TRIGGER emr_ip_notes_locked
  BEFORE UPDATE OR DELETE ON "emr_ip_notes"
  FOR EACH ROW EXECUTE FUNCTION emr_signed_locked();
CREATE TRIGGER emr_discharge_summaries_locked
  BEFORE UPDATE OR DELETE ON "emr_discharge_summaries"
  FOR EACH ROW EXECUTE FUNCTION emr_signed_locked();

-- An approved death record is final.
CREATE FUNCTION emr_death_locked() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'APPROVED' THEN
    RAISE EXCEPTION 'emr_death_records: an approved record is never changed or deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'emr_death_records: rows are never deleted' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER emr_death_records_locked
  BEFORE UPDATE OR DELETE ON "emr_death_records"
  FOR EACH ROW EXECUTE FUNCTION emr_death_locked();

-- A recorded dose (given / held / refused) is final; corrections are a new note, never an edit.
CREATE FUNCTION nursing_dose_locked() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'nursing_mar_doses: rows are never deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" <> 'DUE' THEN
    RAISE EXCEPTION 'nursing_mar_doses: a recorded dose is never changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER nursing_mar_doses_locked
  BEFORE UPDATE OR DELETE ON "nursing_mar_doses"
  FOR EACH ROW EXECUTE FUNCTION nursing_dose_locked();

-- Append-only clinical records (A09's function).
CREATE TRIGGER emr_ip_note_addenda_append_only
  BEFORE UPDATE OR DELETE ON "emr_ip_note_addenda"
  FOR EACH ROW EXECUTE FUNCTION emr_append_only();
CREATE TRIGGER emr_discharge_summary_addenda_append_only
  BEFORE UPDATE OR DELETE ON "emr_discharge_summary_addenda"
  FOR EACH ROW EXECUTE FUNCTION emr_append_only();
CREATE TRIGGER nursing_notes_append_only
  BEFORE UPDATE OR DELETE ON "nursing_notes"
  FOR EACH ROW EXECUTE FUNCTION emr_append_only();
CREATE TRIGGER nursing_handovers_append_only
  BEFORE UPDATE OR DELETE ON "nursing_handovers"
  FOR EACH ROW EXECUTE FUNCTION emr_append_only();
CREATE TRIGGER nursing_io_entries_append_only
  BEFORE UPDATE OR DELETE ON "nursing_io_entries"
  FOR EACH ROW EXECUTE FUNCTION emr_append_only();
CREATE TRIGGER nursing_risk_scores_append_only
  BEFORE UPDATE OR DELETE ON "nursing_risk_scores"
  FOR EACH ROW EXECUTE FUNCTION emr_append_only();
