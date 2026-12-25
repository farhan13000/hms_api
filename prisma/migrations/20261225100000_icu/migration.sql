-- CreateEnum
CREATE TYPE "IcuCodeStatus" AS ENUM ('FULL', 'DNR', 'LIMITED');

-- CreateEnum
CREATE TYPE "IcuPhase" AS ENUM ('ADMITTED', 'ON_SUPPORT', 'WEANING', 'STEP_DOWN_READY');

-- CreateEnum
CREATE TYPE "IcuOutcome" AS ENUM ('STEP_DOWN', 'DIED', 'TRANSFER', 'LAMA');

-- CreateEnum
CREATE TYPE "IcuSource" AS ENUM ('MANUAL', 'DEVICE');

-- CreateEnum
CREATE TYPE "IcuDeviceKind" AS ENUM ('VENTILATOR', 'CVC', 'FOLEY', 'ART_LINE');

-- CreateEnum
CREATE TYPE "IcuBundle" AS ENUM ('VAP', 'CLABSI', 'CAUTI');

-- CreateEnum
CREATE TYPE "IcuAlarmPriority" AS ENUM ('WARNING', 'CRISIS');



-- CreateTable
CREATE TABLE "icu_stays" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "ward_id" UUID NOT NULL,
    "bed_id" UUID,
    "admitted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "admitted_by_id" UUID NOT NULL,
    "weight_kg" DECIMAL(5,2),
    "code_status" "IcuCodeStatus" NOT NULL DEFAULT 'FULL',
    "phase" "IcuPhase" NOT NULL DEFAULT 'ADMITTED',
    "diagnosis" TEXT NOT NULL DEFAULT '',
    "apache2" INTEGER,
    "closed_at" TIMESTAMPTZ(3),
    "closed_by_id" UUID,
    "outcome" "IcuOutcome",
    "transfer_out" JSONB,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "icu_stays_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "icu_flow_entries" (
    "id" UUID NOT NULL,
    "stay_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "param" TEXT NOT NULL,
    "value_num" DECIMAL(10,3),
    "value_text" TEXT,
    "source" "IcuSource" NOT NULL DEFAULT 'MANUAL',
    "entered_by_id" UUID,
    "entered_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "verified_by_id" UUID,
    "verified_at" TIMESTAMPTZ(3),
    "artefact" BOOLEAN NOT NULL DEFAULT false,
    "artefact_reason" TEXT,
    "artefact_by_id" UUID,

    CONSTRAINT "icu_flow_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "icu_devices" (
    "id" UUID NOT NULL,
    "stay_id" UUID NOT NULL,
    "kind" "IcuDeviceKind" NOT NULL,
    "site" TEXT NOT NULL DEFAULT '',
    "inserted_at" TIMESTAMPTZ(3) NOT NULL,
    "inserted_by_id" UUID NOT NULL,
    "removed_at" TIMESTAMPTZ(3),
    "removed_by_id" UUID,

    CONSTRAINT "icu_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "icu_infusions" (
    "id" UUID NOT NULL,
    "stay_id" UUID NOT NULL,
    "drug" TEXT NOT NULL,
    "concentration_mcg_per_ml" DECIMAL(10,3) NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "by_id" UUID NOT NULL,
    "stopped_at" TIMESTAMPTZ(3),
    "stopped_by_id" UUID,

    CONSTRAINT "icu_infusions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "icu_infusion_rates" (
    "id" UUID NOT NULL,
    "infusion_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "rate_ml_h" DECIMAL(8,2) NOT NULL,
    "by_id" UUID NOT NULL,

    CONSTRAINT "icu_infusion_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "icu_bundle_checks" (
    "id" UUID NOT NULL,
    "stay_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "bundle" "IcuBundle" NOT NULL,
    "items" JSONB NOT NULL,
    "compliant" BOOLEAN NOT NULL,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "icu_bundle_checks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "icu_daily_goals" (
    "id" UUID NOT NULL,
    "stay_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "goals" JSONB NOT NULL,
    "targets" TEXT NOT NULL DEFAULT '',
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "icu_daily_goals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "icu_scores" (
    "id" UUID NOT NULL,
    "stay_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "total" INTEGER NOT NULL,
    "parts" JSONB NOT NULL,
    "missing" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "by_id" UUID NOT NULL,

    CONSTRAINT "icu_scores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "icu_alarms" (
    "id" UUID NOT NULL,
    "stay_id" UUID NOT NULL,
    "entry_id" UUID,
    "param" TEXT NOT NULL,
    "value" DECIMAL(10,3) NOT NULL,
    "limit_value" DECIMAL(10,3) NOT NULL,
    "direction" TEXT NOT NULL,
    "priority" "IcuAlarmPriority" NOT NULL,
    "raised_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "level" INTEGER NOT NULL DEFAULT 0,
    "escalated_at" TIMESTAMPTZ(3),
    "acked_at" TIMESTAMPTZ(3),
    "acked_by_id" UUID,
    "ack_note" TEXT,

    CONSTRAINT "icu_alarms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "icu_family_updates" (
    "id" UUID NOT NULL,
    "stay_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "sent_to" TEXT,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "icu_family_updates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "icu_stays_ward_id_closed_at_idx" ON "icu_stays"("ward_id", "closed_at");

-- CreateIndex
CREATE INDEX "icu_stays_patient_id_admitted_at_idx" ON "icu_stays"("patient_id", "admitted_at");

-- CreateIndex
CREATE UNIQUE INDEX "icu_stays_admission_open_key" ON "icu_stays"("admission_id") WHERE (closed_at IS NULL);

-- CreateIndex
CREATE INDEX "icu_flow_entries_stay_id_at_idx" ON "icu_flow_entries"("stay_id", "at");

-- CreateIndex
CREATE INDEX "icu_devices_stay_id_kind_idx" ON "icu_devices"("stay_id", "kind");

-- CreateIndex
CREATE INDEX "icu_infusions_stay_id_started_at_idx" ON "icu_infusions"("stay_id", "started_at");

-- CreateIndex
CREATE INDEX "icu_infusion_rates_infusion_id_at_idx" ON "icu_infusion_rates"("infusion_id", "at");

-- CreateIndex
CREATE INDEX "icu_bundle_checks_date_bundle_idx" ON "icu_bundle_checks"("date", "bundle");

-- CreateIndex
CREATE UNIQUE INDEX "icu_bundle_checks_stay_id_date_bundle_key" ON "icu_bundle_checks"("stay_id", "date", "bundle");

-- CreateIndex
CREATE UNIQUE INDEX "icu_daily_goals_stay_id_date_key" ON "icu_daily_goals"("stay_id", "date");

-- CreateIndex
CREATE INDEX "icu_scores_stay_id_kind_at_idx" ON "icu_scores"("stay_id", "kind", "at");

-- CreateIndex
CREATE INDEX "icu_alarms_acked_at_raised_at_idx" ON "icu_alarms"("acked_at", "raised_at");

-- CreateIndex
CREATE INDEX "icu_alarms_stay_id_raised_at_idx" ON "icu_alarms"("stay_id", "raised_at");

-- CreateIndex
CREATE INDEX "icu_family_updates_stay_id_at_idx" ON "icu_family_updates"("stay_id", "at");

-- AddForeignKey
ALTER TABLE "icu_flow_entries" ADD CONSTRAINT "icu_flow_entries_stay_id_fkey" FOREIGN KEY ("stay_id") REFERENCES "icu_stays"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "icu_devices" ADD CONSTRAINT "icu_devices_stay_id_fkey" FOREIGN KEY ("stay_id") REFERENCES "icu_stays"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "icu_infusions" ADD CONSTRAINT "icu_infusions_stay_id_fkey" FOREIGN KEY ("stay_id") REFERENCES "icu_stays"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "icu_infusion_rates" ADD CONSTRAINT "icu_infusion_rates_infusion_id_fkey" FOREIGN KEY ("infusion_id") REFERENCES "icu_infusions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "icu_bundle_checks" ADD CONSTRAINT "icu_bundle_checks_stay_id_fkey" FOREIGN KEY ("stay_id") REFERENCES "icu_stays"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "icu_daily_goals" ADD CONSTRAINT "icu_daily_goals_stay_id_fkey" FOREIGN KEY ("stay_id") REFERENCES "icu_stays"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "icu_scores" ADD CONSTRAINT "icu_scores_stay_id_fkey" FOREIGN KEY ("stay_id") REFERENCES "icu_stays"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "icu_alarms" ADD CONSTRAINT "icu_alarms_stay_id_fkey" FOREIGN KEY ("stay_id") REFERENCES "icu_stays"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "icu_family_updates" ADD CONSTRAINT "icu_family_updates_stay_id_fkey" FOREIGN KEY ("stay_id") REFERENCES "icu_stays"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
