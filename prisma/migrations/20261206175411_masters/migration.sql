-- CreateEnum
CREATE TYPE "masters_department_type" AS ENUM ('CLINICAL', 'SERVICE', 'ADMIN');

-- CreateTable
CREATE TABLE "masters_hospital_profile" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL DEFAULT '',
    "gstin" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "registration_no" TEXT,
    "logo_file_key" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "masters_hospital_profile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "masters_departments" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "masters_department_type" NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "masters_departments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "masters_doctors" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "user_id" UUID,
    "name" TEXT NOT NULL,
    "qualification" TEXT NOT NULL DEFAULT '',
    "registration_no" TEXT,
    "registration_council" TEXT,
    "department_id" UUID NOT NULL,
    "consultation_fee_paise" BIGINT NOT NULL,
    "follow_up_fee_paise" BIGINT NOT NULL,
    "follow_up_days" INTEGER NOT NULL DEFAULT 7,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "masters_doctors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "masters_service_categories" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "masters_service_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "masters_services" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category_id" UUID NOT NULL,
    "department_id" UUID,
    "rate_paise" BIGINT NOT NULL,
    "gst_rate_bp" INTEGER NOT NULL DEFAULT 0,
    "hsn_sac" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "masters_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "masters_payer_types" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "masters_payer_types_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "masters_departments_code_key" ON "masters_departments"("code");

-- CreateIndex
CREATE INDEX "masters_departments_is_active_name_idx" ON "masters_departments"("is_active", "name");

-- CreateIndex
CREATE UNIQUE INDEX "masters_doctors_code_key" ON "masters_doctors"("code");

-- CreateIndex
CREATE UNIQUE INDEX "masters_doctors_user_id_key" ON "masters_doctors"("user_id");

-- CreateIndex
CREATE INDEX "masters_doctors_department_id_idx" ON "masters_doctors"("department_id");

-- CreateIndex
CREATE INDEX "masters_doctors_is_active_name_idx" ON "masters_doctors"("is_active", "name");

-- CreateIndex
CREATE UNIQUE INDEX "masters_service_categories_code_key" ON "masters_service_categories"("code");

-- CreateIndex
CREATE UNIQUE INDEX "masters_services_code_key" ON "masters_services"("code");

-- CreateIndex
CREATE INDEX "masters_services_category_id_idx" ON "masters_services"("category_id");

-- CreateIndex
CREATE INDEX "masters_services_is_active_name_idx" ON "masters_services"("is_active", "name");

-- CreateIndex
CREATE UNIQUE INDEX "masters_payer_types_code_key" ON "masters_payer_types"("code");

-- AddForeignKey
ALTER TABLE "masters_doctors" ADD CONSTRAINT "masters_doctors_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "masters_departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "masters_services" ADD CONSTRAINT "masters_services_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "masters_service_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "masters_services" ADD CONSTRAINT "masters_services_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "masters_departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Added by hand (A04): rules the database itself enforces.
ALTER TABLE "masters_hospital_profile" ADD CONSTRAINT "masters_hospital_profile_single_row" CHECK ("id" = 1);
ALTER TABLE "masters_doctors" ADD CONSTRAINT "masters_doctors_fees_non_negative"
  CHECK ("consultation_fee_paise" >= 0 AND "follow_up_fee_paise" >= 0);
ALTER TABLE "masters_doctors" ADD CONSTRAINT "masters_doctors_follow_up_days_range"
  CHECK ("follow_up_days" BETWEEN 0 AND 365);
ALTER TABLE "masters_services" ADD CONSTRAINT "masters_services_rate_non_negative" CHECK ("rate_paise" >= 0);
ALTER TABLE "masters_services" ADD CONSTRAINT "masters_services_gst_range" CHECK ("gst_rate_bp" BETWEEN 0 AND 10000);
