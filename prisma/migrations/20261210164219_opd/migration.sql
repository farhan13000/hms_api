-- CreateEnum
CREATE TYPE "OpdExceptionType" AS ENUM ('LEAVE', 'EXTRA_SESSION');

-- CreateEnum
CREATE TYPE "OpdAppointmentType" AS ENUM ('NEW', 'FOLLOW_UP');

-- CreateEnum
CREATE TYPE "OpdAppointmentSource" AS ENUM ('COUNTER', 'PHONE', 'WEBSITE');

-- CreateEnum
CREATE TYPE "OpdAppointmentStatus" AS ENUM ('BOOKED', 'CHECKED_IN', 'IN_CONSULT', 'COMPLETED', 'CANCELLED', 'NO_SHOW');

-- CreateEnum
CREATE TYPE "OpdVisitStatus" AS ENUM ('WAITING', 'CALLED', 'IN_CONSULT', 'COMPLETED', 'NO_SHOW');

-- CreateEnum
CREATE TYPE "OpdPriorityFlag" AS ENUM ('SENIOR', 'CHILD', 'PREGNANT', 'DIVYANG', 'EMERGENCY');

-- CreateEnum
CREATE TYPE "OpdFeeKind" AS ENUM ('FULL', 'FOLLOW_UP');

-- CreateTable
CREATE TABLE "opd_doctor_schedules" (
    "id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "weekday" INTEGER NOT NULL,
    "start_minute" INTEGER NOT NULL,
    "end_minute" INTEGER NOT NULL,
    "slot_minutes" INTEGER NOT NULL,
    "max_patients" INTEGER NOT NULL,
    "room" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "opd_doctor_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "opd_schedule_exceptions" (
    "id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "type" "OpdExceptionType" NOT NULL,
    "start_minute" INTEGER,
    "end_minute" INTEGER,
    "slot_minutes" INTEGER,
    "max_patients" INTEGER,
    "room" TEXT,
    "reason" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "opd_schedule_exceptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "opd_appointments" (
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "slot_minute" INTEGER NOT NULL,
    "slot_minutes" INTEGER NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "room" TEXT,
    "type" "OpdAppointmentType" NOT NULL DEFAULT 'NEW',
    "source" "OpdAppointmentSource" NOT NULL DEFAULT 'COUNTER',
    "status" "OpdAppointmentStatus" NOT NULL DEFAULT 'BOOKED',
    "cancel_reason" TEXT,
    "cancelled_at" TIMESTAMPTZ(3),
    "cancelled_by_id" UUID,
    "booked_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "opd_appointments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "opd_visits" (
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "appointment_id" UUID,
    "visit_date" DATE NOT NULL,
    "token_no" INTEGER NOT NULL,
    "token_label" TEXT NOT NULL,
    "room" TEXT,
    "priority_flags" "OpdPriorityFlag"[],
    "status" "OpdVisitStatus" NOT NULL DEFAULT 'WAITING',
    "queue_base_at" TIMESTAMPTZ(3) NOT NULL,
    "checked_in_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "called_at" TIMESTAMPTZ(3),
    "started_at" TIMESTAMPTZ(3),
    "completed_at" TIMESTAMPTZ(3),
    "fee_paise" BIGINT NOT NULL,
    "fee_kind" "OpdFeeKind" NOT NULL,
    "fee_reason" TEXT NOT NULL,
    "follow_up_of_visit_id" UUID,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "opd_visits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "opd_token_counters" (
    "doctor_id" UUID NOT NULL,
    "day" DATE NOT NULL,
    "last_no" INTEGER NOT NULL,

    CONSTRAINT "opd_token_counters_pkey" PRIMARY KEY ("doctor_id","day")
);

-- CreateTable
CREATE TABLE "opd_display_devices" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "last_seen_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "opd_display_devices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "opd_doctor_schedules_doctor_id_weekday_is_active_idx" ON "opd_doctor_schedules"("doctor_id", "weekday", "is_active");

-- CreateIndex
CREATE INDEX "opd_doctor_schedules_weekday_is_active_idx" ON "opd_doctor_schedules"("weekday", "is_active");

-- CreateIndex
CREATE INDEX "opd_schedule_exceptions_doctor_id_date_is_active_idx" ON "opd_schedule_exceptions"("doctor_id", "date", "is_active");

-- CreateIndex
CREATE INDEX "opd_appointments_doctor_id_date_idx" ON "opd_appointments"("doctor_id", "date");

-- CreateIndex
CREATE INDEX "opd_appointments_patient_id_date_idx" ON "opd_appointments"("patient_id", "date");

-- CreateIndex
CREATE INDEX "opd_appointments_date_status_idx" ON "opd_appointments"("date", "status");

-- CreateIndex
CREATE UNIQUE INDEX "opd_appointments_slot_active_key" ON "opd_appointments"("doctor_id", "date", "slot_minute") WHERE (status NOT IN ('CANCELLED', 'NO_SHOW'));

-- CreateIndex
CREATE UNIQUE INDEX "opd_appointments_patient_day_active_key" ON "opd_appointments"("patient_id", "doctor_id", "date") WHERE (status NOT IN ('CANCELLED', 'NO_SHOW'));

-- CreateIndex
CREATE UNIQUE INDEX "opd_visits_appointment_id_key" ON "opd_visits"("appointment_id");

-- CreateIndex
CREATE UNIQUE INDEX "opd_visits_follow_up_of_visit_id_key" ON "opd_visits"("follow_up_of_visit_id");

-- CreateIndex
CREATE INDEX "opd_visits_doctor_id_visit_date_status_idx" ON "opd_visits"("doctor_id", "visit_date", "status");

-- CreateIndex
CREATE INDEX "opd_visits_patient_id_doctor_id_visit_date_idx" ON "opd_visits"("patient_id", "doctor_id", "visit_date");

-- CreateIndex
CREATE UNIQUE INDEX "opd_visits_doctor_id_visit_date_token_no_key" ON "opd_visits"("doctor_id", "visit_date", "token_no");

-- CreateIndex
CREATE UNIQUE INDEX "opd_visits_patient_day_active_key" ON "opd_visits"("patient_id", "doctor_id", "visit_date") WHERE (status IN ('WAITING', 'CALLED', 'IN_CONSULT'));

-- CreateIndex
CREATE UNIQUE INDEX "opd_display_devices_token_hash_key" ON "opd_display_devices"("token_hash");

-- AddForeignKey
ALTER TABLE "opd_visits" ADD CONSTRAINT "opd_visits_appointment_id_fkey" FOREIGN KEY ("appointment_id") REFERENCES "opd_appointments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "opd_visits" ADD CONSTRAINT "opd_visits_follow_up_of_visit_id_fkey" FOREIGN KEY ("follow_up_of_visit_id") REFERENCES "opd_visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Added by hand (A06): rules the database itself enforces. Times are minutes after midnight IST.
ALTER TABLE "opd_doctor_schedules" ADD CONSTRAINT "opd_doctor_schedules_times"
  CHECK ("weekday" BETWEEN 1 AND 7 AND "start_minute" >= 0 AND "end_minute" <= 1440 AND "start_minute" < "end_minute");
ALTER TABLE "opd_doctor_schedules" ADD CONSTRAINT "opd_doctor_schedules_slots"
  CHECK ("slot_minutes" BETWEEN 5 AND 60 AND "max_patients" >= 1
         AND "max_patients" * "slot_minutes" <= "end_minute" - "start_minute");
ALTER TABLE "opd_schedule_exceptions" ADD CONSTRAINT "opd_schedule_exceptions_shape"
  CHECK (
    ("type" = 'LEAVE' AND "slot_minutes" IS NULL AND "max_patients" IS NULL
      AND (("start_minute" IS NULL AND "end_minute" IS NULL) OR ("start_minute" IS NOT NULL AND "end_minute" IS NOT NULL)))
    OR ("type" = 'EXTRA_SESSION' AND "start_minute" IS NOT NULL AND "end_minute" IS NOT NULL
      AND "slot_minutes" BETWEEN 5 AND 60 AND "max_patients" >= 1
      AND "max_patients" * "slot_minutes" <= "end_minute" - "start_minute"));
ALTER TABLE "opd_schedule_exceptions" ADD CONSTRAINT "opd_schedule_exceptions_times"
  CHECK ("start_minute" IS NULL OR ("start_minute" >= 0 AND "end_minute" <= 1440 AND "start_minute" < "end_minute"));
ALTER TABLE "opd_appointments" ADD CONSTRAINT "opd_appointments_slot"
  CHECK ("slot_minute" >= 0 AND "slot_minute" < 1440 AND "slot_minutes" BETWEEN 5 AND 60);
ALTER TABLE "opd_appointments" ADD CONSTRAINT "opd_appointments_cancel_reason"
  CHECK (("status" = 'CANCELLED') = ("cancel_reason" IS NOT NULL AND "cancelled_at" IS NOT NULL));
ALTER TABLE "opd_visits" ADD CONSTRAINT "opd_visits_token_positive" CHECK ("token_no" >= 1);
ALTER TABLE "opd_visits" ADD CONSTRAINT "opd_visits_fee"
  CHECK ("fee_paise" >= 0 AND ("fee_kind" = 'FOLLOW_UP') = ("follow_up_of_visit_id" IS NOT NULL)
         AND ("follow_up_of_visit_id" IS NULL OR "follow_up_of_visit_id" <> "id"));
ALTER TABLE "opd_token_counters" ADD CONSTRAINT "opd_token_counters_positive" CHECK ("last_no" >= 1);
