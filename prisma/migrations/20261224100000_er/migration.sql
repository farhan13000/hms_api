-- CreateEnum
CREATE TYPE "ErArrivalMode" AS ENUM ('WALK_IN', 'AMBULANCE_108', 'PRIVATE_AMB', 'POLICE', 'REFERRED');

-- CreateEnum
CREATE TYPE "ErVisitStatus" AS ENUM ('ARRIVED', 'TRIAGED', 'IN_TREATMENT', 'BOARDING', 'CLOSED');

-- CreateEnum
CREATE TYPE "ErDisposition" AS ENUM ('ADMIT', 'DISCHARGE', 'REFER', 'LAMA', 'DAMA', 'ABSCONDED', 'LWBS', 'DIED', 'BROUGHT_DEAD');

-- CreateEnum
CREATE TYPE "ErZone" AS ENUM ('RESUS', 'ACUTE', 'FAST_TRACK', 'OBS');

-- CreateEnum
CREATE TYPE "ErTreatmentKind" AS ENUM ('DRUG', 'FLUID', 'PROCEDURE', 'OTHER');

-- CreateEnum
CREATE TYPE "ErMlcType" AS ENUM ('RTA', 'ASSAULT', 'POISONING', 'BURNS', 'FALL', 'SEXUAL_ASSAULT', 'OTHER');

-- CreateEnum
CREATE TYPE "ErInjuryNature" AS ENUM ('SIMPLE', 'GRIEVOUS', 'OPINION_RESERVED');

-- CreateEnum
CREATE TYPE "ErCodeType" AS ENUM ('BLUE', 'STROKE', 'STEMI', 'TRAUMA', 'MCI', 'PEDIATRIC');

-- CreateEnum
CREATE TYPE "ErCodeStatus" AS ENUM ('ACTIVE', 'CLOSED');

-- CreateEnum
CREATE TYPE "ErCodeOutcome" AS ENUM ('ROSC', 'DIED', 'TRANSFERRED', 'STOOD_DOWN');

-- CreateEnum
CREATE TYPE "ErCodeEventKind" AS ENUM ('TEAM_ARRIVED', 'CPR', 'RHYTHM', 'SHOCK', 'DRUG', 'AIRWAY', 'MILESTONE', 'NOTE');

-- CreateEnum
CREATE TYPE "ErPreAlertStatus" AS ENUM ('EXPECTED', 'ARRIVED', 'CANCELLED');

-- AlterTable
ALTER TABLE "patient_patients" ADD COLUMN     "is_unknown" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "er_bays" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "zone" "ErZone" NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "er_bays_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "er_visits" (
    "id" UUID NOT NULL,
    "visit_no" TEXT NOT NULL,
    "patient_id" UUID NOT NULL,
    "arrival_mode" "ErArrivalMode" NOT NULL,
    "brought_by" TEXT,
    "pre_alert_id" UUID,
    "complaint" TEXT NOT NULL DEFAULT '',
    "status" "ErVisitStatus" NOT NULL DEFAULT 'ARRIVED',
    "arrived_at" TIMESTAMPTZ(3) NOT NULL,
    "triaged_at" TIMESTAMPTZ(3),
    "seen_at" TIMESTAMPTZ(3),
    "doctor_user_id" UUID,
    "esi" INTEGER,
    "next_triage_at" TIMESTAMPTZ(3),
    "bay_id" UUID,
    "mlc" BOOLEAN NOT NULL DEFAULT false,
    "disposition" "ErDisposition",
    "disposition_details" JSONB,
    "disposition_at" TIMESTAMPTZ(3),
    "disposition_by_id" UUID,
    "admit_decision_at" TIMESTAMPTZ(3),
    "admission_request_id" UUID,
    "admission_id" UUID,
    "left_er_at" TIMESTAMPTZ(3),
    "created_by_id" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "er_visits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "er_triages" (
    "id" UUID NOT NULL,
    "visit_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "complaint" TEXT NOT NULL,
    "vitals" JSONB NOT NULL,
    "no_vitals_reason" TEXT,
    "red_flags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "esi_suggested" INTEGER NOT NULL,
    "esi_final" INTEGER NOT NULL,
    "override_reason" TEXT,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "er_triages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "er_notes" (
    "id" UUID NOT NULL,
    "visit_id" UUID NOT NULL,
    "parent_id" UUID,
    "text" TEXT NOT NULL,
    "by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "er_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "er_treatments" (
    "id" UUID NOT NULL,
    "visit_id" UUID NOT NULL,
    "kind" "ErTreatmentKind" NOT NULL,
    "description" TEXT NOT NULL,
    "dose" TEXT,
    "route" TEXT,
    "service_id" UUID,
    "qty" INTEGER NOT NULL DEFAULT 1,
    "given_at" TIMESTAMPTZ(3) NOT NULL,
    "by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "er_treatments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "er_mlc_records" (
    "id" UUID NOT NULL,
    "mlc_no" TEXT NOT NULL,
    "visit_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "type" "ErMlcType" NOT NULL,
    "brought_by" JSONB,
    "incident_at" TIMESTAMPTZ(3),
    "incident_place" TEXT,
    "identification_marks" TEXT,
    "injuries" JSONB NOT NULL DEFAULT '[]',
    "nature" "ErInjuryNature",
    "police" JSONB NOT NULL,
    "evidence" JSONB NOT NULL DEFAULT '[]',
    "signed_by_id" UUID,
    "signed_at" TIMESTAMPTZ(3),
    "created_by_id" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "er_mlc_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "er_mlc_addenda" (
    "id" UUID NOT NULL,
    "mlc_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "er_mlc_addenda_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "er_codes" (
    "id" UUID NOT NULL,
    "code_no" TEXT NOT NULL,
    "type" "ErCodeType" NOT NULL,
    "location" TEXT NOT NULL,
    "patient_id" UUID,
    "visit_id" UUID,
    "status" "ErCodeStatus" NOT NULL DEFAULT 'ACTIVE',
    "activated_at" TIMESTAMPTZ(3) NOT NULL,
    "activated_by_id" UUID NOT NULL,
    "team_arrived_at" TIMESTAMPTZ(3),
    "milestones" JSONB NOT NULL DEFAULT '{}',
    "outcome" "ErCodeOutcome",
    "closed_at" TIMESTAMPTZ(3),
    "closed_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "er_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "er_code_events" (
    "id" UUID NOT NULL,
    "code_id" UUID NOT NULL,
    "kind" "ErCodeEventKind" NOT NULL,
    "milestone" TEXT,
    "detail" TEXT NOT NULL DEFAULT '',
    "at" TIMESTAMPTZ(3) NOT NULL,
    "by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "er_code_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "er_pre_alerts" (
    "id" UUID NOT NULL,
    "source" "ErArrivalMode" NOT NULL,
    "unit_no" TEXT,
    "eta" TIMESTAMPTZ(3) NOT NULL,
    "complaint" TEXT NOT NULL,
    "vitals" JSONB NOT NULL DEFAULT '{}',
    "gender" TEXT,
    "age_years" INTEGER,
    "status" "ErPreAlertStatus" NOT NULL DEFAULT 'EXPECTED',
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "er_pre_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "er_day_counters" (
    "day" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "next_value" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "er_day_counters_pkey" PRIMARY KEY ("day","kind")
);

-- CreateIndex
CREATE UNIQUE INDEX "er_bays_code_key" ON "er_bays"("code");

-- CreateIndex
CREATE UNIQUE INDEX "er_visits_visit_no_key" ON "er_visits"("visit_no");

-- CreateIndex
CREATE UNIQUE INDEX "er_visits_pre_alert_id_key" ON "er_visits"("pre_alert_id");

-- CreateIndex
CREATE INDEX "er_visits_status_arrived_at_idx" ON "er_visits"("status", "arrived_at");

-- CreateIndex
CREATE INDEX "er_visits_disposition_arrived_at_idx" ON "er_visits"("disposition", "arrived_at");

-- CreateIndex
CREATE INDEX "er_visits_patient_id_idx" ON "er_visits"("patient_id");

-- CreateIndex
CREATE UNIQUE INDEX "er_visits_patient_open_key" ON "er_visits"("patient_id") WHERE (status <> 'CLOSED'::"ErVisitStatus");

-- CreateIndex
CREATE UNIQUE INDEX "er_visits_bay_open_key" ON "er_visits"("bay_id") WHERE (status <> 'CLOSED'::"ErVisitStatus" AND bay_id IS NOT NULL);

-- CreateIndex
CREATE UNIQUE INDEX "er_triages_visit_id_seq_key" ON "er_triages"("visit_id", "seq");

-- CreateIndex
CREATE INDEX "er_notes_visit_id_idx" ON "er_notes"("visit_id");

-- CreateIndex
CREATE INDEX "er_treatments_visit_id_idx" ON "er_treatments"("visit_id");

-- CreateIndex
CREATE UNIQUE INDEX "er_mlc_records_mlc_no_key" ON "er_mlc_records"("mlc_no");

-- CreateIndex
CREATE UNIQUE INDEX "er_mlc_records_visit_id_key" ON "er_mlc_records"("visit_id");

-- CreateIndex
CREATE INDEX "er_mlc_records_patient_id_idx" ON "er_mlc_records"("patient_id");

-- CreateIndex
CREATE INDEX "er_mlc_addenda_mlc_id_idx" ON "er_mlc_addenda"("mlc_id");

-- CreateIndex
CREATE UNIQUE INDEX "er_codes_code_no_key" ON "er_codes"("code_no");

-- CreateIndex
CREATE INDEX "er_codes_status_activated_at_idx" ON "er_codes"("status", "activated_at");

-- CreateIndex
CREATE INDEX "er_codes_patient_id_idx" ON "er_codes"("patient_id");

-- CreateIndex
CREATE INDEX "er_code_events_code_id_at_idx" ON "er_code_events"("code_id", "at");

-- CreateIndex
CREATE INDEX "er_pre_alerts_status_eta_idx" ON "er_pre_alerts"("status", "eta");

-- AddForeignKey
ALTER TABLE "er_visits" ADD CONSTRAINT "er_visits_pre_alert_id_fkey" FOREIGN KEY ("pre_alert_id") REFERENCES "er_pre_alerts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "er_visits" ADD CONSTRAINT "er_visits_bay_id_fkey" FOREIGN KEY ("bay_id") REFERENCES "er_bays"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "er_triages" ADD CONSTRAINT "er_triages_visit_id_fkey" FOREIGN KEY ("visit_id") REFERENCES "er_visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "er_notes" ADD CONSTRAINT "er_notes_visit_id_fkey" FOREIGN KEY ("visit_id") REFERENCES "er_visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "er_treatments" ADD CONSTRAINT "er_treatments_visit_id_fkey" FOREIGN KEY ("visit_id") REFERENCES "er_visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "er_mlc_records" ADD CONSTRAINT "er_mlc_records_visit_id_fkey" FOREIGN KEY ("visit_id") REFERENCES "er_visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "er_mlc_addenda" ADD CONSTRAINT "er_mlc_addenda_mlc_id_fkey" FOREIGN KEY ("mlc_id") REFERENCES "er_mlc_records"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "er_code_events" ADD CONSTRAINT "er_code_events_code_id_fkey" FOREIGN KEY ("code_id") REFERENCES "er_codes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written checks (not expressible in schema.prisma)
ALTER TABLE "er_visits" ADD CONSTRAINT "er_visits_esi_range" CHECK (esi IS NULL OR esi BETWEEN 1 AND 5);
ALTER TABLE "er_triages" ADD CONSTRAINT "er_triages_esi_range" CHECK (esi_suggested BETWEEN 1 AND 5 AND esi_final BETWEEN 1 AND 5);
ALTER TABLE "er_treatments" ADD CONSTRAINT "er_treatments_qty_positive" CHECK (qty >= 1);
