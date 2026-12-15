-- CreateEnum
CREATE TYPE "IpdWardType" AS ENUM ('GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'ICU', 'NICU', 'HDU', 'ER', 'DAYCARE');

-- CreateEnum
CREATE TYPE "IpdGenderRule" AS ENUM ('MALE', 'FEMALE', 'MIXED', 'PAEDIATRIC');

-- CreateEnum
CREATE TYPE "IpdBedCategory" AS ENUM ('GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'DELUXE', 'SUITE', 'ICU', 'HDU', 'NICU', 'ISOLATION', 'DAYCARE');

-- CreateEnum
CREATE TYPE "IpdBedStatus" AS ENUM ('AVAILABLE', 'RESERVED', 'OCCUPIED', 'CLEANING', 'BLOCKED', 'TEMP_ABSENT');

-- CreateEnum
CREATE TYPE "IpdCleaningType" AS ENUM ('NORMAL', 'TERMINAL');

-- CreateEnum
CREATE TYPE "IpdRequestSource" AS ENUM ('OPD', 'ER', 'OT', 'DIRECT', 'TRANSFER_IN', 'DAYCARE');

-- CreateEnum
CREATE TYPE "IpdPriority" AS ENUM ('EMERGENCY', 'URGENT', 'ELECTIVE');

-- CreateEnum
CREATE TYPE "IpdRequestStatus" AS ENUM ('WAITING', 'RESERVED', 'ADMITTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "IpdReservationStatus" AS ENUM ('ACTIVE', 'USED', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "IpdPayer" AS ENUM ('CASH', 'TPA', 'SCHEME', 'CORPORATE');

-- CreateEnum
CREATE TYPE "IpdAdmissionStatus" AS ENUM ('ADMITTED', 'DISCHARGE_ADVISED', 'DISCHARGED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "IpdDischargeType" AS ENUM ('NORMAL', 'LAMA', 'DAMA', 'REFERRED', 'ABSCONDED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "IpdAssignmentReason" AS ENUM ('ADMIT', 'TRANSFER', 'UPGRADE', 'DOWNGRADE');

-- CreateEnum
CREATE TYPE "IpdTransferType" AS ENUM ('BED', 'WARD', 'STEP_UP', 'STEP_DOWN', 'UPGRADE', 'DOWNGRADE');

-- CreateEnum
CREATE TYPE "IpdTransferUrgency" AS ENUM ('IMMEDIATE', 'TODAY');

-- CreateEnum
CREATE TYPE "IpdTransferStatus" AS ENUM ('REQUESTED', 'ACCEPTED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "IpdPassType" AS ENUM ('ATTENDANT', 'VISITOR');

-- CreateEnum
CREATE TYPE "IpdPassStatus" AS ENUM ('ACTIVE', 'REVOKED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "IpdGateDirection" AS ENUM ('IN', 'OUT');

-- CreateEnum
CREATE TYPE "IpdChecklistItem" AS ENUM ('SUMMARY', 'NURSING', 'PHARMACY', 'REPORTS', 'BILLING', 'TPA');

-- CreateEnum
CREATE TYPE "IpdChecklistStatus" AS ENUM ('PENDING', 'DONE', 'NA');

-- CreateEnum
CREATE TYPE "IpdDocumentKind" AS ENUM ('GENERAL_CONSENT', 'FINANCIAL_CONSENT', 'PHOTO_ID', 'UPGRADE_CONSENT', 'LAMA_FORM', 'DAMA_FORM', 'REFERRAL_LETTER', 'OTHER');

-- CreateTable
CREATE TABLE "ipd_wards" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "block" TEXT,
    "floor" TEXT,
    "department_id" UUID,
    "type" "IpdWardType" NOT NULL,
    "gender_rule" "IpdGenderRule" NOT NULL DEFAULT 'MIXED',
    "acceptance_required" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ipd_wards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_rooms" (
    "id" UUID NOT NULL,
    "ward_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ipd_rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_beds" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "ward_id" UUID NOT NULL,
    "room_id" UUID,
    "category" "IpdBedCategory" NOT NULL,
    "tariff_class" TEXT NOT NULL,
    "equipment" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isolation_capable" BOOLEAN NOT NULL DEFAULT false,
    "is_virtual" BOOLEAN NOT NULL DEFAULT false,
    "status" "IpdBedStatus" NOT NULL DEFAULT 'AVAILABLE',
    "status_since" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "current_admission_id" UUID,
    "block_reason" TEXT,
    "cleaning_type" "IpdCleaningType",
    "vacated_at" TIMESTAMPTZ(3),
    "cleaning_started_at" TIMESTAMPTZ(3),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ipd_beds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_bed_status_log" (
    "id" UUID NOT NULL,
    "bed_id" UUID NOT NULL,
    "from_status" "IpdBedStatus",
    "to_status" "IpdBedStatus" NOT NULL,
    "reason" TEXT,
    "admission_id" UUID,
    "by_id" UUID,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ipd_bed_status_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_admission_requests" (
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "source" "IpdRequestSource" NOT NULL,
    "source_ref" UUID,
    "doctor_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "bed_category" "IpdBedCategory" NOT NULL,
    "needs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "priority" "IpdPriority" NOT NULL,
    "planned_at" TIMESTAMPTZ(3),
    "expected_stay_days" INTEGER,
    "estimate_paise" BIGINT,
    "deposit_paise" BIGINT,
    "clinical_note" TEXT NOT NULL DEFAULT '',
    "status" "IpdRequestStatus" NOT NULL DEFAULT 'WAITING',
    "cancel_reason" TEXT,
    "requested_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ipd_admission_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_bed_reservations" (
    "id" UUID NOT NULL,
    "bed_id" UUID NOT NULL,
    "request_id" UUID,
    "transfer_id" UUID,
    "hold_until" TIMESTAMPTZ(3) NOT NULL,
    "status" "IpdReservationStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMPTZ(3),

    CONSTRAINT "ipd_bed_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_admissions" (
    "id" UUID NOT NULL,
    "ip_no" TEXT NOT NULL,
    "patient_id" UUID NOT NULL,
    "request_id" UUID,
    "source" "IpdRequestSource" NOT NULL,
    "source_ref" UUID,
    "priority" "IpdPriority" NOT NULL,
    "doctor_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "admitted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "admitted_by_id" UUID NOT NULL,
    "current_bed_id" UUID,
    "payer" "IpdPayer" NOT NULL,
    "preauth_ref" TEXT,
    "mlc" BOOLEAN NOT NULL DEFAULT false,
    "needs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "provisional_diagnosis" TEXT NOT NULL DEFAULT '',
    "expected_discharge_date" DATE,
    "estimate_paise" BIGINT,
    "deposit_paise" BIGINT,
    "gender_override_reason" TEXT,
    "status" "IpdAdmissionStatus" NOT NULL DEFAULT 'ADMITTED',
    "discharge_advised_at" TIMESTAMPTZ(3),
    "discharge_advised_by_id" UUID,
    "discharge_planned_at" TIMESTAMPTZ(3),
    "discharge_type" "IpdDischargeType",
    "discharged_at" TIMESTAMPTZ(3),
    "discharged_by_id" UUID,
    "discharge_details" JSONB,
    "cancel_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ipd_admissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_bed_assignments" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "bed_id" UUID NOT NULL,
    "category" "IpdBedCategory" NOT NULL,
    "tariff_class" TEXT NOT NULL,
    "reason" "IpdAssignmentReason" NOT NULL,
    "from_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "to_at" TIMESTAMPTZ(3),

    CONSTRAINT "ipd_bed_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_transfers" (
    "id" UUID NOT NULL,
    "transfer_no" TEXT NOT NULL,
    "admission_id" UUID NOT NULL,
    "type" "IpdTransferType" NOT NULL,
    "urgency" "IpdTransferUrgency" NOT NULL,
    "reason" TEXT NOT NULL,
    "from_bed_id" UUID NOT NULL,
    "to_ward_id" UUID NOT NULL,
    "to_bed_id" UUID,
    "status" "IpdTransferStatus" NOT NULL DEFAULT 'REQUESTED',
    "requested_by_id" UUID NOT NULL,
    "requested_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "accepted_by_id" UUID,
    "accepted_at" TIMESTAMPTZ(3),
    "accept_override_reason" TEXT,
    "handover" JSONB,
    "completed_by_id" UUID,
    "completed_at" TIMESTAMPTZ(3),
    "cancel_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ipd_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_attendant_passes" (
    "id" UUID NOT NULL,
    "pass_no" TEXT NOT NULL,
    "admission_id" UUID NOT NULL,
    "type" "IpdPassType" NOT NULL,
    "name" TEXT NOT NULL,
    "relation" TEXT NOT NULL,
    "mobile" TEXT NOT NULL,
    "status" "IpdPassStatus" NOT NULL DEFAULT 'ACTIVE',
    "valid_from" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "valid_to" TIMESTAMPTZ(3),
    "issued_by_id" UUID NOT NULL,
    "revoked_reason" TEXT,
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ipd_attendant_passes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_gate_log" (
    "id" UUID NOT NULL,
    "pass_id" UUID,
    "admission_id" UUID,
    "direction" "IpdGateDirection" NOT NULL,
    "allowed" BOOLEAN NOT NULL,
    "refusal" TEXT,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ipd_gate_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ipd_discharge_items" (
    "admission_id" UUID NOT NULL,
    "item" "IpdChecklistItem" NOT NULL,
    "mandatory" BOOLEAN NOT NULL,
    "status" "IpdChecklistStatus" NOT NULL DEFAULT 'PENDING',
    "note" TEXT,
    "done_by_id" UUID,
    "done_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ipd_discharge_items_pkey" PRIMARY KEY ("admission_id","item")
);

-- CreateTable
CREATE TABLE "ipd_documents" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "kind" "IpdDocumentKind" NOT NULL,
    "file_key" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "uploaded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ipd_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ipd_wards_code_key" ON "ipd_wards"("code");

-- CreateIndex
CREATE INDEX "ipd_wards_block_floor_idx" ON "ipd_wards"("block", "floor");

-- CreateIndex
CREATE UNIQUE INDEX "ipd_rooms_ward_id_code_key" ON "ipd_rooms"("ward_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "ipd_beds_code_key" ON "ipd_beds"("code");

-- CreateIndex
CREATE UNIQUE INDEX "ipd_beds_current_admission_id_key" ON "ipd_beds"("current_admission_id");

-- CreateIndex
CREATE INDEX "ipd_beds_ward_id_status_idx" ON "ipd_beds"("ward_id", "status");

-- CreateIndex
CREATE INDEX "ipd_beds_category_status_idx" ON "ipd_beds"("category", "status");

-- CreateIndex
CREATE INDEX "ipd_bed_status_log_bed_id_at_idx" ON "ipd_bed_status_log"("bed_id", "at");

-- CreateIndex
CREATE INDEX "ipd_admission_requests_status_priority_idx" ON "ipd_admission_requests"("status", "priority");

-- CreateIndex
CREATE UNIQUE INDEX "ipd_admission_requests_patient_open_key" ON "ipd_admission_requests"("patient_id") WHERE (status = ANY (ARRAY['WAITING'::"IpdRequestStatus", 'RESERVED'::"IpdRequestStatus"]));

-- CreateIndex
CREATE INDEX "ipd_bed_reservations_status_hold_until_idx" ON "ipd_bed_reservations"("status", "hold_until");

-- CreateIndex
CREATE INDEX "ipd_bed_reservations_request_id_idx" ON "ipd_bed_reservations"("request_id");

-- CreateIndex
CREATE INDEX "ipd_bed_reservations_transfer_id_idx" ON "ipd_bed_reservations"("transfer_id");

-- CreateIndex
CREATE UNIQUE INDEX "ipd_bed_reservations_bed_active_key" ON "ipd_bed_reservations"("bed_id") WHERE (status = 'ACTIVE'::"IpdReservationStatus");

-- CreateIndex
CREATE UNIQUE INDEX "ipd_admissions_ip_no_key" ON "ipd_admissions"("ip_no");

-- CreateIndex
CREATE UNIQUE INDEX "ipd_admissions_request_id_key" ON "ipd_admissions"("request_id");

-- CreateIndex
CREATE INDEX "ipd_admissions_status_expected_discharge_date_idx" ON "ipd_admissions"("status", "expected_discharge_date");

-- CreateIndex
CREATE INDEX "ipd_admissions_patient_id_admitted_at_idx" ON "ipd_admissions"("patient_id", "admitted_at");

-- CreateIndex
CREATE UNIQUE INDEX "ipd_admissions_patient_active_key" ON "ipd_admissions"("patient_id") WHERE (status = ANY (ARRAY['ADMITTED'::"IpdAdmissionStatus", 'DISCHARGE_ADVISED'::"IpdAdmissionStatus"]));

-- CreateIndex
CREATE INDEX "ipd_bed_assignments_admission_id_from_at_idx" ON "ipd_bed_assignments"("admission_id", "from_at");

-- CreateIndex
CREATE UNIQUE INDEX "ipd_bed_assignments_bed_open_key" ON "ipd_bed_assignments"("bed_id") WHERE (to_at IS NULL);

-- CreateIndex
CREATE UNIQUE INDEX "ipd_bed_assignments_admission_open_key" ON "ipd_bed_assignments"("admission_id") WHERE (to_at IS NULL);

-- CreateIndex
CREATE UNIQUE INDEX "ipd_transfers_transfer_no_key" ON "ipd_transfers"("transfer_no");

-- CreateIndex
CREATE INDEX "ipd_transfers_status_to_ward_id_idx" ON "ipd_transfers"("status", "to_ward_id");

-- CreateIndex
CREATE INDEX "ipd_transfers_admission_id_requested_at_idx" ON "ipd_transfers"("admission_id", "requested_at");

-- CreateIndex
CREATE UNIQUE INDEX "ipd_transfers_admission_open_key" ON "ipd_transfers"("admission_id") WHERE (status = ANY (ARRAY['REQUESTED'::"IpdTransferStatus", 'ACCEPTED'::"IpdTransferStatus"]));

-- CreateIndex
CREATE UNIQUE INDEX "ipd_attendant_passes_pass_no_key" ON "ipd_attendant_passes"("pass_no");

-- CreateIndex
CREATE INDEX "ipd_attendant_passes_admission_id_status_idx" ON "ipd_attendant_passes"("admission_id", "status");

-- CreateIndex
CREATE INDEX "ipd_gate_log_admission_id_at_idx" ON "ipd_gate_log"("admission_id", "at");

-- CreateIndex
CREATE INDEX "ipd_gate_log_pass_id_at_idx" ON "ipd_gate_log"("pass_id", "at");

-- CreateIndex
CREATE INDEX "ipd_documents_admission_id_kind_idx" ON "ipd_documents"("admission_id", "kind");

-- AddForeignKey
ALTER TABLE "ipd_rooms" ADD CONSTRAINT "ipd_rooms_ward_id_fkey" FOREIGN KEY ("ward_id") REFERENCES "ipd_wards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ipd_beds" ADD CONSTRAINT "ipd_beds_ward_id_fkey" FOREIGN KEY ("ward_id") REFERENCES "ipd_wards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ipd_beds" ADD CONSTRAINT "ipd_beds_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "ipd_rooms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ipd_bed_reservations" ADD CONSTRAINT "ipd_bed_reservations_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "ipd_admission_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ipd_admissions" ADD CONSTRAINT "ipd_admissions_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "ipd_admission_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ipd_bed_assignments" ADD CONSTRAINT "ipd_bed_assignments_admission_id_fkey" FOREIGN KEY ("admission_id") REFERENCES "ipd_admissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ipd_transfers" ADD CONSTRAINT "ipd_transfers_admission_id_fkey" FOREIGN KEY ("admission_id") REFERENCES "ipd_admissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ipd_attendant_passes" ADD CONSTRAINT "ipd_attendant_passes_admission_id_fkey" FOREIGN KEY ("admission_id") REFERENCES "ipd_admissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ipd_discharge_items" ADD CONSTRAINT "ipd_discharge_items_admission_id_fkey" FOREIGN KEY ("admission_id") REFERENCES "ipd_admissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ipd_documents" ADD CONSTRAINT "ipd_documents_admission_id_fkey" FOREIGN KEY ("admission_id") REFERENCES "ipd_admissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written: bed status history and gate scans are append-only.
CREATE FUNCTION ipd_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '%: rows are never changed or deleted', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER ipd_bed_status_log_append_only
  BEFORE UPDATE OR DELETE ON "ipd_bed_status_log"
  FOR EACH ROW EXECUTE FUNCTION ipd_append_only();
CREATE TRIGGER ipd_gate_log_append_only
  BEFORE UPDATE OR DELETE ON "ipd_gate_log"
  FOR EACH ROW EXECUTE FUNCTION ipd_append_only();

-- Hand-written: a bed points at an admission exactly when someone is in it.
ALTER TABLE "ipd_beds" ADD CONSTRAINT "ipd_beds_occupant"
  CHECK (("status" IN ('OCCUPIED', 'TEMP_ABSENT')) = ("current_admission_id" IS NOT NULL));
ALTER TABLE "ipd_beds" ADD CONSTRAINT "ipd_beds_block_reason"
  CHECK (("status" = 'BLOCKED') = ("block_reason" IS NOT NULL));
