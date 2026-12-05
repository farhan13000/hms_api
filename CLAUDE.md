# HMS API: context for AI coding agents (save as CLAUDE.md in the hms-api repo root)

## Product
Hospital Management Software for Indian hospitals, built by ONE developer with AI agents.
Scope before go-live: ALL 12 modules (M01 registration, M02 OPD, M03 IPD, M04 EMR, M05 pharmacy, M06 lab, M07 radiology,
M08 billing + insurance, M09 ER / OT / ICU, M10 HR + payroll, M11 procurement + assets, M12 analytics), ABDM, patient portal,
notifications. Built phase by phase; the step prompt says which part of a spec to build now.
One deployment per hospital (not multi-tenant). Simplicity and correctness over cleverness.
Platform first: no Docker; infrastructure (CI, deploy, Sentry, R2, backups) arrives in step D01.
The frontend is a separate repo (hms-web) next to this one in the workspace; it talks to this API only over HTTP.
Module specs (workspace root) are the source of truth for behaviour: ../docs/specs/M01.md ... M12.md.
If code and spec disagree, write it in PROGRESS.md "Open questions"; never diverge silently.

## Stack (final; do not change without asking)
Node.js 22 (22.12+) · TypeScript strict (ESM) · Express 5 · PostgreSQL on Neon · Prisma ORM 7 with the Neon driver adapter
· Zod · jose (JWT) · argon2 · cookie-parser · helmet · cors · express-rate-limit · pino + pino-http · uuidv7
· date-fns + date-fns-tz · pdfmake · @asteasolutions/zod-to-openapi · Vitest + Supertest · pnpm.
From D01: Sentry, Cloudflare R2, Vercel (a VPS later), so the code must stay serverless-safe from day one.

## Database (Neon, no Docker)
- Branches: dev (daily work, .env), test (automated tests only, .env.test, wiped by tests), main (production from D01).
- DATABASE_URL = pooled connection (host has -pooler), used by PrismaClient through the Neon adapter.
- DIRECT_URL = direct connection, used by the Prisma CLI (migrations) via the Prisma config file. No url in schema.prisma.
- DB_BRANCH names the branch; the test setup refuses to reset anything unless DB_BRANCH=test.
- If prisma migrate dev asks to reset the dev database: stop and ask me.

## Folder structure
src/app.ts            Express app (middleware + routes), exported; Vercel uses it from D01
src/server.ts         app.listen() for local dev and the future VPS
src/config/env.ts     all env vars, validated with Zod at startup
src/lib/              prisma, logger, errors, audit, ids, money, time, numbering, jobs, notify, storage, pdf, openapi
src/middleware/       requestId, auth, requirePermission, validate, idempotency, errorHandler
src/modules/<name>/   routes.ts · service.ts (business rules + transactions) · schemas.ts (Zod + OpenAPI) · *.test.ts
api/index.ts          Vercel entry: export default app
prisma/               schema.prisma + migrations (connection settings live in the Prisma config file)
docs/                 checklists/ · decisions.md · deploy.md · runbook-restore.md
(specs and PROGRESS.md live in the workspace root: ../docs/specs, ../PROGRESS.md)

## Rules (non-negotiable)
- Routes are thin: validate input (Zod), call the service, return. Business rules live in service.ts.
- A module never queries another module's tables; it calls that module's service functions.
- Table names carry the module prefix: model BillingInvoice { ... @@map("billing_invoices") }.
- IDs: UUIDv7 (lib/ids.ts). Human numbers (UHID, bill no., receipt no.) only from lib/numbering.ts:
  gapless, per financial year (April-March), taken inside the caller's transaction with SELECT ... FOR UPDATE.
- Money: integer paise everywhere. DB column BigInt; API JSON sends paise as a number. Never floats,
  never rupees with decimals in calculations. GST per line, rounded to paise with one documented rule.
- Any write that touches money or stock runs inside prisma.$transaction(async (tx) => { ... }).
- Stock can never go negative: CHECK (qty >= 0) added by hand in migration SQL
  (prisma migrate dev --create-only, then edit the SQL) and also checked in the service.
- POST endpoints that create bills, payments, refunds or sales require an Idempotency-Key header;
  key + response stored for 24 h; a repeat returns the same response.
- Every create / update / cancel writes an audit row (actor, action, entity, entityId, before, after, at, ip). Append-only.
- Never hard-delete bills, payments, prescriptions or patients: cancel with a reason (credit note for money).
- Errors: RFC 7807 JSON {type, title, status, code, detail, errors?}. code is a stable UPPER_SNAKE string
  (e.g. PAYMENT_EXCEEDS_DUE) that the frontend relies on.
- Time: store timestamptz in UTC; format in IST (Asia/Kolkata) only in PDFs and reports.
- Privacy: no patient name, mobile or Aadhaar in logs (pino redact). Aadhaar is never stored.
- Settings over constants: GST rates, discount limits, cash limits, token reset time live in the settings table.
- All routes under /api/v1. Every route registers its Zod schemas in the OpenAPI registry;
  GET /api/v1/openapi.json serves the spec (hms-web generates its typed client from it with orval).
- Serverless-safe: no in-memory state between requests, files only through lib/storage.ts (local folder now, R2 from D01),
  no long work inside a request (lib/jobs.ts), one PrismaClient per process.

## Auth (own JWT)
- POST /api/v1/auth/login returns an access token (JWT, 15 min, in the JSON body) and sets a refresh token
  (random 256-bit) as an httpOnly, Secure, SameSite=Lax cookie with path /api/v1/auth, valid 8 h.
  (Secure is relaxed only on http://localhost in development.)
- Refresh tokens are stored hashed (sha256) in auth_sessions (userId, family, expiresAt, revokedAt, ip, userAgent),
  rotated on every /auth/refresh; reuse of a revoked token revokes the whole family.
- Passwords: argon2id. Login rate limit; account locked 15 min after 5 failures. Audit login success, failure, logout.
- Access token claims: sub (userId), roles, sid. requirePermission('billing.refund') checks the role-to-permission
  mapping from the DB (cached per instance for 60 s).
- Roles (seeded in A03): ADMIN, RECEPTIONIST, DOCTOR, NURSE, WARD_SISTER, CASHIER, BILLING_EXECUTIVE, INSURANCE_DESK,
  PHARMACIST, STORE_KEEPER, PURCHASE_OFFICER, LAB_TECHNICIAN, PATHOLOGIST, RADIOGRAPHER, RADIOLOGIST, ER_DOCTOR,
  OT_STAFF, ANAESTHETIST, HR_EXECUTIVE, PAYROLL_OFFICER, BIOMEDICAL_ENGINEER, ACCOUNTS, MANAGEMENT, HOD.

## How the agent works
1. Start: read CLAUDE.md, PROGRESS.md, the step prompt and the spec it names.
2. Show a short plan (files, tables, endpoints, tests). Wait for my "go".
3. Implement in small commits (Conventional Commits). Explain non-obvious code in plain words: the developer is learning.
4. Before saying done: pnpm lint && pnpm typecheck && pnpm test; show the output.
5. Tests are mandatory for money, stock, numbering, auth and permission rules.
6. End: update the workspace root PROGRESS.md, including "API ready for web" with the new endpoints.

## Do not
Add libraries not listed without asking · add Docker files · use floats for money · build SQL by string concatenation
· put secrets in code · disable lint or type rules · put business logic in routes · delete financial or clinical data
· point tests at any branch other than test.
