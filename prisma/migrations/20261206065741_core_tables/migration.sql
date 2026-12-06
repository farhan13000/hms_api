-- CreateTable
CREATE TABLE "core_audit_logs" (
    "id" UUID NOT NULL,
    "actor_id" UUID,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "ip" TEXT,
    "request_id" TEXT,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "core_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core_idempotency_keys" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "status" INTEGER,
    "response_body" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "core_idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core_settings" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "core_settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "core_number_sequences" (
    "id" UUID NOT NULL,
    "doc_type" TEXT NOT NULL,
    "fy" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "padding" INTEGER NOT NULL DEFAULT 6,
    "next_value" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "core_number_sequences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core_notify_messages" (
    "id" UUID NOT NULL,
    "channel" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "template" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),

    CONSTRAINT "core_notify_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "core_audit_logs_entity_entity_id_idx" ON "core_audit_logs"("entity", "entity_id");

-- CreateIndex
CREATE INDEX "core_audit_logs_actor_id_at_idx" ON "core_audit_logs"("actor_id", "at");

-- CreateIndex
CREATE INDEX "core_idempotency_keys_created_at_idx" ON "core_idempotency_keys"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "core_idempotency_keys_key_user_id_key" ON "core_idempotency_keys"("key", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "core_number_sequences_doc_type_fy_key" ON "core_number_sequences"("doc_type", "fy");

-- CreateIndex
CREATE INDEX "core_notify_messages_status_created_at_idx" ON "core_notify_messages"("status", "created_at");

-- ---------------------------------------------------------------------------------------------
-- Added by hand (A02): rules Prisma cannot express.
-- ---------------------------------------------------------------------------------------------

-- Audit rows are append-only: block UPDATE and DELETE (TRUNCATE stays possible for test resets).
CREATE FUNCTION core_audit_logs_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'core_audit_logs is append-only (% is not allowed)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER core_audit_logs_no_update_delete
  BEFORE UPDATE OR DELETE ON "core_audit_logs"
  FOR EACH ROW EXECUTE FUNCTION core_audit_logs_append_only();

-- Number sequences: numbers start at 1, padding is sane, fy looks like 2026-27.
ALTER TABLE "core_number_sequences"
  ADD CONSTRAINT "core_number_sequences_next_value_check" CHECK ("next_value" >= 1),
  ADD CONSTRAINT "core_number_sequences_padding_check" CHECK ("padding" BETWEEN 1 AND 12),
  ADD CONSTRAINT "core_number_sequences_fy_check" CHECK ("fy" ~ '^[0-9]{4}-[0-9]{2}$');

-- Idempotency: a finished entry has both a status and a response.
ALTER TABLE "core_idempotency_keys"
  ADD CONSTRAINT "core_idempotency_keys_done_check" CHECK (("status" IS NULL) = ("response_body" IS NULL));
