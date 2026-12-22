-- CreateEnum
CREATE TYPE "LabDepartment" AS ENUM ('BIOCHEM', 'HAEM', 'COAG', 'IMMUNO', 'MICRO', 'HISTO', 'CYTO', 'CLIN_PATH', 'MOLECULAR');

-- CreateEnum
CREATE TYPE "LabSampleType" AS ENUM ('WHOLE_BLOOD', 'SERUM', 'PLASMA', 'URINE', 'STOOL', 'CSF', 'FLUID', 'SWAB', 'OTHER');

-- CreateEnum
CREATE TYPE "LabContainer" AS ENUM ('CITRATE', 'SST', 'PLAIN', 'HEPARIN', 'EDTA', 'FLUORIDE', 'URINE_CUP', 'STOOL_CUP', 'STERILE', 'OTHER');

-- CreateEnum
CREATE TYPE "LabResultType" AS ENUM ('NUMERIC', 'TEXT', 'OPTION', 'FORMULA');

-- CreateEnum
CREATE TYPE "LabRangeSex" AS ENUM ('M', 'F', 'ANY');

-- CreateEnum
CREATE TYPE "LabDeltaKind" AS ENUM ('ABS', 'PCT');

-- CreateEnum
CREATE TYPE "LabPanelType" AS ENUM ('PANEL', 'PROFILE');

-- CreateEnum
CREATE TYPE "LabAnalyzerStatus" AS ENUM ('ONLINE', 'OFFLINE', 'SERVICE');

-- CreateEnum
CREATE TYPE "LabOrderSource" AS ENUM ('OPD', 'WALK_IN', 'IPD');

-- CreateEnum
CREATE TYPE "LabPriority" AS ENUM ('ROUTINE', 'URGENT', 'STAT');

-- CreateEnum
CREATE TYPE "LabLineStatus" AS ENUM ('ACTIVE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LabItemStatus" AS ENUM ('ORDERED', 'COLLECTED', 'RECEIVED', 'RESULTED', 'VERIFIED', 'AUTHORISED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LabSampleStatus" AS ENUM ('LABELLED', 'COLLECTED', 'NOT_COLLECTED', 'RECEIVED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LabRejectReason" AS ENUM ('HAEMOLYSED', 'CLOTTED', 'INSUFFICIENT', 'WRONG_TUBE', 'MISLABELLED', 'DELAYED', 'OTHER');

-- CreateEnum
CREATE TYPE "LabFlag" AS ENUM ('N', 'L', 'H', 'LL', 'HH', 'A');

-- CreateEnum
CREATE TYPE "LabResultSource" AS ENUM ('MANUAL', 'ANALYZER', 'IMPORT');

-- CreateEnum
CREATE TYPE "LabResultStatus" AS ENUM ('ENTERED', 'VERIFIED', 'AUTHORISED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "LabQcOutcome" AS ENUM ('PASS', 'WARN_1_2S', 'REJECT_1_3S', 'REJECT_2_2S', 'REJECT_R_4S', 'REJECT_4_1S', 'REJECT_10X');

-- CreateTable
CREATE TABLE "lab_tests" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "loinc" TEXT,
    "department" "LabDepartment" NOT NULL,
    "sample_type" "LabSampleType" NOT NULL,
    "container" "LabContainer" NOT NULL,
    "min_volume_ml" DECIMAL(5,1),
    "method" TEXT,
    "unit" TEXT,
    "result_type" "LabResultType" NOT NULL DEFAULT 'NUMERIC',
    "options" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "formula" TEXT,
    "decimals" INTEGER NOT NULL DEFAULT 1,
    "amr_low" DECIMAL(14,4),
    "amr_high" DECIMAL(14,4),
    "tat_stat_min" INTEGER NOT NULL DEFAULT 60,
    "tat_routine_min" INTEGER NOT NULL DEFAULT 180,
    "delta_kind" "LabDeltaKind",
    "delta_value" DECIMAL(14,4),
    "delta_hours" INTEGER,
    "auto_verify" BOOLEAN NOT NULL DEFAULT false,
    "nabl_scope" BOOLEAN NOT NULL DEFAULT false,
    "privacy_tier" INTEGER NOT NULL DEFAULT 1,
    "service_id" UUID,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "lab_tests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_reference_ranges" (
    "id" UUID NOT NULL,
    "test_id" UUID NOT NULL,
    "sex" "LabRangeSex" NOT NULL DEFAULT 'ANY',
    "age_from_days" INTEGER,
    "age_to_days" INTEGER,
    "condition" TEXT,
    "low" DECIMAL(14,4),
    "high" DECIMAL(14,4),
    "critical_low" DECIMAL(14,4),
    "critical_high" DECIMAL(14,4),
    "text" TEXT,
    "effective_from" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_reference_ranges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_panels" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "LabPanelType" NOT NULL DEFAULT 'PANEL',
    "service_id" UUID,
    "reflex_rules" JSONB,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "lab_panels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_panel_tests" (
    "panel_id" UUID NOT NULL,
    "test_id" UUID NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "lab_panel_tests_pkey" PRIMARY KEY ("panel_id","test_id")
);

-- CreateTable
CREATE TABLE "lab_analyzers" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "department" "LabDepartment" NOT NULL,
    "status" "LabAnalyzerStatus" NOT NULL DEFAULT 'ONLINE',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "lab_analyzers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_orders" (
    "id" UUID NOT NULL,
    "order_no" TEXT NOT NULL,
    "patient_id" UUID NOT NULL,
    "source" "LabOrderSource" NOT NULL,
    "visit_id" UUID,
    "admission_id" UUID,
    "emr_order_id" UUID,
    "priority" "LabPriority" NOT NULL DEFAULT 'ROUTINE',
    "doctor_id" UUID,
    "referred_by" TEXT,
    "clinical_info" TEXT NOT NULL DEFAULT '',
    "condition" TEXT,
    "ordered_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "lab_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_order_lines" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "test_id" UUID,
    "panel_id" UUID,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "LabLineStatus" NOT NULL DEFAULT 'ACTIVE',
    "charge_ref" TEXT,
    "cancel_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_order_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_order_items" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "line_id" UUID NOT NULL,
    "test_id" UUID NOT NULL,
    "status" "LabItemStatus" NOT NULL DEFAULT 'ORDERED',
    "sample_id" UUID,
    "recollect_of_id" UUID,
    "cancel_reason" TEXT,
    "collected_at" TIMESTAMPTZ(3),
    "received_at" TIMESTAMPTZ(3),
    "resulted_at" TIMESTAMPTZ(3),
    "verified_at" TIMESTAMPTZ(3),
    "authorised_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "lab_order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_samples" (
    "id" UUID NOT NULL,
    "sample_no" TEXT NOT NULL,
    "parent_id" UUID,
    "order_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "sample_type" "LabSampleType" NOT NULL,
    "container" "LabContainer" NOT NULL,
    "department" "LabDepartment" NOT NULL,
    "status" "LabSampleStatus" NOT NULL DEFAULT 'LABELLED',
    "collected_at" TIMESTAMPTZ(3),
    "collected_by_id" UUID,
    "site" TEXT,
    "not_collected_reason" TEXT,
    "received_at" TIMESTAMPTZ(3),
    "received_by_id" UUID,
    "transport_box" TEXT,
    "transport_temp_c" DECIMAL(4,1),
    "reject_reason" "LabRejectReason",
    "reject_note" TEXT,
    "rejected_at" TIMESTAMPTZ(3),
    "rejected_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "lab_samples_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_sample_counters" (
    "day" TEXT NOT NULL,
    "next_value" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "lab_sample_counters_pkey" PRIMARY KEY ("day")
);

-- CreateTable
CREATE TABLE "lab_results" (
    "id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "test_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "value_num" DECIMAL(14,4),
    "qualifier" TEXT,
    "value_text" TEXT,
    "unit" TEXT,
    "flag" "LabFlag" NOT NULL DEFAULT 'N',
    "ref_low" DECIMAL(14,4),
    "ref_high" DECIMAL(14,4),
    "ref_text" TEXT,
    "critical" BOOLEAN NOT NULL DEFAULT false,
    "source" "LabResultSource" NOT NULL DEFAULT 'MANUAL',
    "analyzer_id" UUID,
    "dilution" INTEGER,
    "delta_prev" DECIMAL(14,4),
    "delta_fail" BOOLEAN NOT NULL DEFAULT false,
    "comment" TEXT,
    "status" "LabResultStatus" NOT NULL DEFAULT 'ENTERED',
    "entered_by_id" UUID NOT NULL,
    "entered_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "verified_by_id" UUID,
    "verified_at" TIMESTAMPTZ(3),
    "authorised_by_id" UUID,
    "authorised_at" TIMESTAMPTZ(3),
    "amend_reason" TEXT,
    "superseded_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_critical_calls" (
    "id" UUID NOT NULL,
    "result_id" UUID NOT NULL,
    "detected_at" TIMESTAMPTZ(3) NOT NULL,
    "informed_to" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "phone" TEXT,
    "informed_at" TIMESTAMPTZ(3) NOT NULL,
    "read_back" BOOLEAN NOT NULL,
    "note" TEXT,
    "informed_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_critical_calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_reports" (
    "id" UUID NOT NULL,
    "report_no" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "order_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "result_ids" UUID[],
    "amended" BOOLEAN NOT NULL DEFAULT false,
    "amend_reason" TEXT,
    "file_key" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "signed_by_id" UUID NOT NULL,
    "signed_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_qc_materials" (
    "id" UUID NOT NULL,
    "analyzer_id" UUID NOT NULL,
    "test_id" UUID NOT NULL,
    "lot" TEXT NOT NULL,
    "level" INTEGER NOT NULL,
    "expiry" DATE,
    "mean" DECIMAL(14,4) NOT NULL,
    "sd" DECIMAL(14,4) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_qc_materials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_qc_runs" (
    "id" UUID NOT NULL,
    "material_id" UUID NOT NULL,
    "analyzer_id" UUID NOT NULL,
    "test_id" UUID NOT NULL,
    "value" DECIMAL(14,4) NOT NULL,
    "z" DECIMAL(8,3) NOT NULL,
    "outcome" "LabQcOutcome" NOT NULL,
    "run_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "by_id" UUID NOT NULL,

    CONSTRAINT "lab_qc_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_qc_locks" (
    "id" UUID NOT NULL,
    "analyzer_id" UUID NOT NULL,
    "test_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "locked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "action" TEXT,
    "action_by_id" UUID,
    "unlocked_at" TIMESTAMPTZ(3),
    "unlock_run_id" UUID,

    CONSTRAINT "lab_qc_locks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "lab_tests_code_key" ON "lab_tests"("code");

-- CreateIndex
CREATE INDEX "lab_tests_department_is_active_idx" ON "lab_tests"("department", "is_active");

-- CreateIndex
CREATE INDEX "lab_reference_ranges_test_id_is_active_idx" ON "lab_reference_ranges"("test_id", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "lab_panels_code_key" ON "lab_panels"("code");

-- CreateIndex
CREATE UNIQUE INDEX "lab_analyzers_code_key" ON "lab_analyzers"("code");

-- CreateIndex
CREATE UNIQUE INDEX "lab_orders_order_no_key" ON "lab_orders"("order_no");

-- CreateIndex
CREATE UNIQUE INDEX "lab_orders_emr_order_id_key" ON "lab_orders"("emr_order_id");

-- CreateIndex
CREATE INDEX "lab_orders_patient_id_created_at_idx" ON "lab_orders"("patient_id", "created_at");

-- CreateIndex
CREATE INDEX "lab_orders_admission_id_idx" ON "lab_orders"("admission_id");

-- CreateIndex
CREATE INDEX "lab_orders_visit_id_idx" ON "lab_orders"("visit_id");

-- CreateIndex
CREATE INDEX "lab_order_lines_order_id_idx" ON "lab_order_lines"("order_id");

-- CreateIndex
CREATE INDEX "lab_order_items_order_id_idx" ON "lab_order_items"("order_id");

-- CreateIndex
CREATE INDEX "lab_order_items_status_created_at_idx" ON "lab_order_items"("status", "created_at");

-- CreateIndex
CREATE INDEX "lab_order_items_sample_id_idx" ON "lab_order_items"("sample_id");

-- CreateIndex
CREATE UNIQUE INDEX "lab_samples_sample_no_key" ON "lab_samples"("sample_no");

-- CreateIndex
CREATE INDEX "lab_samples_order_id_idx" ON "lab_samples"("order_id");

-- CreateIndex
CREATE INDEX "lab_samples_status_department_idx" ON "lab_samples"("status", "department");

-- CreateIndex
CREATE INDEX "lab_samples_patient_id_idx" ON "lab_samples"("patient_id");

-- CreateIndex
CREATE INDEX "lab_results_patient_id_test_id_entered_at_idx" ON "lab_results"("patient_id", "test_id", "entered_at");

-- CreateIndex
CREATE INDEX "lab_results_status_idx" ON "lab_results"("status");

-- CreateIndex
CREATE UNIQUE INDEX "lab_results_item_id_version_key" ON "lab_results"("item_id", "version");

-- CreateIndex
CREATE INDEX "lab_critical_calls_result_id_idx" ON "lab_critical_calls"("result_id");

-- CreateIndex
CREATE INDEX "lab_critical_calls_detected_at_idx" ON "lab_critical_calls"("detected_at");

-- CreateIndex
CREATE INDEX "lab_reports_order_id_idx" ON "lab_reports"("order_id");

-- CreateIndex
CREATE INDEX "lab_reports_patient_id_created_at_idx" ON "lab_reports"("patient_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "lab_reports_report_no_version_key" ON "lab_reports"("report_no", "version");

-- CreateIndex
CREATE INDEX "lab_qc_materials_analyzer_id_test_id_idx" ON "lab_qc_materials"("analyzer_id", "test_id");

-- CreateIndex
CREATE INDEX "lab_qc_runs_analyzer_id_test_id_run_at_idx" ON "lab_qc_runs"("analyzer_id", "test_id", "run_at");

-- CreateIndex
CREATE INDEX "lab_qc_runs_material_id_run_at_idx" ON "lab_qc_runs"("material_id", "run_at");

-- CreateIndex
CREATE UNIQUE INDEX "lab_qc_locks_open_key" ON "lab_qc_locks"("analyzer_id", "test_id") WHERE (unlocked_at IS NULL);

-- AddForeignKey
ALTER TABLE "lab_reference_ranges" ADD CONSTRAINT "lab_reference_ranges_test_id_fkey" FOREIGN KEY ("test_id") REFERENCES "lab_tests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_panel_tests" ADD CONSTRAINT "lab_panel_tests_panel_id_fkey" FOREIGN KEY ("panel_id") REFERENCES "lab_panels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_panel_tests" ADD CONSTRAINT "lab_panel_tests_test_id_fkey" FOREIGN KEY ("test_id") REFERENCES "lab_tests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_order_lines" ADD CONSTRAINT "lab_order_lines_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "lab_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_order_items" ADD CONSTRAINT "lab_order_items_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "lab_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_order_items" ADD CONSTRAINT "lab_order_items_line_id_fkey" FOREIGN KEY ("line_id") REFERENCES "lab_order_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_order_items" ADD CONSTRAINT "lab_order_items_sample_id_fkey" FOREIGN KEY ("sample_id") REFERENCES "lab_samples"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_samples" ADD CONSTRAINT "lab_samples_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "lab_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_results" ADD CONSTRAINT "lab_results_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "lab_order_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_critical_calls" ADD CONSTRAINT "lab_critical_calls_result_id_fkey" FOREIGN KEY ("result_id") REFERENCES "lab_results"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_reports" ADD CONSTRAINT "lab_reports_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "lab_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_qc_runs" ADD CONSTRAINT "lab_qc_runs_material_id_fkey" FOREIGN KEY ("material_id") REFERENCES "lab_qc_materials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written (A16) ------------------------------------------------------------------------------------------------
-- a qualified value is "<" or ">" with the number at the edge of the measurable range
ALTER TABLE "lab_results" ADD CONSTRAINT "lab_results_qualifier_check"
  CHECK (qualifier IS NULL OR (qualifier IN ('<', '>') AND value_num IS NOT NULL));
-- a dilution factor is 2 or more
ALTER TABLE "lab_results" ADD CONSTRAINT "lab_results_dilution_check" CHECK (dilution IS NULL OR dilution >= 2);
-- a critical call is recorded only after the read-back (spec BR-08)
ALTER TABLE "lab_critical_calls" ADD CONSTRAINT "lab_critical_calls_read_back_check" CHECK (read_back);
-- QC: a control needs a positive SD
ALTER TABLE "lab_qc_materials" ADD CONSTRAINT "lab_qc_materials_sd_check" CHECK (sd > 0);

-- An authorised result never changes (spec BR-09): the only change allowed is to SUPERSEDED by an amendment.
CREATE OR REPLACE FUNCTION lab_results_authorised_lock() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'AUTHORISED' THEN
    IF NEW.status = 'SUPERSEDED'
       AND NEW.value_num IS NOT DISTINCT FROM OLD.value_num
       AND NEW.value_text IS NOT DISTINCT FROM OLD.value_text
       AND NEW.qualifier IS NOT DISTINCT FROM OLD.qualifier
       AND NEW.flag = OLD.flag
       AND NEW.comment IS NOT DISTINCT FROM OLD.comment
       AND NEW.authorised_by_id IS NOT DISTINCT FROM OLD.authorised_by_id THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'lab result % is authorised and cannot change (amend instead)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'SUPERSEDED' THEN
    RAISE EXCEPTION 'lab result % is superseded and cannot change', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER lab_results_authorised_lock BEFORE UPDATE ON "lab_results"
  FOR EACH ROW EXECUTE FUNCTION lab_results_authorised_lock();

-- results are clinical records: never deleted
CREATE OR REPLACE FUNCTION lab_results_delete_block() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'lab results are never deleted' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER lab_results_no_delete BEFORE DELETE ON "lab_results"
  FOR EACH ROW EXECUTE FUNCTION lab_results_delete_block();
