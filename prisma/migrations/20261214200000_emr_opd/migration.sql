-- CreateEnum
CREATE TYPE "EmrDocStatus" AS ENUM ('DRAFT', 'SIGNED');

-- CreateEnum
CREATE TYPE "EmrRxTiming" AS ENUM ('BEFORE_FOOD', 'AFTER_FOOD', 'WITH_FOOD', 'EMPTY_STOMACH', 'BEDTIME', 'ANY_TIME');

-- CreateEnum
CREATE TYPE "EmrRxRoute" AS ENUM ('ORAL', 'SUBLINGUAL', 'TOPICAL', 'INHALED', 'NASAL', 'EYE', 'EAR', 'RECTAL', 'VAGINAL', 'IV', 'IM', 'SC', 'OTHER');

-- CreateEnum
CREATE TYPE "EmrTemplateType" AS ENUM ('NOTE', 'RX_SET');

-- CreateTable
CREATE TABLE "emr_vitals" (
    "id" UUID NOT NULL,
    "visit_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "temperature_f" DECIMAL(4,1),
    "pulse" INTEGER,
    "bp_systolic" INTEGER,
    "bp_diastolic" INTEGER,
    "resp_rate" INTEGER,
    "spo2" INTEGER,
    "weight_kg" DECIMAL(5,2),
    "height_cm" DECIMAL(5,1),
    "bmi" DECIMAL(4,1),
    "out_of_range" BOOLEAN NOT NULL DEFAULT false,
    "recorded_by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "emr_vitals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emr_consult_notes" (
    "id" UUID NOT NULL,
    "visit_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "complaints" TEXT NOT NULL DEFAULT '',
    "history" TEXT NOT NULL DEFAULT '',
    "examination" TEXT NOT NULL DEFAULT '',
    "diagnosis" TEXT NOT NULL DEFAULT '',
    "icd10_code" TEXT,
    "advice" TEXT NOT NULL DEFAULT '',
    "follow_up_date" DATE,
    "status" "EmrDocStatus" NOT NULL DEFAULT 'DRAFT',
    "signed_at" TIMESTAMPTZ(3),
    "signed_by_id" UUID,
    "created_by_id" UUID NOT NULL,
    "updated_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "emr_consult_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emr_note_addenda" (
    "id" UUID NOT NULL,
    "note_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "author_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "emr_note_addenda_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emr_prescriptions" (
    "id" UUID NOT NULL,
    "visit_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "rx_no" TEXT,
    "status" "EmrDocStatus" NOT NULL DEFAULT 'DRAFT',
    "signed_at" TIMESTAMPTZ(3),
    "signed_by_id" UUID,
    "created_by_id" UUID NOT NULL,
    "updated_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "emr_prescriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emr_prescription_items" (
    "id" UUID NOT NULL,
    "prescription_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "stock_item_id" UUID,
    "drug_name" TEXT NOT NULL,
    "generic_name" TEXT,
    "dose" TEXT NOT NULL,
    "frequency" TEXT NOT NULL,
    "timing" "EmrRxTiming" NOT NULL DEFAULT 'AFTER_FOOD',
    "duration_days" INTEGER,
    "route" "EmrRxRoute" NOT NULL DEFAULT 'ORAL',
    "instructions_en" TEXT NOT NULL DEFAULT '',
    "instructions_hi" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "emr_prescription_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emr_templates" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "type" "EmrTemplateType" NOT NULL,
    "name" TEXT NOT NULL,
    "content" JSONB NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "emr_templates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "emr_vitals_visit_id_at_idx" ON "emr_vitals"("visit_id", "at");

-- CreateIndex
CREATE INDEX "emr_vitals_patient_id_at_idx" ON "emr_vitals"("patient_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "emr_consult_notes_visit_id_key" ON "emr_consult_notes"("visit_id");

-- CreateIndex
CREATE INDEX "emr_consult_notes_patient_id_created_at_idx" ON "emr_consult_notes"("patient_id", "created_at");

-- CreateIndex
CREATE INDEX "emr_note_addenda_note_id_at_idx" ON "emr_note_addenda"("note_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "emr_prescriptions_visit_id_key" ON "emr_prescriptions"("visit_id");

-- CreateIndex
CREATE UNIQUE INDEX "emr_prescriptions_rx_no_key" ON "emr_prescriptions"("rx_no");

-- CreateIndex
CREATE INDEX "emr_prescriptions_patient_id_created_at_idx" ON "emr_prescriptions"("patient_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "emr_prescription_items_prescription_id_line_no_key" ON "emr_prescription_items"("prescription_id", "line_no");

-- CreateIndex
CREATE INDEX "emr_templates_owner_id_type_is_active_idx" ON "emr_templates"("owner_id", "type", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "emr_templates_owner_name_active_key" ON "emr_templates"("owner_id", "type", "name") WHERE (is_active);

-- AddForeignKey
ALTER TABLE "emr_note_addenda" ADD CONSTRAINT "emr_note_addenda_note_id_fkey" FOREIGN KEY ("note_id") REFERENCES "emr_consult_notes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "emr_prescription_items" ADD CONSTRAINT "emr_prescription_items_prescription_id_fkey" FOREIGN KEY ("prescription_id") REFERENCES "emr_prescriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---- hand-written (A09) -----------------------------------------------------------------------------------------
-- Signed means locked (spec BR-01). The service refuses first (409 NOTE_LOCKED / RX_LOCKED); these triggers make
-- sure no other code path can change or delete a signed record either.
CREATE FUNCTION emr_signed_locked() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'SIGNED' THEN
    RAISE EXCEPTION '%: a signed record is never changed or deleted', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '%: rows are never deleted', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER emr_consult_notes_locked
  BEFORE UPDATE OR DELETE ON "emr_consult_notes"
  FOR EACH ROW EXECUTE FUNCTION emr_signed_locked();
CREATE TRIGGER emr_prescriptions_locked
  BEFORE UPDATE OR DELETE ON "emr_prescriptions"
  FOR EACH ROW EXECUTE FUNCTION emr_signed_locked();

-- Rx lines of a draft may be replaced; once the prescription is signed they are locked too.
CREATE FUNCTION emr_rx_item_locked() RETURNS trigger AS $$
DECLARE
  rx_id uuid := CASE WHEN TG_OP = 'INSERT' THEN NEW."prescription_id" ELSE OLD."prescription_id" END;
BEGIN
  IF (SELECT "status" FROM "emr_prescriptions" WHERE "id" = rx_id) = 'SIGNED' THEN
    RAISE EXCEPTION 'emr_prescription_items: the prescription is signed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER emr_prescription_items_locked
  BEFORE INSERT OR UPDATE OR DELETE ON "emr_prescription_items"
  FOR EACH ROW EXECUTE FUNCTION emr_rx_item_locked();

-- Addenda are append-only.
CREATE FUNCTION emr_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '%: rows are never changed or deleted', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER emr_note_addenda_append_only
  BEFORE UPDATE OR DELETE ON "emr_note_addenda"
  FOR EACH ROW EXECUTE FUNCTION emr_append_only();

ALTER TABLE "emr_consult_notes" ADD CONSTRAINT "emr_consult_notes_signed"
  CHECK (("status" = 'SIGNED') = ("signed_at" IS NOT NULL AND "signed_by_id" IS NOT NULL));
ALTER TABLE "emr_prescriptions" ADD CONSTRAINT "emr_prescriptions_signed"
  CHECK (("status" = 'SIGNED') = ("signed_at" IS NOT NULL AND "signed_by_id" IS NOT NULL AND "rx_no" IS NOT NULL));
ALTER TABLE "emr_prescription_items" ADD CONSTRAINT "emr_prescription_items_values"
  CHECK ("line_no" >= 1 AND ("duration_days" IS NULL OR "duration_days" BETWEEN 1 AND 365)
    AND length(trim("drug_name")) > 0);
ALTER TABLE "emr_note_addenda" ADD CONSTRAINT "emr_note_addenda_text"
  CHECK (length(trim("text")) > 0 AND length(trim("reason")) >= 3);
