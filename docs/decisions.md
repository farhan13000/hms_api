# Decisions (hms-api)

One entry per decision: date, what, why. Newest last. Changing one needs a new entry, not an edit.

## 2026-12-06 · No Docker

Everything runs with Node 22 + pnpm on the developer's machine; the database is hosted (Neon).
Why: one developer, platform first. No local containers to install, start or keep in sync. CI, hosting, Sentry,
R2 and backups arrive together in step D01 (end of Phase 1). No Dockerfile or compose file in this repo.

## 2026-12-06 · Neon branches: dev, test, main

One Neon project (long-paper-81570177, region ap-southeast-1) with three branches:

- `dev` — daily work. `.env`, `DB_BRANCH=dev`.
- `test` — automated tests only; wiped at the start of every test run. `.env.test`, `DB_BRANCH=test`.
- `production` (the default branch, "main" in the build plan) — untouched until D01, when it becomes production.

Each branch gives two connection strings: pooled (`-pooler` host) as `DATABASE_URL` for the app, direct as
`DIRECT_URL` for migrations. `test/branch-guard.ts` refuses to reset anything unless `DB_BRANCH=test` and the test
endpoint differs from the one in `.env`. dev and test were created without an expiry date.

## 2026-12-06 · Prisma ORM 7 with the Neon driver adapter

- `prisma`, `@prisma/client`, `@prisma/adapter-neon` pinned to the same version (7.10.1). npm's `latest` tag for the
  `prisma` CLI is an 8.0 release candidate; upgrading the major version is a separate decision.
- Generator `prisma-client` (Prisma 7), output `src/generated/prisma` (not committed; `postinstall` runs `prisma generate`).
- The CLI connection lives in `prisma.config.ts` and uses `DIRECT_URL`; `schema.prisma` has no url.
  `prisma.config.ts` loads `.env` (or `ENV_FILE`) with `process.loadEnvFile`, which never overrides variables that are
  already set; no dotenv dependency.
- The app uses one `PrismaClient` with `PrismaNeon` on the pooled `DATABASE_URL` (serverless-safe for Vercel in D01).
- With no models yet, `prisma migrate dev` creates nothing, so the first migration `20261206000000_init` was written by
  hand (`SELECT 1`) to start the migration history.

## 2026-12-06 · Tooling details

- pnpm 12 blocks dependency build scripts; `pnpm-workspace.yaml` `allowBuilds` approves only `prisma`,
  `@prisma/engines` and `esbuild`.
- Env files are loaded by Node itself (`--env-file` in dev/start, `util.parseEnv` in tests), not by a library.
- Prisma 7 refuses `migrate reset` when it detects an AI agent unless the user consents
  (`PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION`). This is not set anywhere in the repo: the developer runs
  `pnpm test` directly, or gives consent per run when the agent runs it.

## 2026-12-06 · A02 core libraries

- **Errors**: RFC 7807 bodies with `type` = `urn:hms:problem:<code-in-kebab-case>`, plus `requestId`. Content type
  `application/problem+json`. Unknown errors show their message and stack only outside production.
- **Money rounding rule** (the one rule): round half away from zero to whole paise, done once, with BigInt maths
  (`lib/money.ts` `percentage`). Rates may have at most 2 decimals (basis points).
- **Amounts in words** use the Indian system (thousand, lakh, crore): "… Rupees and … Paise Only".
- **Financial year** is decided by the IST calendar date (April to March), label `2026-27`.
- **Numbering**: `SELECT … FOR UPDATE` on the series row inside the caller's transaction (gapless; a rollback gives
  the number back). A new financial year copies prefix and padding from the previous year; a document type with no
  series at all is a 409 `NUMBER_SERIES_NOT_CONFIGURED` (A04 sets the series up).
- **Audit** rows are append-only: a trigger (`core_audit_logs_append_only`) rejects UPDATE and DELETE.
- **Idempotency**: keys are per user (`anonymous` until A03); stored responses for status < 500 only; a repeat while
  the first request runs is 409 `IDEMPOTENCY_KEY_IN_PROGRESS`; entries older than 24 h are ignored and purged.
- **Platform tables** carry the `core_` prefix: `core_audit_logs`, `core_idempotency_keys`, `core_settings`,
  `core_number_sequences`, `core_notify_messages`.
- **OpenAPI 3.0.3** (not 3.1) with server URL `/api/v1` and paths relative to it, so orval's generated URLs fit
  hms-web's axios `baseURL: '/api/v1'`. Swagger UI (`swagger-ui-express`, approved by the developer) only outside
  production. Its dependency `@scarf/scarf` (install-time analytics) is denied in `pnpm-workspace.yaml`.
- **Storage**: local folder `STORAGE_DIR` (git-ignored) behind the `Storage` interface; download links are
  HMAC-signed with `FILE_URL_SECRET` and expire (default 5 min), served by `GET /api/v1/files/*`.
- **Jobs** run in-process via `setImmediate` after the request for now (not safe on serverless; revisit in D01).

## 2026-12-06 · Transaction timeouts and the numbering race test

- PrismaClient default `transactionOptions: { maxWait: 10_000, timeout: 10_000 }` (Prisma's defaults are 2 s / 5 s).
  A test run failed with "Unable to start a transaction in the given time" on a fresh Neon connection; counter users
  would see the same as a failed save.
- The 200-call numbering race takes about 2-2.5 min over the network to Neon (Singapore). It keeps
  `SELECT … FOR UPDATE` as CLAUDE.md says; its limit is 5 min (the developer chose this over a single
  `UPDATE … RETURNING`).

## 2026-12-06 · A03 auth, roles and permissions

- **Tokens**: access JWT HS256 (`jose`), 15 min, claims `sub`, `roles`, `sid`, `pwc` (must change password),
  issuer `hms-api`, audience `hms`. Refresh token: 256 random bits (base64url) in cookie `hms_rt`, stored as sha256
  in `auth_sessions`, rotated on every refresh.
- **Session length**: fixed 8 h from login (no sliding); a rotated session keeps its family's `expiresAt`
  (developer accepted the default).
- **Reuse detection**: refreshing with a revoked token, or two refreshes racing on one token (conditional
  `updateMany`), revokes the whole family and is audited as `auth.refresh_reuse`.
- **Access tokens are not checked against the DB per request**: they live 15 min at most; logout, deactivation,
  password change and reset revoke refresh sessions, so access ends within 15 min. Permissions are read from the DB
  per role with a 60 s cache per instance, so role changes apply within a minute.
- **Lockout**: 5 failures → locked 15 min, counted in one SQL statement (parallel attempts cannot skip it). The
  lock end uses the API clock, the same clock the lock check uses (the database clock differed by ~1.5 s).
  Unknown usernames run a dummy argon2 verify so timing does not reveal which usernames exist.
- **Login rate limit**: express-rate-limit with a Postgres store (`core_rate_limits`) instead of its in-memory
  store, which would not hold on serverless (each instance has its own memory). Keyed by `req.ip` (trust proxy =
  loopback; revisit the proxy setting in D01).
- **Passwords**: argon2id (memory 19 MiB, time 2, OWASP baseline); 8-128 characters with a letter and a digit, not
  containing the username. Temporary passwords: 12 characters from an alphabet without look-alikes (0/O, 1/l/I).
- **First admin** comes from `ADMIN_USERNAME` / `ADMIN_PASSWORD` in `.env` via `pnpm db:seed`, created once, never
  overwritten (developer accepted the default). ADMIN has every permission without mapping rows.
- **Permission catalog** (`src/modules/auth/catalog.ts`) is a first version (~110 codes, 21 modules) with default
  role mappings using `module.*`; it must be checked against the module specs when they arrive (open question).
- **Admin safety**: an admin cannot deactivate themself or remove their own ADMIN role (409).
- **Guards** (`requireAuth`, `requirePermission`) declare params/query/body as `unknown`, and `auditMeta()` takes only
  the fields it reads, so they combine with `validate()` without type casts.

## 2026-12-06 · Small API changes requested in W02 (developer's "go 1 and 2")

- `ACCESS_TOKEN_TTL_SECONDS` (30-3600, optional) shortens access tokens outside production, so the web app's refresh
  logic can be tried by hand (e.g. 60). Production always uses 15 min whatever the setting says.
- Problems may carry extra RFC 7807 members (`AppError` `extensions`), listed in `ProblemSchema`. They are merged
  before the standard members, so they can never change `code` or `status`. First use: `ACCOUNT_LOCKED` sends
  `lockedUntil` (ISO time), so the web app can show the unlock time in Hindi as well as English.

## 2026-12-07 · A04 masters, settings, numbering formats

- **Permissions**: new `admin.masters.view` (MANAGEMENT, ACCOUNTS) for the master lists; `admin.masters.manage` for
  writes; `admin.settings.manage` for the hospital profile, settings and number formats. Picker endpoints
  (`/options`) need only a signed-in user, because registration, OPD and billing screens all use them.
- **No deletes**: masters are deactivated, never deleted (bills and visits will point at them). Pickers hide
  inactive rows; doctor pickers also hide doctors whose department is inactive.
- **Codes** are upper-cased before checking (`gen-med` = `GEN-MED`); a race on the unique index returns the same 409.
- **Doctor ↔ user link** is optional and stored without a foreign key (masters must not reach into auth tables);
  the service checks the user exists through the users service, and one user links to one doctor at most.
- **Hospital profile** is a single row (CHECK `id = 1`). `/hospital/public` returns only the name, for the login page.
  The logo is a file key only; the upload comes with the storage work.
- **Settings catalog** in code (`src/modules/settings/catalog.ts`): every key has a Zod rule and a default, checked
  on write and on read, so a bad row can never reach billing. Unknown keys are 404. OPD tokens are counted daily per
  doctor (the counter comes in A06); only the format and reset time are settings.
- **GST defaults** in the demo rate list: healthcare services 0 % (exempt), a few non-clinical extras (TV, attendant
  bed, cosmetic procedures) 18 %. To be confirmed with the hospital's CA (open question).
- **Number formats**: changing prefix or padding applies to the current financial year and keeps the count.
  `pnpm db:seed` creates a series for every document type that has none.
- **Demo data** (`pnpm db:seed:demo`) refuses to run unless `DB_BRANCH=dev`; it upserts by code and creates the
  hospital profile only if there is none.

## 2026-12-07 · G1 platform gate (v0.1.0)

- **Fresh clone installs without `.env`**: `prisma.config.ts` reads `process.env.DIRECT_URL` instead of
  `env('DIRECT_URL')`. `env()` throws when the variable is missing, and `pnpm install` runs `prisma generate`
  (no database needed) before anyone has made `.env`. Migrate and seed still stop without a URL.
- **Long test files refresh their tokens**: on a slow Neon hour `masters.test.ts` took 22 minutes and every test
  after the 15-minute access token got 401. `keepFresh()` (test/auth-helpers.ts), called in `beforeEach`, refreshes
  sessions older than 10 minutes through `POST /auth/refresh`, the same way the web app does.
- **Dropped Neon connections hang requests**: during the gate a dead pooled connection held one request for
  4 minutes before "Connection terminated unexpectedly". A client-side query / connection time limit on the Neon
  pool is deferred to D01 (developer's choice), where pool settings are tuned for the real host.

## 2026-12-10 · A05 patient registration

- **UHID** = the platform number (`UHID/2026-27/000123`, gapless per financial year, from `lib/numbering`) + `-` +
  a Luhn check digit over the digits of the number. Search accepts the UHID with or without the check digit; a wrong
  check digit finds nothing, so a typing mistake never opens the wrong patient.
- **Sensitive fields** (first / middle / last name, gender, DOB): a PATCH that changes them is 422 `SENSITIVE_FIELD`
  unless the user has the new permission `patient.edit_sensitive` (ADMIN for now) and gives a reason; the reason and
  the changed fields go to the audit row. Replacing an estimated DOB with a real one is a normal edit (spec edge case).
  The spec's change-request / approval workflow comes later.
- **Duplicate search** uses `pg_trgm` on a lower-case `search_name` column (GIN index): candidates with
  `similarity ≥ 0.3` (the `%` operator default) or the same mobile, then scored in code with the spec's weights.
  Name search uses `word_similarity ≥ 0.4` so part of a name matches. Mobile alone never blocks (families share phones).
- **Two counters registering the same person at once**: `pg_advisory_xact_lock` on the mobile inside the create
  transaction, then the duplicate check; the second counter sees the first patient and gets the duplicate warning.
- **Idempotency stores only 2xx responses**: a 409 / 422 would otherwise be replayed for the same key, so the
  duplicate override (same Idempotency-Key, corrected body) could never succeed. Applies to every route using it.
- **Merge, simplified**: one ADMIN action with a reason (no MRD approval step yet). The loser becomes `MERGED` with
  `mergedIntoId`; records merged into it earlier are re-pointed; alerts move to the survivor; `patient_merges` keeps a
  snapshot of both for a later unmerge. Other modules' records move when those modules exist (they will look up the
  survivor).
- **PDFs**: pdfmake with the built-in Helvetica font only; URL and local file access are switched off except the
  standard font names. Helvetica has no ₹ glyph, so PDFs write money as "Rs.".
- **Mobile** is required in A05 and stored as plain 10 digits; encryption at rest and "no mobile, with a reason" are
  open questions.

## 2026-12-10 · A06 OPD appointments and token queue

- **No slot table**: slots are worked out on each request from the weekly sessions and that day's exceptions (the
  spec's nightly slot generator is not needed at this size). Times are stored as minutes after midnight IST.
- **No double booking, two layers**: a transaction lock per doctor + date (`pg_advisory_xact_lock`) makes bookings
  of one doctor's day take turns, so the checks (slot free, patient not booked that day, session not full) see each
  other; partial unique indexes (`status NOT IN ('CANCELLED','NO_SHOW')`) on doctor + date + slot and on patient +
  doctor + date are the last line. They use Prisma's `partialIndexes` preview feature; the WHERE text in
  schema.prisma is written exactly as Postgres stores it, or every `migrate dev` would re-create the indexes.
- **Tokens**: one counter row per doctor per token day, raised with `INSERT … ON CONFLICT DO UPDATE … RETURNING`
  inside the check-in transaction. The row lock makes same-doctor check-ins take turns (sequential, no repeats, a
  failed check-in gives its number back). The token is taken last so the lock is held only for the insert. One
  hospital-wide prefix (`opd.tokenFormat`), not a letter per room; the printed label is stored on the visit.
- **Token day** starts at `opd.tokenResetTime` (IST): before that time it is still the previous day's OPD.
- **Queue in Postgres, not Redis**: the spec's sorted-set queue is computed from `opd_visits` on each read
  (`queueBaseAt` set at check-in; priority credit from settings; cap of 5 places in `queueOrder`). TVs poll
  `GET /opd/display` (no WebSocket yet). Fine for one hospital; revisit if TC-20 load shows otherwise.
- **Follow-up fee**: the patient's latest full-fee visit with the same doctor, not a no-show, within the doctor's
  `followUpDays` → the doctor's `followUpFee` (may be ₹0), once per full-fee visit (unique `follow_up_of_visit_id`).
  The spec's department-wide free days are an open question.
- **Statuses**: wrong transitions answer 409 `INVALID_STATUS` (step wording; the spec says `INVALID_STATE`). Visit:
  WAITING → CALLED → IN_CONSULT → COMPLETED, or NO_SHOW at day end; the appointment follows its visit.
- **Merged / deceased patients**: merged → A05's 409 `PATIENT_MERGED` with the survivor (spec: 423); deceased or
  inactive → 423 `PATIENT_BLOCKED`.
- **Day end only for days that are over** (before today's token day), so it can never empty a running OPD.
- **Permissions**: new `opd.queue.call` (DOCTOR, NURSE), `opd.consult` (DOCTOR), `opd.schedule.manage` and
  `opd.display.manage` (ADMIN only). RECEPTIONIST now gets view / register / token.manage / queue.view instead of
  `opd.*`. The seed only adds mappings, so existing databases keep working after `pnpm db:seed`.
- **Display devices**: random 256-bit token shown once, stored as sha256, sent as `X-Display-Token`; last seen is
  written at most once a minute.
- **No appointment / visit numbers yet** (APT-…, OPD-…): the step does not ask; billing (A07) can add them through
  `lib/numbering` if needed.

## 2026-12-11 · A07 OP billing

Developer's "ok" to the A07 plan (four decisions):

1. **Fonts**: Noto Sans + Noto Sans Devanagari TTFs (SIL Open Font License) in `assets/fonts`, used by every PDF.
   pdfmake shapes Devanagari through fontkit (conjuncts and vowel signs join). Neither font covers both scripts, so
   `lib/pdf.ts` `mixed()` splits text into runs per script. The patient card uses it too. The font folder is found
   from the working directory or from `lib/pdf.ts`; the D01 deploy must ship `assets/` with the function.
2. **Billing numbers** follow the spec, not the A04 defaults: `OP/26-27/0000001`, `RC/`, `RF/`, `CN/` (new doc
   type CREDIT_NOTE). New column `core_number_sequences.short_fy`; the migration switches the old INV / RCP / RFD
   series only while unused. UHID keeps `UHID/2026-27/…`.
3. **Refunds need two people**: one asks (`billing.refund`), another approves (`billing.refund`, never the
   requester; a CHECK in the database too), a cashier pays out from an open shift (`billing.collect`), and the
   refund number is given then.
4. **Master rates are before GST**; GST is added on top per line.

Also decided while building (no spec conflict):

- Discount above the limit: 403 `APPROVAL_LIMIT`, or with `requestApproval: true` a pending request (202). Anyone
  with `billing.create` may ask; giving one within the role limit needs `billing.discount`; deciding needs new
  `billing.discount.approve` (BILLING_EXECUTIVE, ACCOUNTS, MANAGEMENT) and a limit covering it. ADMIN has no limit.
  While a request is pending the bill cannot change, be finalized or cancelled (409 `DISCOUNT_PENDING`).
- Shift approval: new `billing.shift.approve` (ACCOUNTS); never the cashier who closed it.
- Cash limit (`billing.cashPaymentLimitPaise`) checked per bill and per patient per IST day.
- A free visit (₹0 follow-up) leaves no charge. Charges of no-show visits stay open (open question).
- The CASH payer type is now part of `pnpm db:seed` (bills default to it).
- `PAYMENT_NOT_CONFIRMED` (gateway) is not used yet: every payment is entered by the cashier with its reference.

## 2026-12-13 · Billing gaps found at the W06 handoff

- **Line discounts**: `POST …/discount` takes `{amount, lines[{lineId, amount}]}`; `amount` is the bill share. Line
  discounts apply first, the bill share is spread over what is left. One limit check on the total. A pending
  request keeps the split (`billAmount`, `lines`) and is applied exactly as asked. Stored as `line_discount_paise`
  per line and `bill_discount_paise` on the bill (CHECKs: 0..discount). Old bills: line discount 0, bill discount =
  discount.
- **Qty change**: `PATCH …/lines/:lineId {qty}` only for rate-list lines; charge lines keep the qty their module
  sent (422 `LINE_QTY_FIXED`). Removes any discount, like add / remove.
- **Bills list**: `cashierId` matches the user who made the bill or took one of its payments; `mode` matches a
  confirmed payment in that mode. Dates are the bill's creation day in IST.
- **Audit trail** per bill reads the shared audit table (`lib/audit.auditTrail`) for the bill, its charges,
  discount requests, payments and refunds. Names come from the users service (`GET /users/names`, any signed-in
  user: names only, no contact or roles).

## 2026-12-13 · A08 medical store and stock

- **Sale = bill**: a counter sale is finalized in one step. One transaction takes the stock (per batch), writes the
  ledger and H1 register, and makes a FINAL billing invoice of kind `PHARMACY` (number `PH/26-27/0000001`, the
  `PHARMACY_SALE` series changed from `PHS/2026-27/000001` while unused: GST allows 16 characters). Payment is taken
  on that bill through `POST /billing/payments`; PHARMACIST now has `billing.view` + `billing.collect` (and opens a
  cashier shift at the pharmacy counter).
- **Walk-ins**: `billing_invoices.patient_id` and `billing_payments.patient_id` may be null, only for a pharmacy
  bill, which then carries `customer_name` (+ mobile) (CHECK). The 269ST cash limit then counts that bill only.
- **MRP includes GST**: pharmacy bill lines are `tax_inclusive`: amount = qty x rate (rate ≤ MRP), taxable =
  amount x 10000 / (10000 + rate) half up, GST = amount - taxable (`rules.inclusiveSplit`). The bill total is
  rounded to the rupee like OP bills. The line and bill CHECKs allow either form, by `tax_inclusive` / `kind`.
- **Selling below MRP** needs `pharmacy.discount` and is at most `pharmacy.maxDiscountBp` below MRP (default 10 %),
  else 422 `DISCOUNT_ABOVE_LIMIT`. No approval flow yet.
- **Cancel vs return**: an unpaid sale is cancelled (stock back, the bill cancelled with a CANCEL credit note). A
  fully paid sale is returned (within `pharmacy.returnWindowDays`, 7): a RETURN credit note for the units
  (`rules.returnCredit`: running total, so partial returns add up to the line amount; the last unit back takes the
  rest of the bill total, round-off included), `credited_paise` on the bill, and refund requests on the bill's
  payments (oldest first) that go through the normal approve / pay-out flow. A partly paid sale can do neither
  (409): collect or refund first. Billing's own cancel refuses pharmacy bills (409 `PHARMACY_BILL`). Credit notes
  are now many per bill: one CANCEL at most (partial unique index), any number of RETURN.
- **Stock moves** only through `stock.moveStock`: out = `UPDATE … WHERE qty + change >= 0 RETURNING qty` (no row =
  409 `INSUFFICIENT_STOCK`), in = `INSERT … ON CONFLICT DO UPDATE`. The row lock makes `balance_after` exact. The
  FEFO pick is read before the transaction (short transactions); if someone sells that batch meanwhile, the
  decrement fails and the sale answers 409 (try again) instead of silently picking another batch.
- **Quantities** are in the unit sold (tablet, bottle); `pack_size` is for display and GRN entry help. MRP and
  purchase rate are stored per unit.
- **Sellable**: expiry after today + `pharmacy.minShelfDaysAtSale` (30). This is separate from
  `pharmacy.nearExpiryDays` (90, the report flag), so stock in its last 90 days can still be sold.
- **GRN**: a draft, then finalize. Same item + batch no. = the same batch; a different expiry or MRP for it is 422
  `BATCH_DETAILS_DIFFER`. Expiry within `stock.minShelfDaysAtGrn` (180, spec BR-17 "e.g. 6 months") is refused;
  MRP below the purchase rate is refused. A supplier invoice number is unique per supplier (cancelled GRNs aside).
- **Schedule X** sales are refused until the X / NDPS register exists (422 `SCHEDULE_X_NOT_SUPPORTED`). H and H1
  need the doctor's name, registration no. and Rx reference; H1 rows go to `pharmacy_h1_register` (append-only).
- **Batch mismatch** is 422 (the step) rather than 409 (spec error table): it is a check of what was sent.
- **Transactions** that move several batches use 60 s instead of the 10 s default (`STOCK_TX`): a 30-line GRN makes
  ~70 round trips to Neon.
- **New permission** `stock.master` (items and suppliers): STORE_KEEPER (stock.*) and PHARMACIST.

## 2026-12-14 · A09 basic OPD EMR

- **One note and one prescription per OPD visit** (`visit_id` unique), keyed by the OPD visit id; no encounter or
  care-team tables yet (A12). Visit, doctor, patient, item and user data come through the opd / masters / patient /
  stock / users services (`getVisit`, `doctorForEmr`, `activeAlerts`, `itemsByIds`, `userNames`).
- **Signed = locked, twice over**: the service answers 409 `NOTE_LOCKED` / `RX_LOCKED` (with a `FOR UPDATE` row lock so
  save and sign cannot cross), and triggers refuse any UPDATE / DELETE of a signed note or prescription and any change
  to a signed prescription's lines. Addenda are append-only (trigger), with a reason (≥ 3 characters).
- **Who signs**: the user linked to the visit's doctor in the doctor master, or a holder of the new permission
  `emr.sign.any` (403 `NOT_VISITS_DOCTOR` otherwise). DOCTOR's default list changed from `emr.*` to view / write /
  prescribe / sign so doctors do not get `emr.sign.any`; only ADMIN (super role) has it by default. Any `emr.write`
  user may save a draft (a resident or the nurse-assisted desk); signing is the doctor's.
- **Vitals**: `nursing.vitals.record` or `emr.write`. Impossible values are 422 `VALIDATION_FAILED`; values outside the
  usual range (`rules.USUAL_RANGE`, spec example temp 90–110 °F) are 422 `VITALS_OUT_OF_RANGE` unless
  `confirmOutOfRange`, and the row keeps `out_of_range = true`. BMI is computed from the same entry's weight and height.
  Stored as numeric (temperature 1 decimal, weight 2, height 1), not floats.
- **Frequency** is stored in the Indian notation the patient reads: "1-0-1", "½-0-½", "1-1-1-1", "SOS", "STAT"; OD / BD
  / TDS / QID / HS are turned into it (`rules.parseFrequency`). `perDay` and `courseUnits` (perDay × days, rounded up)
  are worked out on read.
- **Allergy warning without an allergy table**: the spec's allergy entity is not built yet, so the check reads the
  patient's active banner alerts that mention "allerg", takes their words (≥ 4 letters, not "allergy / severe /
  reaction …") and warns when a word is part of the drug's name or generic, or names a group in the setting
  `emr.allergyClasses` (e.g. penicillin → amoxicillin, ampicillin …) one of whose members is. Warnings never block
  (step: "warn, do not block"); the warnings present at signing are written into the sign audit row.
- **Duplicate warning**: the same generic (case / space-insensitive) or the same item on two lines.
- **Rx number** `RX/2026-27/000001`: lib/numbering only does per-financial-year series, so not the spec's
  `RX-YYMMDD-SEQ5` (open question). Given at signing, inside the sign transaction.
- **Draft lines are replaced** as a whole on each save (delete + insert inside the transaction, audited before / after);
  a signed prescription is never deleted.
- **Templates** belong to the signed-in user (`owner_id` = auth user), type NOTE or RX_SET, JSON content checked with
  the same schemas as a note / Rx line (RX_SET lines must still be active items). Name unique among the owner's active
  templates (partial unique index); "remove" = `isActive: false`.
- **PDF** A5: hospital header, doctor's name, qualification, registration no. and council, patient, weight (latest
  vitals), diagnosis, Rx lines with the dose in 1-0-1 and in words (English + Hindi), timing in both languages, Hindi
  instructions, advice and follow-up date from the note. `lib/pdf.mixed` now keeps symbols such as "½" and "°" in the
  Latin font (Noto Sans Devanagari has no glyph for them).

## 2026-12-14 · Gaps found at the A09 → W08 handoff

- **Drug search for doctors**: DOCTOR has no `stock.view`, so the prescription grid gets its own
  `GET /emr/drugs?search=&limit=` (`emr.prescribe`) through `stock.listItems`: active items only, and only name,
  generic, form, strength and schedule (no stock balances or prices). Doctors still cannot open the stock screens.
- **Paper size**: `GET /emr/prescriptions/:id/pdf?size=A5|A4` (default A5). A4 uses the same layout with wider dose /
  timing columns and 10.5 pt text.

## 2026-12-15 · IPD admission & beds (A11)

- **Block and floor are ward fields**, not their own tables: a ward sits in one block / floor, and the board filters by
  block. A scope tree can come later without changing the API shape much.
- **Bed state machine** (`rules.BED_TRANSITIONS`): AVAILABLE → RESERVED / OCCUPIED / BLOCKED; RESERVED → AVAILABLE /
  OCCUPIED; OCCUPIED → CLEANING / TEMP_ABSENT; TEMP_ABSENT → OCCUPIED / CLEANING; CLEANING → AVAILABLE / BLOCKED;
  BLOCKED → AVAILABLE. Anything else is 409 `INVALID_STATE` (the spec's code; the step prompt says INVALID_STATUS:
  open question). The spec's DISCHARGE_PENDING and VACATED are folded in: "discharge advised" is the admission's status,
  and a vacated bed is CLEANING with `cleaning_started_at` empty until housekeeping starts.
- **No double allocation**, three layers: (1) every bed change locks the bed row (`SELECT … FOR UPDATE`) and request /
  admission / transfer rows are locked before beds, always in that order; (2) partial unique indexes: one current
  patient per bed (`current_admission_id` unique, one open `ipd_bed_assignments` row per bed and per admission), one
  active admission per patient, one open request per patient, one active reservation per bed, one open transfer per
  admission; (3) CHECK `(status IN ('OCCUPIED','TEMP_ABSENT')) = (current_admission_id IS NOT NULL)`. A unique
  violation becomes 409 BED_NOT_AVAILABLE / ACTIVE_ADMISSION_EXISTS / TRANSFER_OPEN.
- **BED_NOT_AVAILABLE carries `suggestions`** (`[{bedId, code}]`, best first), a new optional member of the Problem
  schema, as the spec's example shows.
- **Reservations expire lazily** (serverless-safe, no timer): the board, the waitlist, suggestions, reserve, admit and
  transfer calls first release reservations whose `hold_until` has passed (each in its own short transaction, audited
  with no actor). The hold is `ipd.reservationHoldHours` after the planned time, or after now.
- **Deposit is not collected in A11** (agreed at the plan): the request and admission record the deposit to ask for
  and the estimate; collection with the IP account is billing's job in A14. An emergency is never held for it (BR-03).
- **Waitlist order**: EMERGENCY > URGENT > ELECTIVE, then the longest wait (a bonus capped below one priority step, so a
  wait never lifts a request over a higher priority). ER boarding and ICU step-down as their own levels come later.
- **Gender rule**: ward MALE / FEMALE compares with the patient's M / F; OTHER / UNKNOWN need the override for a
  single-gender ward; PAEDIATRIC takes up to `ipd.paediatricMaxAgeYears`. Override = `genderOverrideReason` +
  `ipd.gender.override`, stored on the admission and flagged in the admit audit row.
- **Roles** (defaults): RECEPTIONIST admits, raises requests, issues passes. DOCTOR raises requests, advises discharge,
  changes EDD, requests / accepts transfers, clears items. WARD_SISTER also admits (bed allocation on the ward, needed
  for her gender override), transfers, accepts, manages beds and cleaning, clears items, discharges, issues passes,
  overrides the gender rule. BILLING_EXECUTIVE / INSURANCE_DESK / PHARMACIST clear items (pharmacist also `ipd.view`).
  `ipd.transfer.override` and `ipd.master.manage` are ADMIN only.
- **Numbers**: `IP/2026-27/000001` and `TRF/2026-27/000001` (lib/numbering per-FY series; the spec shows
  `IP-26-018442` / `TRF-YYMMDD-SEQ4`: open question). Passes are `PASS-<IP no.>-<n>`, numbered under the admission
  lock.
- **Transfers**: a ward with `acceptanceRequired` (ICU) needs ACCEPTED before completion, or `overrideReason` with
  `ipd.transfer.override` (BR-09). Completion needs the SBAR note (≥ 10 characters) and every handover box ticked
  (BR-10), and for an UPGRADE an `UPGRADE_CONSENT` document (BR-08). The old bed goes to CLEANING (terminal for
  isolation), a new `ipd_bed_assignments` row starts at the completion time (billing charges from it). A doctor
  transfer is `POST /ipd/admissions/:id/change-doctor`; its history is the audit trail.
- **Temporary absence** keeps the bed (TEMP_ABSENT, still pointing at the admission); while away, only a transfer is refused (409
  PATIENT_AWAY). Overdue after `ipd.tempAbsenceMaxHours` is a board flag.
- **Passes**: the QR text is `<passId>.<HMAC>` signed with FILE_URL_SECRET under an "ipd-pass" prefix (so it can
  never pass as a file-URL signature). A visitor pass ends at midnight IST; an attendant pass at discharge. Every
  scan is logged (refused ones too, append-only), then refused scans answer 422 PASS_INVALID / OUTSIDE_VISITING_HOURS.
  ICU / NICU / HDU entry (any pass) only inside `ipd.icuVisitingHours`.
- **Discharge checklist** comes from `ipd.dischargeChecklist` when discharge is advised (TPA only for non-cash payers);
  cancelling the advice deletes it. NA only for non-mandatory items. SUMMARY is cleared by hand until the signed
  summary exists (A12). NORMAL / REFERRED need the advice and all mandatory items; LAMA / DAMA the form + witness;
  EXPIRED cause and time of death (patient → DECEASED via `patient.markDeceased` in the same transaction, bed terminal
  cleaning, no clearance wait: BR-15); ABSCONDED a note.
- **Documents** are uploaded as the raw body (`express.raw` on the route, PDF / JPEG / PNG, 5 MB) to lib/storage under
  `ipd/<admissionId>/<id>.<ext>`; no multipart library.
- **For other modules**: `currentLocation(patientId)` (pharmacy, A13) and `bedTimeline(admissionId)` (billing, A14)
  are pull functions; events / notifications come with lib/jobs later.

## 2026-12-15 · Inpatient EMR and nursing (A12)

- **Keyed by the IPD admission.** Orders, IP notes, the discharge summary, the death record, ward vitals and every
  nursing table carry `admission_id` (+ `patient_id`); there is no encounter or care-team table yet (open question).
  Admission data comes only through `ipd.admissionForEmr` / `activeAdmissionsForEmr`; recording needs ADMITTED or
  DISCHARGE_ADVISED (409 INVALID_STATE).
- **Module boundaries.** `emr/ip-*` owns orders, notes, summary, death record and `emr_vitals` (ward vitals are
  written through `emr.recordWardVitals`, `visit_id` is now nullable with a one-of CHECK). `nursing/*` owns the
  assessment, scores, I/O, notes, handovers, tasks and the MAR. `nursing/mar.ts` takes plain order data, so the EMR
  order service schedules and cancels doses without a circular import; nursing reads orders through the EMR service.
- **Orders** are numbered `ORD/2026-27/000001`. Medication frequency is A09's notation (1-0-1, BD, TDS, HS …) or
  Q1H … Q24H, STAT, SOS; SOS (or `prn: true`) is never scheduled, each dose is recorded when given. High-risk =
  part of the drug / generic name in `emr.highRiskDrugs`. Allergy and duplicate (against running orders) warnings are
  stored on the order and never block. Medication orders need `emr.prescribe`, other orders `emr.write`. Stop needs a
  reason: CANCELLED when nothing was given (or for a lab / radiology / procedure order), DISCONTINUED after a dose (or
  a running diet / nursing instruction). No verbal orders and no resident co-sign yet (no such roles).
- **MAR schedule**: 3-slot frequencies at `nursing.marSlotTimes.three` (08:00 / 14:00 / 20:00 IST), 4-slot at `.four`
  (06 / 12 / 18 / 22), every-N-hours from the start time; dose per slot = order dose × the slot's units. A set course
  is generated whole (capped 30 days), an open order 48 h ahead and topped up when the MAR is read (unique
  (order, time) makes this idempotent). Stopping or completing an order cancels the DUE doses from now on; earlier
  ones stay (given / held / missed). OVERDUE / MISSED are read-time states (past ± window / 4 windows).
- **Administration checks** all run before anything is written: wristband = the IP number or the UHID (422
  PATIENT_MISMATCH), scanned item = the ordered item or has the ordered generic (DRUG_MISMATCH; generic substitution
  by the pharmacy is allowed), dose = as due (DOSE_MISMATCH), outside ± `nursing.marWindowMinutes` needs a reason and
  is marked late, a high-risk drug needs a witness who signs in with username + password (`auth.verifyWitness`: needs
  `nursing.mar.administer`, a different person, wrong passwords count toward that account's lockout). A recorded dose
  never changes (trigger).
- **IP notes** are drafted and signed by their writer (403 NOT_AUTHOR); signed = locked (409 + trigger), addenda with a
  reason. A note written over an hour after `eventAt` is a late entry (spec BR-02). Signing a CONSULTANT_VISIT note
  adds one billing charge (`sourceModule` IPD_VISIT, `sourceRef` the note) at the visiting doctor's consultation fee;
  `billing_charges` has no admission column yet, so A14 finds IPD charges by patient + source (A14 to decide).
- **Discharge summary** is auto-drafted once (provisional diagnosis as the final diagnosis, first progress note's
  subjective, procedure / lab / radiology orders, the admission line, running non-SOS medicines). The admission's
  doctor (linked user) or `emr.sign.any` signs, only after discharge is advised (or after discharge), with final
  diagnosis, ICD-10 and condition at discharge. Signing clears the SUMMARY checklist item in the same transaction
  (`ipd.markSummaryItemDone`). Advising discharge again rebuilds the checklist, so SUMMARY would need clearing by hand
  then.
- **Death record** (MCCD Part I / II, manner, pregnancy, autopsy, summary): DRAFT (emr.write) → SUBMITTED (emr.sign;
  time of death between admission and now, cause (a), summary) → APPROVED by someone else with the new
  `emr.death.approve` (ADMIN, HOD; 403 SAME_PERSON; CHECK in the database) or returned to draft with a reason. It does
  not block the IPD EXPIRED discharge (open question); the PDF prints only once approved.
- **NEWS2** (RCP 2017, SpO2 scale 1) is stored when every parameter is present (°F converted to °C); the ward list
  shows the latest score, when vitals are next due, MAR doses due now / overdue, open tasks and the latest Morse /
  Braden levels.

## A13 · M05 inpatient pharmacy (17-12-2026)

- **One document for every delivery**: `pharmacy_indents` (spec indent entity) with type PATIENT (verified orders for
  one patient), CART_FILL (the daily 24-hour supply, one per admission per day: unique (admission, day)),
  FLOOR_STOCK / CRASH_CART (a ward's own stock) and TRANSFER (store to store). Steps RAISED → PICKED → CHECKED →
  DISPATCHED → RECEIVED / PARTIAL; every step is an `UPDATE … WHERE status IN (…)`, so two clicks cannot both win.
  Picks (batch × qty per line) are only a plan until dispatch (nothing is reserved; a re-pick replaces them); dispatch
  takes the stock and answers 409 INSUFFICIENT_STOCK if it has gone.
- **Stock moves**: dispatch = ISSUE (patient) or TRANSFER_OUT (store) out of the sending store; receipt = TRANSFER_IN
  into the receiving store (stock in transit is "dispatched, not received"); missing units are resolved by the pharmacy
  as RESTOCKED (RETURN into the sending store) or LOST (recorded, no stock change: they left at dispatch). Floor-stock
  use = WARD_USE out of the ward store; resaleable returns = RETURN into the store they came from. All through
  `moveStock`.
- **Stores**: `stock_stores` gained `type` (MAIN / IP / WARD / OT / ICU / ER), `ward_id` (WARD only, CHECK; one active
  store per ward), `has_controlled`, `is_active`. Ward stores never send stock; the main store is the default sender.
  Par levels per store × item; `from-par` indents the shortfall.
- **Verification** (spec BR-03): `pharmacy_order_reviews` per EMR medication order: VERIFIED (stock item to dispense
  - units per dose) or QUERY (question to the doctor; the doctor answers with `emr.write`; the order cannot be issued
    until verified again). Units per dose default to the dose for counted units (tab, cap, vial, amp …, rounded up), else
  1. Unverified orders cannot be issued (409 RX_NOT_VERIFIED) and are skipped by the cart fill.
- **FEFO for inpatients**: a batch must stay in date `pharmacy.ipBufferDays` (7) past the course end (or past today
  for an open order), spec FEFO rule 1; a chosen batch that does not is 422 EXPIRY_BEFORE_COURSE_END, FEFO skips it.
- **Cart fill**: window = the day's `pharmacy.cartFillCutoff` (16:00 IST) for 24 hours; doses from the same MAR
  schedule rule the nursing module uses (`marSchedule`), so pharmacy and MAR agree; quantity = doses × units per dose −
  what is still on the ward (received − doses given × units per dose − returned). PRN and STAT orders are not in the
  cart fill (STAT goes as its own issue).
- **Worklist**: STAT lane = running STAT orders never issued, longest waiting first, with `escalate` at
  `pharmacy.statTargetMinutes.escalate` (20) and `overTarget` past `.target` (30); new lane = other running orders never
  issued; plus cart fills, floor stock / transfers and patient issues in progress.
- **High-alert check** (BR-20): an indent with a high-risk order (or an item named in `emr.highRiskDrugs`) is checked
  by someone other than the picker (403 SAME_PERSON).
- **Charges**: a patient issue is charged when the ward receives it, for what arrived: one charge per pick (billing
  `addCharge`, source PHARMACY_IP + pick id, so a retry never charges twice), at the batch MRP with GST worked back
  (`rateFromMrp`, half up to the paisa: the same rule a pharmacy bill line uses). Floor-stock use for a patient is
  charged per batch. No admission column on charges yet (as for IPD_VISIT, open question 55).
- **Returns credited exactly once**: billing `creditCharge` writes a `billing_charge_credits` row (source unique =
  the return line) and raises `credited_qty` on the open charge (CHECK credited ≤ qty; fully credited = CANCELLED);
  a bill takes qty − credited. A charge already on a bill answers 409 CHARGE_BILLED (credit note route, A14). Every
  accepted unit is credited, whatever its condition; only RESALEABLE goes back to stock (no quarantine store yet).
  `returned_qty` on the pick never exceeds `received_qty` (guarded UPDATE + CHECK).
- **Pharmacy clearance**: the PHARMACY discharge checklist item is cleared by `POST …/clear` or automatically when a
  DISCHARGE return is accepted and nothing else is waiting (no other requested return, no patient issue not received
  or resolved). `ipd.markChecklistItemDone` replaces the summary-only helper.
- **Controlled drugs**: StockSchedule gained NDPS. The registers (H1 / X / NDPS) are read from the stock ledger with a
  running sum per store × drug (window function), so the balance is the stock by construction; patient, ward,
  prescriber and signs come from `pharmacy_controlled_entries` (append-only, keyed by the ledger's ref) or, for counter
  sales, the A08 H1 register. Dispatch, returns and wastage of Schedule X / NDPS need a witness (another user with
  `pharmacy.ip.dispense`, `auth.verifyWitness`). X / NDPS stay refused at the counter (OP sale).
- **Permissions**: new `pharmacy.ip.view / ip.verify / ip.dispense / indent.create / indent.receive / ward.use /
return.request / store.manage / register.view`; NURSE gets ip.view, indent.receive, ward.use, return.request;
  WARD_SISTER also indent.create; PHARMACIST (pharmacy.*) also `stock.transfer`.

## A14 · M08 inpatient billing (19-12-2026)

- **One account per admission, made on first use**: `billing_ip_accounts` (unique admission). The billing desk list,
  the by-admission read and the daily run create missing accounts, so ipd does not call billing (no import cycle:
  billing reads ipd, never the other way). Account status OPEN → FINALISED → SETTLED; reopen goes back to OPEN.
- **Charges know their stay** (closes open question 55): `billing_charges.admission_id`. Pharmacy issues / ward use and
  consultant visits pass it; the migration links older inpatient charges by patient and stay dates. The OPD counter
  lists and claims only charges without a stay; inpatient bills change only from the account (409 INPATIENT_BILL).
- **Daily bed / nursing charges by "catch-up", not a timer**: there is no scheduler before D01, so every read of an
  account (and `POST /billing/ip-accounts/daily-charges/run`) adds the days not charged yet. A day is charged once
  it is over (midnight census); day 1 is the admission day; the discharge day only with
  `billing.ip.chargeDischargeDay`. The bed category is the bed held at the end of the day. Each charge's source is
  admission:date:service, unique; the days already charged are read first, so a repeat writes nothing (no audit
  noise); two runs at once are kept apart by the unique source. A reversed (waived) day stays reversed.
- **Tariffs**: service × bed category (or any) × company (or any) × dates; the most specific row wins, then the newest;
  without a row the rate-list price. Bed and nursing are rate-list services named by settings (`IP-BED`,
  `IP-NURSING`, seeded at ₹1,000 / ₹500 as placeholders).
- **Room-rent GST**: a bed day above `billing.ip.roomRentGstThresholdPaise` (₹5,000) gets `billing.ip.roomRentGstBp`
  (5 %), never for ICU / HDU / NICU. **Inpatient medicines** are a composite supply: on the inpatient bill they are
  GST-exempt at their GST-inclusive unit price (rate + one unit's GST, half up), so the patient pays what the
  pharmacy charged and no output GST shows.
- **Packages**: price = one PACKAGE charge; coverage is worked out at bill time (`packageCoverage`), oldest charge
  first: exclusions win, the first matching inclusion decides, qty limits count units, amount limits count whole
  units, bed / nursing days past the stay days are extras. Covered units are ₹0 lines with `list_amount`. The
  package's own bed category is recorded but a higher-category stay is not re-priced (open question).
- **Deposits are payments without a bill** (`kind DEPOSIT`, `account_id`; CHECK: a payment has a bill or an account,
  never both). Same receipt series, shift and cash-limit rules. At finalise, deposits are set against the patient
  bill (`billing_deposit_adjustments`, oldest first, never more than due; the bill's `paid` goes up). What is left
  (deposits - adjusted - refunds asked or paid) is refundable after the final bill, split newest first, through the
  normal two-person refund. Reopen reverses the adjustments (`reversed_at`) before the credit note.
- **Draft first, then finalise**: `POST …/bill` cancels earlier drafts (charges back OPEN) and makes new ones, so late
  charges are picked up by remaking; discounts use the A07 endpoints on the draft; `POST …/finalise` needs the
  checklist (discharge advised, pharmacy clear, bed service set, no charge outside the draft, no pending discount)
  and gives IPB/YY-YY/0000001 numbers (own series `IP_INVOICE`; admission numbers already use IP/).
- **Company patients**: `billing_corporates` with credit limit (0 = none), credit days and exclusions. The company's
  share is a CORPORATE bill (payer type CORPORATE, seeded); excluded items go on the patient's IP bill. Going past
  the limit needs `billing.credit.approve` and a reason (stored on the account). Outstanding = final company bills'
  net - paid - credited; due date = finalised + credit days. Ageing buckets: A15.
- **Billing cleared**: when nothing is due on the patient bill (at finalise, or later by `POST …/clear`) the account
  is SETTLED and the BILLING discharge item done (ipd `markChecklistItemDone`); reopen sets it back to PENDING
  (`markChecklistItemPending`).
- **Permissions**: `billing.ip.view / ip.deposit / ip.finalise / ip.reopen / credit.approve / tariff.manage /
package.manage / corporate.manage`. CASHIER: ip.view, ip.deposit. BILLING_EXECUTIVE: ip.view, ip.deposit,
  ip.finalise, package.manage. ACCOUNTS: ip.view, ip.finalise, ip.reopen, credit.approve, tariff / package /
  corporate manage. MANAGEMENT: ip.view, credit.approve. INSURANCE_DESK: ip.view.

## A15 · M08 insurance, TPA and schemes (22-12-2026)

- **One payer per stay**: a stay is billed to a company (A14) or to an insurance policy (`billing_insurance_policies`,
  one per account), never both: 409 PAYER_CONFLICT either way. A TPA is recorded on the policy beside the insurer;
  it administers, so it has no rates and is not the claim's payer.
- **The split is worked out, not stored, until the final bill** (`insurance-rules.ts`, unit-tested). Line amounts
  include their GST; the bill's rupee round-off stays with the patient. Order: exclusions → room above the cap (per
  day, bed line of each day) → proportionate cut of the associated charges (ratio cap / highest capped room rate of
  the stay, basis points rounded down) → co-pay → the lower of sum insured and the approved amount. ICU / HDU / NICU
  days are not capped, and charges on those days are not cut. "Associated" sources and exempt categories are settings.
  To confirm with the insurance desk (open question).
- **Final bill**: the IP bill gets `payer_share` = min(net after discount, payer + scheme absorption). Patient due
  everywhere is net - paid - payer share (bill totals, payment check, deposit set-off, clearance, PDF). Cashless and
  scheme stays need an approval (409 PREAUTH_NOT_APPROVED, checklist INSURANCE_APPROVAL); reimbursement policies
  bill the patient in full and make no claim. The DRAFT claim is made in the same transaction (expected = payer part,
  absorbed = what the hospital carries).
- **Schemes** (PMJAY, STATE_SCHEME): payer = the PACKAGE charge (capped by approval), patient 0, the hospital carries
  the rest; no package → 422 SCHEME_PACKAGE_REQUIRED; a shortfall is never moved to the patient. CGHS / ECHS follow the
  policy split (their rate lists go in as payer tariffs).
- **Payer rates**: a tariff row or package may name an insurer / scheme; a tariff matches like a company rate (same
  priority); a payer package can only go on a stay with that payer.
- **Claims**: CLM/… numbers (`CLAIM` series, not per-FY prefix); due by = final bill day + payer claim days.
  Remittances (`billing_claim_settlements`, unique per UTR) add to `settled` (gross); TDS is kept beside it. Nothing
  owed → SETTLED; the payer's final word with money left → SHORT_PAID. A short payment or rejection ends in appeal,
  write-off (management) or recovery from the patient (the bill's payer share drops, so it shows due). The DB CHECK
  keeps settled + written off + recovered ≤ expected. A submitted claim blocks reopening the account (409
  CLAIM_SUBMITTED); a draft claim is cancelled with the bill.
- **Remittances do not touch the invoice's `paid`** (that is the patient's money through the cash shift); insurer
  money is reconciled on the claim. Bank import and accounting entries: later.
- **Claim pack** is a manifest of links (final bill PDF, uploaded documents with signed links, missing kinds), not a
  merged PDF. The discharge summary is an upload (kind DISCHARGE_SUMMARY) until the EMR makes one.
- **Module boundary**: `insurance-service` never imports `ip-service`; `ip-service` calls `draftClaimLocked` /
  `cancelDraftClaims` inside its own transactions and reads terms through `insurance-terms.ts`. The split view of the
  running bill lives in `ip-service` (it needs the charge lines). The seed of schemes is its own file so the seed
  script does not load the API schemas.

## A16 · M06 laboratory LIS core (22-12-2026)

- **Order = lines + items**: a line per ordered test or panel is the billable unit (billing charge `LAB` / line id);
  an item per test carries the workflow and times. The same test twice in one order (a panel and one of its tests)
  is refused (422 LAB_TEST_DUPLICATE). A test or panel without a rate-list service is not charged (the master
  should link one; not an error).
- **When it is charged**: OPD / walk-in at order (the cashier bills it; collection waits for a settled bill unless
  STAT and `lab.statSkipsPayment`); IPD at collection, at the ward's tariff (`ipServiceRate`: bed category,
  company, insurer). Cancelling before collection cancels an unbilled charge; a billed one is 409 CHARGE_BILLED
  (the bill is changed or refunded at billing first).
- **IPD orders come from the EMR**: an inpatient EMR order of category LAB whose code (or comma-separated codes)
  names active lab tests / panels makes the lab order in the same transaction; any unknown code → no lab order
  (it stays a plain EMR order, as before A16). Stopping the EMR order cancels the tests not yet collected. A direct
  IPD order endpoint is not offered.
- **Sample numbers** use the lab's own daily counter (`lab_sample_counters`, upsert + row lock inside the caller's
  transaction), not `lib/numbering` (that counts per financial year). Tubes: one per container + sample type, in
  CLSI draw order; the tube's department is its first test's (worklists filter by each test's own department).
  Aliquots are `<parent>-A<n>`. Labels are printed by the web app (Code 128 via JsBarcode); the API gives the data.
- **Patient scan** at collection accepts the UHID or the admission's IP no., case-insensitive.
- **Reference range**: condition match, then sex over ANY, then the narrowest age band, then the latest effective
  date. No date of birth recorded → treated as an adult (30 years). Unit and interval are copied onto every result.
- **Versions**: a new entry before verification is a rerun (new version, the old one SUPERSEDED); a verified result
  is sent back first. Amendment needs the pathologist's password and a reason and makes a new AUTHORISED version.
  A database trigger lets an authorised row change only to SUPERSEDED, and results are never deleted.
- **E-sign** = the signed-in user's own password again (`confirmOwnPassword`, 422 SIGNATURE_INVALID; wrong attempts
  count toward the login lockout).
- **Reports**: one report number per order (`RPT/26-27/…`); each authorisation or amendment makes a new version
  holding every current authorised result of the order. The PDF is stored (`lab-reports/<year>/…`) with its
  sha256; GET returns the stored bytes. SMS "report ready" / "amended" is queued for outpatients; an amendment also
  goes to the ordering doctor's user mobile.
- **QC**: Westgard over the analyzer + test's last 10 runs (all levels), counted only after the latest lock's
  failing run. A reject opens one lock per analyzer + test (partial unique index). It releases only after a
  corrective action and then a passing run (pass or 1-2s warning). The lock blocks verify and authorise of results
  entered with that analyzer (423 QC_LOCKED). Manual results without an analyzer are not QC-checked.
- **Formula tests** (e.g. LDL) cannot be entered: they are worked out when every input in the same order has a plain
  number (no "<" / ">"); a value outside the AMR is left for the technician.
- **Privacy tier 3**: values are masked (`hidden`) for users who are not lab staff, the orderer or the ordering
  doctor, and are left out of the cumulative view. The HIV consent / counselling flow is later.
- **Demo catalog** (`pnpm db:seed:demo`, dev only): 15 tests, CBC and lipid panels, 2 analyzers, with demo
  intervals the Lab Director must replace. Tests make their own masters through the API.

## A19 · M09 emergency (ER) API (24-12-2026)

- **Unknown patients** are real patient rows (UHID from the gapless series, registration source ER) named
  "Unknown Male 4" from a daily counter per sex (`er_day_counters`), with `is_unknown = true`. The mobile column is
  required, so it holds the ER desk number (setting `er.deskMobile`) until the real details are known. ER
  registration skips the duplicate block and the guardian / address rules (BR-01); the desk completes the profile or
  merges it later (M01).
- **Merges**: M01 keeps other modules' rows on the merged id, so ER reads resolve identity instead of moving rows:
  `mergedIdsOf` for a patient's history, `currentPatientBriefs` to show the surviving UHID (with `mergedFrom`). The
  MLC number never changes.
- **Visit numbers** `ER-YYMMDD-NNNN` come from the ER daily counter (like lab tube numbers); MLC (`MLC/26-27/NNNNN`)
  and code (`CB/26-27/NNNN`) numbers come from `lib/numbering`, so they are gapless per financial year, not per
  calendar year as the spec's examples show.
- **ESI**: the system suggests (rules in `er/rules.ts`: ESI 1 no pulse / apnoea / unresponsive / GCS ≤ 8 / SpO₂ < 90;
  ESI 2 any red flag, danger vitals or the nurse's high-risk tick; 3 / 4 / 5 by resources expected); the nurse's final
  ESI needs a reason when different. Vitals or a reason why not. Re-triage due per ESI 3–5 (setting); ESI 1–2 have no
  timer. Thresholds are the spec's illustration for the ER head to confirm.
- **Admit**: the ER creates the IPD bed request (source ER, sourceRef = visit id, EMERGENCY) through the IPD service;
  with a bed it admits at once, otherwise the visit is BOARDING. IPD calls `er/hooks.ts` inside its own admit /
  cancel transactions: admitting closes the visit and moves its open ER charges to the stay; cancelling puts the
  visit back in treatment. (hooks.ts does not import IPD, so there is no import cycle.) If the immediate admit fails
  (bed just taken) the visit stays boarding and the reason comes back as a warning, not an error.
- **ER charges**: the registration fee (setting `er.feeServiceCode`, source `ER` / visit id) and treatment rows with
  a rate-list service (source `ER` / treatment id) are open charges; nothing waits for payment. Admission moves open
  ones to the inpatient account (`moveOpenChargesToAdmission`).
- **Who does what**: `er.register` desk and nurses; `er.triage` nurses; `er.treat` nurses and ER doctors (treatment,
  notes); `er.disposition` ER doctors (taking the patient = door-to-doctor, and closing the visit); `er.mlc` ER
  doctors only (privacy tier 3; the visit shows just the MLC number); `code.activate` all clinical staff,
  `code.record` doctors, nurses, anaesthetists.
- **MLC**: police station + intimation time required on every save (422 MLC_INTIMATION_MISSING); editable with a
  version check until signed; signing needs at least one injury entry ("no external injury" counts); then addenda
  only (409 RECORD_SIGNED). Evidence handovers are appended any time. The MLC officer list (setting `er.mlcMobiles`)
  gets the number and time only.
- **Codes** run anywhere in the hospital (ward, OPD, ER). The team per code type (setting `er.codeTeams`, mobiles) is
  messaged through `lib/notify` in the activation transaction; there is no pager hardware. STEMI / stroke / trauma
  start with the door time (ER arrival) as a milestone; intervals (team response, door-to-ECG / CT / needle /
  balloon) are worked out on read.
- **Pre-alerts** are entered by ER staff (`er.register`); the ambulance app comes later. Registering on a pre-alert
  marks it arrived.
- **Lab on the board**: tests ordered for the patient since arrival (any lab order: the ER orders as a STAT walk-in),
  pending count and critical flag (`lab.statusForEr`). No new lab order source was added.

## A20 · M09 operation theatre (OT) API (24-12-2026)

- **Paths** are `/api/v1/ot/...` (not `/critical-care/ot` as the spec's API table shows), like A19's `/er`.
- **Masters**: theatres (complex, `emergencyReserved`, the OT store they draw from), procedures (side required,
  default minutes, implant expected, surgeon-fee and anaesthetist-fee rate-list services) and privileges (one row per
  surgeon x procedure, withdrawn / restored, never deleted). Booking with a doctor who has no active privilege is
  403 NOT_PRIVILEGED (BR-08).
- **A case needs an active admission**: day-care patients are admitted as day care; there is no OPD surgery.
  Case numbers `SX/26-27/00001` come from `lib/numbering` (gapless per financial year, the house rule; the spec shows
  `SX-26-04412`).
- **Status** follows the spec's coarse lifecycle (REQUESTED → SCHEDULED → PRE_OP_READY → IN_OT → PACU → DONE,
  POSTPONED / CANCELLED); the fine stage (sign-in, time-out, incision, closure, sign-out, out, PACU out) is worked out
  from the checklist rows and the case times. PRE_OP_READY is set and taken back by the system from the latest PAC
  (fit or fit-with-risk, still valid; `ot.pacValidDays` 30) and a complete pre-op checklist; people never set it.
- **Slots**: theatre, surgeon and anaesthetist must not overlap (half-open intervals, back-to-back is fine). The check
  runs inside the transaction with the theatre row locked and an advisory lock per person, so two coordinators
  cannot book the same surgeon at once. Surgeon overlap is allowed only with `ot.allowSurgeonOverlap`. Theatres marked
  emergency-reserved refuse elective cases while `ot.keepEmergencyFree` (BR-13).
- **Into the OT** (the IN_OT time, or the sign-in if the time was not recorded): only PRE_OP_READY, checked again at
  that moment; an URGENT / EMERGENCY case may go in with a reason, saved on the case as `emergencyOverride` with
  what was missing (BR-09). The ward bed is marked away through IPD; IPD refusing does not undo the OT step (warning).
- **WHO gates**: sign-in (wristband scan must match the UHID or IP no.; a mismatch is refused and audited as
  `wrong_patient_blocked`) before induction; time-out before the incision time (422 TIME_OUT_PENDING); the antibiotic
  ticked at the time-out must be within `ot.antibioticWindowMinutes` (60) or marked N/A; closure before the
  sign-out; the sign-out only with at least one count line, every count matching, specimens labelled and an implant
  when the procedure expects one; no OUT time without the sign-out. Each stage is written once (DB trigger) and
  corrected by addendum. The WHO items are fixed in `ot/rules.ts`; the hospital adds its own per stage
  (`ot.checklistExtraItems`).
- **Count mismatch** at sign-out: 422 COUNT_MISMATCH, and the OT in-charge mobiles (`ot.inChargeMobiles`) are
  messaged in a separate transaction so the alert survives the failed request. Masters doctors have no mobile, so the
  surgeon sees it on the case (signOutBlockers) rather than by SMS.
- **Anaesthesia record**: typed entries (drug, vitals, airway, fluid, blood, loss, event), append-only (trigger),
  signed once the patient is out of the OT; after signing only addenda (409 RECORD_SIGNED). Device vitals come with
  the gateway (D02).
- **Implants and consumables** go through the pharmacy service (`planOtUse` / `takeOtUse`): out of the theatre's OT
  store with ledger type OT_USE (FEFO for consumables, the scanned lot for an implant), one billing charge per batch
  (source OT, ref `<implant or use id>:<batch id>`), Schedule X / NDPS drugs into the controlled register. Exactly
  once: item + lot + serial is unique (409 IMPLANT_DUPLICATE), the charge ref is unique, and the routes take an
  Idempotency-Key. A typed-in implant needs a witness (username + password, `ot.nursing`, not the same user). The
  sticker photo is a raw-body upload like IPD documents.
- **Consignment**: an OT store can be marked consignment (`stock_stores.is_consignment`, OT stores only); its stock
  still arrives by GRN; implant rows carry `consignment` so the vendor bill can be made from them (M11 later).
- **OT charges** at out-of-OT, priced on the stay tariff (`ipServiceRate`): surgeon fee and anaesthetist fee (the
  procedure's services; the anaesthetist fee only when an anaesthetist is on the case) and OT time
  (`ot.timeServiceCode` x started `ot.timeBlockMinutes` from in-OT to out). A missing or inactive service is skipped
  with a warning; refs `<case>:SURGEON / :ANAESTHETIST / :OT_TIME` keep each charge single.
- **Recovery**: Aldrete (5 items, 0–2) and pain; discharge needs the latest Aldrete ≥ `ot.pacuMinAldrete` (9) and
  pain ≤ `ot.pacuMaxPain` (4), plus an SBAR handover. To the ward: IPD ends the absence. To the ICU: IPD ends the
  absence and gets a STEP_UP transfer request to the chosen ICU ward (accepted / completed in IPD as usual).
- **Family tracker**: `ot.tracker` messages to the patient's registered mobile at in-OT, recovery and ward / ICU
  (setting `ot.familyUpdates`); postpone / cancel go to `ot.coordinatorMobiles`.
- **Roles**: DOCTOR (surgeon) request, pre-op, checklist, nursing, notes; ANAESTHETIST pac, pre-op, checklist,
  anaesthesia, notes, pacu (it had `ot.*` before); OT_STAFF (nurses, technicians and the coordinator: there is no
  coordinator role) schedule, pre-op, checklist, nursing, notes, pacu; the ward NURSE view and pre-op (spec flow F:
  the ward nurse fills the pre-op checklist); masters with ADMIN. The sign-in scan takes up to 64 characters.
- **Not built**: CSSD set tracking, the histopathology order from a specimen, device vitals, OT reports, the surgeon
  block calendar, checking uploaded consent documents, consignment vendor billing (see the checklist).

## A21 · M09 ICU API (25-12-2026)

- **Stay**: an ICU stay (`icu_stays`) starts on an active admission whose current bed is in an ICU / NICU / HDU
  ward (IPD `currentLocation`), one open stay per admission (partial unique index). Weight, code status, phase,
  diagnosis and APACHE II (typed in, optional) are edited with a version check (409 VERSION_CONFLICT).
- **Manual entry first**: flowsheet values are typed in (source MANUAL). Device values from monitors / ventilators
  will come through hms-gateway as source DEVICE; they are never edited (423 DEVICE_VALUE_READONLY), only marked as
  an artefact with a reason, which also closes any alarm they raised. MAP is worked out from SBP + DBP when not given.
- **Flowsheet grid**: IST hours (start at :30 UTC), the last value of the hour wins, artefacts are left out, at most
  7 days per request. I/O is read from the nursing I/O chart, not entered twice.
- **SOFA**: worst values of the 24 h before the score: labs from the lab cumulative view (codes in setting
  `icu.sofaLabCodes`), max FiO₂, min MAP, lowest full GCS of an hour, ventilator in, highest pressor dose (needs the
  weight; without it the cardiovascular part is "missing"), urine only once the stay is 24 h old. Missing parts are
  listed and not scored; a saved snapshot keeps the trend.
- **Alarms**: limits in setting `icu.alarmLimits` (WARNING / CRISIS); one open alarm per stay, parameter and
  priority. SMS to `icu.nurseMobiles` (+ `icu.crisisMobiles` for CRISIS). Escalation (60 s in-charge, 3 min resident,
  setting `icu.alarmEscalateSeconds`) is **lazy**: there are no timers (serverless-safe), so overdue alarms move up on
  every board / alarm-list read and on `POST /icu/alarms/escalate` (for a scheduler from D01). The phone lists are
  global for now, not per ICU unit.
- **Bundles and goals**: items in settings (`icu.bundleItems`, `icu.goalItems`); a bundle is due on a day its device
  is in (VAP ventilator, CLABSI central line, CAUTI urinary catheter); every item must be answered, N/A only where
  allowed. The compliance report counts compliant checks per device day (IST days).
- **Transfer out**: step-down / transfer need every criterion of `icu.transferCriteria` (422 TRANSFER_CRITERIA) and
  an SBAR handover; death / LAMA need a reason. Open devices, drips and alarms are closed with the stay. A step-down
  then asks IPD for a STEP_DOWN transfer; an IPD refusal is kept as a warning in `transferOut`, not undone.
- **Charges**: no separate ICU per-day charge; billing charges the ICU bed tariff from the IPD bed timeline.
- **Roles**: DOCTOR `icu.*`; NURSE (and WARD_SISTER) view, chart, start a stay, rounds, alarms; ANAESTHETIST view.
  Family updates and transfer out are doctor-only.

## A22 · M11 procurement, inventory and assets API (25-12-2026)

- **Modules**: `materials` (item master for non-drug items, vendors, rate contracts, PR, RFQ, PO, GRN, invoices,
  indents, reorder) and `assets` (biomedical register, plans, tickets, condemnation, uptime). The stock tables stay
  owned by the stock module: materials writes stock only through stock functions (`stock/master.ts`), so items and
  suppliers are the existing `stock_items` / `stock_suppliers`, extended (category, tracking, VED / ABC / FSN,
  levels, price cap; vendor KYC). Drugs stay in pharmacy; the item list shows non-drug categories unless asked.
- **Materials indents are separate from pharmacy indents** (own tables; they reuse the INDENT number series).
  Department sub-stores are stock stores of type DEPARTMENT with a department.
- **Numbers**: PR, RFQ, PO, ISS, AST, TKT as `PREFIX/FY/NNNNN` (short FY, like bills).
- **Approval matrix** (setting `procurement.approvalMatrix`): value bands give the level (≤ ₹1 L L1 … above ₹50 L L4),
  `categoryMinLevel` raises it (EQUIPMENT ≥ 2). Permissions `procurement.approve.l1..l4` give a person's level (the
  highest held); no new role: PURCHASE_OFFICER has L1, MANAGEMENT L2–L4. A PR is valued before GST (estimate), a PO
  including GST. The requester never approves (403 MAKER_CHECKER); too low a level is 403 APPROVAL_LIMIT.
- **Sourcing route** per PR line: contract → CONTRACT; else by value (setting `procurement.sourcingLimits`): single
  quote ≤ ₹25 k, RFQ ≤ ₹10 L, above TENDER (tender workflow is Later). Capital items never single quote.
- **RFQ**: sealed until `closesAt` (quotes hidden, open refused); L1 is the lowest total among technically passed
  quotes; another vendor needs a reason. An RFQ PO is never above the awarded rates.
- **PO** amendments keep the old version as a revision and need approval again; a line raised from a PR moves the
  PR's ordered quantity (never above the PR). A cancelled PO gives PR units back.
- **GRN**: accepted units only go to stock (PURCHASE ledger); items without expiry tracking get batch `NA` /
  `SERIAL` and expiry 2099-12-31 (the stock tables need one). Shelf life: the item's `minShelfLifePct` of the total
  life, else `procurement.minShelfLifeMonths` × 30 days.
- **3-way match** per line in priority NO_GRN > QTY_DIFF > RATE_DIFF > TAX_DIFF. Rate tolerance (setting
  `procurement.matchTolerance`): per-unit difference ≤ 0.5 % AND line difference ≤ ₹100. A MATCHED invoice counts
  as invoiced at once; an EXCEPTION blocks payment until a later GRN matches it again or someone with
  `procurement.invoice.override` approves it with a reason (then min(qty, received − invoiced) counts as invoiced).
  One invoice number per vendor (partial unique index, cancelled ones excluded).
- **MSME** due date: the later of invoice date and last GRN + 15 days, or the written agreement capped at 45
  (setting `procurement.msmeDays`); others: invoice date + PO payment terms.
- **Vendor bank**: stored in plain text (needed to pay), shown masked; a change resets verification, is audited
  (`bank_change`) and SMSes Finance. GSTIN status and IRN are typed in until the GST / IRN integrations.
- **Assets**: CRITICAL / HIGH devices need a PPM plan unless on loan. Breakdown priority from criticality (P1 / P2
  page biomed, response targets in `assets.responseMinutes`); a device reported down gets a downtime row until the
  ticket is resolved or cancelled. PPM / calibration jobs come from `POST /assets/ppm/generate` (one open job per
  plan; a scheduler calls it from D01); the next due date stays on the calendar from the due date. Uptime counts
  IST days, overlapping downtime once, an open downtime to now.
