-- CreateEnum
CREATE TYPE "HrCategory" AS ENUM ('DOCTOR', 'NURSE', 'PARAMEDICAL', 'ADMIN', 'SUPPORT', 'CONTRACT', 'CONSULTANT');

-- CreateEnum
CREATE TYPE "HrEmployeeStatus" AS ENUM ('OFFERED', 'PROBATION', 'CONFIRMED', 'NOTICE', 'EXITED', 'SUSPENDED', 'ABSCONDED');

-- CreateEnum
CREATE TYPE "HrCredentialType" AS ENUM ('COUNCIL_REG', 'DEGREE', 'BLS', 'ACLS', 'PALS', 'INDEMNITY', 'OTHER');

-- CreateEnum
CREATE TYPE "HrCredentialStatus" AS ENUM ('SUBMITTED', 'VERIFIED', 'REVOKED');

-- CreateEnum
CREATE TYPE "HrPrivilegeLevel" AS ENUM ('INDEPENDENT', 'SUPERVISED');

-- CreateEnum
CREATE TYPE "HrPrivilegeStatus" AS ENUM ('REQUESTED', 'ACTIVE', 'SUSPENDED', 'REVOKED', 'REJECTED');

-- CreateEnum
CREATE TYPE "HrRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "HrAccrual" AS ENUM ('MONTHLY', 'YEARLY', 'NONE');

-- CreateEnum
CREATE TYPE "HrExitType" AS ENUM ('RESIGNATION', 'TERMINATION', 'RETIREMENT', 'ABSCONDING', 'DEATH', 'CONTRACT_END');

-- CreateEnum
CREATE TYPE "HrExitStatus" AS ENUM ('INITIATED', 'COMPLETED', 'WITHDRAWN');

-- CreateTable
CREATE TABLE "hr_employees" (
    "id" UUID NOT NULL,
    "emp_no" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "dob" DATE,
    "gender" TEXT,
    "mobile" TEXT NOT NULL,
    "email" TEXT,
    "address" TEXT,
    "category" "HrCategory" NOT NULL,
    "status" "HrEmployeeStatus" NOT NULL DEFAULT 'OFFERED',
    "department_id" UUID,
    "designation" TEXT NOT NULL,
    "grade" TEXT,
    "roles" TEXT[],
    "join_date" DATE NOT NULL,
    "confirmed_on" DATE,
    "pan" TEXT,
    "aadhaar_last4" TEXT,
    "uan" TEXT,
    "esic_no" TEXT,
    "bank_name" TEXT,
    "bank_account" TEXT,
    "bank_ifsc" TEXT,
    "bank_verified" BOOLEAN NOT NULL DEFAULT false,
    "user_id" UUID,
    "doctor_id" UUID,
    "suspend_reason" TEXT,
    "exited_on" DATE,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hr_employees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_employee_events" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "event" TEXT NOT NULL,
    "effective_on" DATE NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "note" TEXT,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hr_employee_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_onboarding_items" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "mandatory" BOOLEAN NOT NULL DEFAULT true,
    "done_at" TIMESTAMPTZ(3),
    "done_by_id" UUID,
    "note" TEXT,

    CONSTRAINT "hr_onboarding_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_documents" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "file_key" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hr_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_credentials" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "type" "HrCredentialType" NOT NULL,
    "number" TEXT NOT NULL,
    "issuing_body" TEXT NOT NULL,
    "valid_from" DATE,
    "valid_till" DATE,
    "hard_stop" BOOLEAN NOT NULL DEFAULT false,
    "status" "HrCredentialStatus" NOT NULL DEFAULT 'SUBMITTED',
    "verify_method" TEXT,
    "verified_by_id" UUID,
    "verified_at" TIMESTAMPTZ(3),
    "revoke_reason" TEXT,
    "file_key" TEXT,
    "reminded_days" INTEGER,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hr_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_privileges" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "level" "HrPrivilegeLevel" NOT NULL,
    "status" "HrPrivilegeStatus" NOT NULL DEFAULT 'REQUESTED',
    "review_due" DATE,
    "note" TEXT,
    "requested_by_id" UUID NOT NULL,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "decision_note" TEXT,
    "suspend_reason" TEXT,
    "suspended_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hr_privileges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_shifts" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "start_minute" INTEGER NOT NULL,
    "end_minute" INTEGER NOT NULL,
    "is_night" BOOLEAN NOT NULL DEFAULT false,
    "is_off" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hr_shifts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_roster_requirements" (
    "id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "shift_code" TEXT NOT NULL,
    "category" "HrCategory",
    "min_staff" INTEGER NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hr_roster_requirements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_roster_entries" (
    "id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "shift_code" TEXT NOT NULL,
    "published" BOOLEAN NOT NULL DEFAULT false,
    "change_reason" TEXT,
    "updated_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hr_roster_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_roster_publishes" (
    "id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "from" DATE NOT NULL,
    "to" DATE NOT NULL,
    "violations" JSONB NOT NULL,
    "override_reason" TEXT,
    "by_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hr_roster_publishes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_roster_swaps" (
    "id" UUID NOT NULL,
    "entry_a_id" UUID NOT NULL,
    "entry_b_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "HrRequestStatus" NOT NULL DEFAULT 'PENDING',
    "requested_by_id" UUID NOT NULL,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "decision_note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hr_roster_swaps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_punches" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "source" TEXT NOT NULL,
    "device_id" TEXT,
    "regularisation_id" UUID,
    "by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hr_punches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_regularisations" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "in_at" TIMESTAMPTZ(3),
    "out_at" TIMESTAMPTZ(3),
    "reason" TEXT NOT NULL,
    "status" "HrRequestStatus" NOT NULL DEFAULT 'PENDING',
    "requested_by_id" UUID NOT NULL,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "decision_note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hr_regularisations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_leave_types" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "paid" BOOLEAN NOT NULL DEFAULT true,
    "accrual" "HrAccrual" NOT NULL,
    "annual_half_days" INTEGER NOT NULL,
    "carry_max_half_days" INTEGER NOT NULL DEFAULT 0,
    "unlimited" BOOLEAN NOT NULL DEFAULT false,
    "notice_days" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hr_leave_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_leave_balances" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "leave_type_id" UUID NOT NULL,
    "year" INTEGER NOT NULL,
    "opening_half_days" INTEGER NOT NULL DEFAULT 0,
    "adjusted_half_days" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hr_leave_balances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_leave_requests" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "leave_type_id" UUID NOT NULL,
    "from" DATE NOT NULL,
    "to" DATE NOT NULL,
    "half_day" BOOLEAN NOT NULL DEFAULT false,
    "half_days" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "HrRequestStatus" NOT NULL DEFAULT 'PENDING',
    "applied_by_id" UUID NOT NULL,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "decision_note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hr_leave_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_exits" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "type" "HrExitType" NOT NULL,
    "notice_date" DATE NOT NULL,
    "last_working_day" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "HrExitStatus" NOT NULL DEFAULT 'INITIATED',
    "clearance" JSONB NOT NULL,
    "prior_status" "HrEmployeeStatus" NOT NULL,
    "initiated_by_id" UUID NOT NULL,
    "completed_by_id" UUID,
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hr_exits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "hr_employees_emp_no_key" ON "hr_employees"("emp_no");

-- CreateIndex
CREATE UNIQUE INDEX "hr_employees_user_id_key" ON "hr_employees"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "hr_employees_doctor_id_key" ON "hr_employees"("doctor_id");

-- CreateIndex
CREATE INDEX "hr_employees_status_idx" ON "hr_employees"("status");

-- CreateIndex
CREATE INDEX "hr_employees_department_id_idx" ON "hr_employees"("department_id");

-- CreateIndex
CREATE INDEX "hr_employees_name_idx" ON "hr_employees"("name");

-- CreateIndex
CREATE INDEX "hr_employee_events_employee_id_at_idx" ON "hr_employee_events"("employee_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "hr_onboarding_items_employee_id_key_key" ON "hr_onboarding_items"("employee_id", "key");

-- CreateIndex
CREATE INDEX "hr_documents_employee_id_idx" ON "hr_documents"("employee_id");

-- CreateIndex
CREATE INDEX "hr_credentials_employee_id_type_idx" ON "hr_credentials"("employee_id", "type");

-- CreateIndex
CREATE INDEX "hr_credentials_valid_till_idx" ON "hr_credentials"("valid_till");

-- CreateIndex
CREATE INDEX "hr_privileges_employee_id_code_idx" ON "hr_privileges"("employee_id", "code");

-- CreateIndex
CREATE INDEX "hr_privileges_status_idx" ON "hr_privileges"("status");

-- CreateIndex
CREATE UNIQUE INDEX "hr_shifts_code_key" ON "hr_shifts"("code");

-- CreateIndex
CREATE UNIQUE INDEX "hr_roster_requirements_department_id_shift_code_category_key" ON "hr_roster_requirements"("department_id", "shift_code", "category");

-- CreateIndex
CREATE INDEX "hr_roster_entries_department_id_date_idx" ON "hr_roster_entries"("department_id", "date");

-- CreateIndex
CREATE UNIQUE INDEX "hr_roster_entries_employee_id_date_key" ON "hr_roster_entries"("employee_id", "date");

-- CreateIndex
CREATE INDEX "hr_roster_publishes_department_id_from_idx" ON "hr_roster_publishes"("department_id", "from");

-- CreateIndex
CREATE INDEX "hr_roster_swaps_status_idx" ON "hr_roster_swaps"("status");

-- CreateIndex
CREATE INDEX "hr_punches_at_idx" ON "hr_punches"("at");

-- CreateIndex
CREATE UNIQUE INDEX "hr_punches_employee_id_at_key" ON "hr_punches"("employee_id", "at");

-- CreateIndex
CREATE INDEX "hr_regularisations_employee_id_date_idx" ON "hr_regularisations"("employee_id", "date");

-- CreateIndex
CREATE INDEX "hr_regularisations_status_idx" ON "hr_regularisations"("status");

-- CreateIndex
CREATE UNIQUE INDEX "hr_leave_types_code_key" ON "hr_leave_types"("code");

-- CreateIndex
CREATE UNIQUE INDEX "hr_leave_balances_employee_id_leave_type_id_year_key" ON "hr_leave_balances"("employee_id", "leave_type_id", "year");

-- CreateIndex
CREATE INDEX "hr_leave_requests_employee_id_from_idx" ON "hr_leave_requests"("employee_id", "from");

-- CreateIndex
CREATE INDEX "hr_leave_requests_status_idx" ON "hr_leave_requests"("status");

-- CreateIndex
CREATE UNIQUE INDEX "hr_exits_employee_id_key" ON "hr_exits"("employee_id");

-- CreateIndex
CREATE INDEX "hr_exits_status_last_working_day_idx" ON "hr_exits"("status", "last_working_day");

-- AddForeignKey
ALTER TABLE "hr_employee_events" ADD CONSTRAINT "hr_employee_events_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_onboarding_items" ADD CONSTRAINT "hr_onboarding_items_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_documents" ADD CONSTRAINT "hr_documents_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_credentials" ADD CONSTRAINT "hr_credentials_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_privileges" ADD CONSTRAINT "hr_privileges_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_roster_entries" ADD CONSTRAINT "hr_roster_entries_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_punches" ADD CONSTRAINT "hr_punches_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_regularisations" ADD CONSTRAINT "hr_regularisations_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_leave_balances" ADD CONSTRAINT "hr_leave_balances_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_leave_balances" ADD CONSTRAINT "hr_leave_balances_leave_type_id_fkey" FOREIGN KEY ("leave_type_id") REFERENCES "hr_leave_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_leave_requests" ADD CONSTRAINT "hr_leave_requests_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_leave_requests" ADD CONSTRAINT "hr_leave_requests_leave_type_id_fkey" FOREIGN KEY ("leave_type_id") REFERENCES "hr_leave_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_exits" ADD CONSTRAINT "hr_exits_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written checks (A23): quantities can never be negative or empty.
ALTER TABLE "hr_leave_requests" ADD CONSTRAINT "hr_leave_requests_half_days_pos" CHECK ("half_days" > 0);
ALTER TABLE "hr_leave_requests" ADD CONSTRAINT "hr_leave_requests_range" CHECK ("to" >= "from");
ALTER TABLE "hr_leave_types" ADD CONSTRAINT "hr_leave_types_quota_nonneg" CHECK ("annual_half_days" >= 0 AND "carry_max_half_days" >= 0);
ALTER TABLE "hr_roster_requirements" ADD CONSTRAINT "hr_roster_requirements_min_pos" CHECK ("min_staff" >= 0);
ALTER TABLE "hr_exits" ADD CONSTRAINT "hr_exits_dates" CHECK ("last_working_day" >= "notice_date");
