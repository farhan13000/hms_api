# hms-api

Backend of the HMS (Hospital Management Software): Express 5, TypeScript, Prisma 7 and PostgreSQL on Neon.
It lives in the `hms/` workspace next to `hms-web/`; rules for AI agents are in [CLAUDE.md](CLAUDE.md), decisions in
[docs/decisions.md](docs/decisions.md). No Docker.

## What you need

- Node.js 22.12 or newer (`.nvmrc` says 22) and pnpm (`corepack enable` or `npm i -g pnpm`)
- Git
- The Neon project with two branches, `dev` and `test`, and their connection strings (pooled + direct for each)

### Windows

1. Install [nvm-windows](https://github.com/coreybutler/nvm-windows), then `nvm install 22` and `nvm use 22`.
2. pnpm: `corepack enable` in an **administrator** terminal, or `npm i -g pnpm` in a normal one.
3. Install [Git for Windows](https://git-scm.com/download/win).

### macOS

1. `brew install nvm` (or the nvm install script), then `nvm install 22`.
2. `corepack enable`
3. Git comes with the Xcode command line tools: `xcode-select --install`.

### Linux

1. Install [nvm](https://github.com/nvm-sh/nvm), then `nvm install 22`.
2. `corepack enable`
3. Git from your package manager, e.g. `sudo apt install git`.

## Set up (a fresh machine)

```sh
git clone https://github.com/farhan13000/hms_api.git hms-api
cd hms-api
pnpm install                  # also runs prisma generate
cp .env.example .env          # Windows PowerShell: Copy-Item .env.example .env
cp .env.example .env.test     # Windows PowerShell: Copy-Item .env.example .env.test
```

Fill in the URLs (never commit these files):

| File        | `DB_BRANCH` | `DATABASE_URL`                      | `DIRECT_URL`                   |
| ----------- | ----------- | ----------------------------------- | ------------------------------ |
| `.env`      | `dev`       | dev branch, pooled (`-pooler` host) | dev branch, direct (no pooler) |
| `.env.test` | `test`      | test branch, pooled                 | test branch, direct            |

In `.env.test` also set `NODE_ENV=test`, `LOG_LEVEL=silent` and `STORAGE_DIR=storage-test`.
In both files set `FILE_URL_SECRET` and `JWT_SECRET`, each to a different random value of 32+ characters:
`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
In `.env` also set `ADMIN_USERNAME` (e.g. `admin`) and `ADMIN_PASSWORD` (8+ characters with a letter and a digit):
`pnpm db:seed` creates that first admin once and never overwrites the password afterwards.
Neon console → your project → branch → **Connect** gives both strings (toggle "Connection pooling").
Or with the Neon CLI: `neon connection-string dev --pooled` and `neon connection-string dev`.

Then:

```sh
pnpm db:deploy      # apply migrations to the dev branch
pnpm db:seed        # roles, permissions, the first admin (ADMIN_USERNAME / ADMIN_PASSWORD), number series
pnpm db:seed:demo   # optional, dev only: demo departments, doctors, rate list, payer types, hospital profile
pnpm dev            # http://localhost:4000/api/v1/health → {"status":"ok","db":"ok",...}
                    # http://localhost:4000/api/v1/docs → Swagger UI (not in production)
pnpm test           # resets the TEST branch, then runs the tests
```

## Scripts

| Script                      | What it does                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------- |
| `pnpm dev`                  | API on port 4000 with reload (uses `.env`)                                             |
| `pnpm build` / `pnpm start` | build to `dist/` / run the build                                                       |
| `pnpm lint`                 | ESLint, no warnings allowed                                                            |
| `pnpm typecheck`            | TypeScript, strict                                                                     |
| `pnpm test`                 | Vitest + Supertest on the Neon **test** branch (refuses any other branch)              |
| `pnpm db:migrate`           | `prisma migrate dev`: create + apply a migration on dev. If it asks to reset dev: stop |
| `pnpm db:deploy`            | apply pending migrations without creating new ones                                     |
| `pnpm db:seed`              | roles, permissions, first admin, default number series; safe to run again              |
| `pnpm db:seed:demo`         | dev only (refuses other branches): demo masters for a 100-bed hospital; safe to rerun  |
| `pnpm db:studio`            | Prisma Studio on the dev branch                                                        |
| `pnpm format`               | Prettier                                                                               |

## How tests stay off your real data

`test/global-setup.ts` reads `.env.test` and calls `test/branch-guard.ts` first. It stops unless `DB_BRANCH=test`,
both URLs point to the same Neon endpoint, and that endpoint is not the one in `.env`. Only then does it run
`prisma migrate reset --force` on the test branch. If an AI agent runs the tests, Prisma asks for your consent first.

## Signing in (A03)

- `POST /api/v1/auth/login` with `{ "username", "password" }` returns `{ accessToken, accessTokenExpiresAt,
sessionExpiresAt }` and sets the refresh cookie `hms_rt` (httpOnly, SameSite=Lax, path `/api/v1/auth`, Secure in
  production). Send the access token as `Authorization: Bearer <token>`; it lasts 15 min.
- `POST /api/v1/auth/refresh` (cookie only) gives a new access token and rotates the cookie. A sign-in lasts 8 h
  from login, however often it is refreshed. Reusing an old refresh token ends that sign-in everywhere.
- 5 wrong passwords lock the account for 15 min (423 `ACCOUNT_LOCKED` with `lockedUntil`); more than `LOGIN_RATE_LIMIT_PER_MINUTE` (default 10) attempts per IP
  per minute get 429.
- New users and password resets get a temporary password; until it is changed, only `/auth/me`,
  `/auth/change-password` and `/auth/logout-all` work (403 `PASSWORD_CHANGE_REQUIRED`).
- To try token refresh by hand, set `ACCESS_TOKEN_TTL_SECONDS=60` in `.env` (ignored in production).
- Try it in Swagger UI (`/api/v1/docs`): log in, copy `accessToken`, click **Authorize**.

## Masters, settings and numbering (A04)

- `/api/v1/masters/{departments,doctors,services,service-categories,payer-types}`: list (`search`, `active`, `page`,
  `pageSize`; needs `admin.masters.view`), create / `PATCH /:id` / `POST /:id/deactivate` / `POST /:id/activate`
  (needs `admin.masters.manage`). Nothing is deleted. Codes are upper-cased and unique (409 `CODE_EXISTS`).
- `GET .../options`: the pickers for other screens. Active items only (doctors also need an active department), any
  signed-in user.
- Money is paise (`consultationFee`, `followUpFee`, `rate`); GST is basis points (`gstRateBp`: 1800 = 18 %).
- `GET /api/v1/hospital/public` (no sign-in, name only, for the login page); `GET /hospital` (signed in);
  `PUT /hospital` (`admin.settings.manage`). The logo is only a file key for now.
- `GET /api/v1/settings`, `PUT /settings/:key` with `{ "value": ... }`: each key has its own rule and default
  (`src/modules/settings/catalog.ts`).
- `GET /api/v1/numbering-formats`, `PUT /numbering-formats/:docType` with `{ prefix, padding }`: changes the format
  for the current financial year and previews the next number; the count never moves back.

## Patients (A05)

- `POST /api/v1/patients` (needs `patient.create` and an `Idempotency-Key` header): `mode` `QUICK` (default: name,
  gender, DOB or `ageYears`, mobile, category) or `FULL` (address required). Age only gives an estimated DOB of 1 July.
  Under 18 needs a guardian. The UHID looks like `UHID/2026-27/000123-6`; the last digit is a Luhn check digit.
- A strong duplicate (score ≥ 85) is 409 `DUPLICATE_SUSPECTED` with `candidates`; send the same request again with
  `duplicateOverride: { reason }` to register anyway. `POST /patients/duplicate-check` scores candidates while typing.
- `GET /patients/search?q=`: mobile (family list), UHID (with or without the check digit), or part of a name
  (`pg_trgm`, tolerates spelling mistakes). Results show the mobile masked.
- `PATCH /patients/:id` needs the `version` you read (409 `VERSION_CONFLICT` if stale). Name, gender and DOB need
  `patient.edit_sensitive` and a `reason` (422 `SENSITIVE_FIELD` otherwise).
- `POST /patients/:id/merge` (`patient.merge`) with `{ otherPatientId, reason, survivorId? }`: the older record
  survives by default; opening the merged one gives 409 `PATIENT_MERGED` with the `survivor`.
- `GET /patients/:id/card`: the patient card as a PDF (QR = UHID). Alerts: `POST /patients/:id/alerts`,
  `POST /patients/:id/alerts/:alertId/deactivate`.
- Spec coverage: `docs/checklists/M01.md`.

## OPD: appointments, tokens and queue (A06)

- **Schedules** (`opd.schedule.manage`, ADMIN): weekly sessions `POST /api/v1/opd/schedules` (weekday 1 = Monday,
  `HH:MM` IST, slot 5–60 min, max patients, room). Overlapping sessions of a doctor, or one room at the same time,
  are 409 `SCHEDULE_OVERLAP`. Leave (whole day or hours) and extra sessions: `POST /opd/schedule-exceptions`.
- **Slots**: `GET /opd/doctors/:doctorId/slots?date=` builds the grid from the schedule and exceptions on request
  (no slot table): FREE / BOOKED / BLOCKED (leave) / PAST / FULL.
- **Appointments** (`opd.register`): book (`Idempotency-Key` required) → 409 `SLOT_TAKEN` with `nextFree`, 409
  `DUPLICATE_APPOINTMENT`; reschedule (`PATCH`), cancel with a reason, check-in (`Idempotency-Key`) on the day.
  Booking and cancelling queue an SMS.
- **Visits**: check-in and walk-in (`POST /opd/visits/walk-in`) give a token per doctor per day (`T-007`, setting
  `opd.tokenFormat`), restarting at `opd.tokenResetTime`. The fee is set at check-in: the doctor's follow-up fee
  within their follow-up days after a full-fee visit (once), else the consultation fee; the reason is stored.
- **Queue**: `GET /opd/queues/:doctorId` (slot time, late arrivals and walk-ins by check-in time, priority credit
  for 60+ / under 5 / pregnant / divyang / emergency, never more than 5 places ahead); `POST …/call-next`
  (`opd.queue.call`), `POST /opd/visits/:id/start` and `/complete` (`opd.consult`). A wrong step is 409 `INVALID_STATUS`.
- **Day end**: `POST /opd/day-end` (`opd.token.manage`) marks a past day's left-over bookings and waiting visits
  NO_SHOW (a scheduled job calls it from D01).
- **TV display**: an admin adds a device (`POST /opd/display-devices`, `opd.display.manage`) and enters the token it
  returns once on the TV; `GET /opd/display?doctorIds=a,b` with header `X-Display-Token` gives now serving + next 5
  tokens per doctor (no names).
- New permissions need `pnpm db:seed` once on an existing database. Spec coverage: `docs/checklists/M02.md`.

## OP billing (A07)

- **Charges**: other modules record what was given with `addCharge` (unique per source + reference). OPD check-in
  and walk-in add the consultation fee. `GET /api/v1/billing/charges?patientId=` lists the open ones.
- **Bills** (`billing.create`): `POST /billing/invoices` (`Idempotency-Key`) makes a DRAFT from open charges and / or
  rate-list services; add / remove lines and change a rate-list line's qty (`PATCH …/lines/:lineId`) while draft;
  `POST …/discount` with a bill amount and per-line amounts (limit per role in `billing.discountLimitBp` on the total,
  above it 403 `APPROVAL_LIMIT` or a request for approval); `POST …/finalize` gives the number (`OP/26-27/0000001`)
  and freezes the bill (409 `INVOICE_FINAL` afterwards). GST per line, total rounded to the rupee.
- **Payments** (`billing.collect`, an open shift): `POST /billing/payments` (`Idempotency-Key`), partial is fine;
  more than due 422 `PAYMENT_EXCEEDS_DUE`; cash over `billing.cashPaymentLimitPaise` 422 `CASH_LIMIT_269ST`.
  Receipt PDF: `GET /billing/payments/:id/receipt` (paper from `billing.receiptPaperSize`).
- **Refunds**: ask (`billing.refund`) → another user approves → a cashier pays out (`RF/…`). Never more than paid.
- **Cancel** (`billing.cancel`): a draft just cancels; a final bill needs every payment refunded and gets a credit
  note (`CN/…`); its charges reopen.
- **Shifts**: open, `GET /billing/shifts/current` (live expected per mode), close with counted amounts; a
  difference needs a reason and approval (`billing.shift.approve`).
- **Lists and history**: `GET /billing/invoices` filters by `from` / `to` (IST dates), `mode` and `cashierId`
  (`GET /billing/cashiers` lists them); `GET /billing/invoices/:id/audit` gives who did what, oldest first;
  `GET /users/names?ids=` turns user ids into names for any signed-in user.
- **PDFs** use the Noto fonts in `assets/fonts` (Hindi names, ₹). Bill PDF: `GET /billing/invoices/:id/pdf`.
- New permissions and the CASH payer type need `pnpm db:seed` once. Spec coverage: `docs/checklists/M08.md`.

## Medical store and stock (A08)

- **Items and suppliers** (`stock.master`): `/stock/items` (code, name, generic, schedule NONE / H / H1 / X, HSN,
  GST, pack size, barcode, reorder level), `/stock/suppliers`. A scanner types into `GET /stock/items/lookup?code=`
  (barcode or item code) and gets the item with its sellable stock.
- **Receiving** (`stock.receive`): `POST /stock/grns` (draft) → `PUT` to change → `POST /stock/grns/:id/finalize`
  posts qty + free qty to the main store and the ledger (`GRN/…`). Returns to a supplier: `POST
/stock/purchase-returns` (`stock.adjust`, `PRT/…`). Corrections: `POST /stock/adjustments` (reason), expired
  stock: `POST /stock/write-offs`.
- **Selling** (`pharmacy.sell`): `GET /pharmacy/fefo?itemId=&qty=` suggests batches; `POST /pharmacy/sales`
  (`Idempotency-Key`) takes the stock and makes a final pharmacy bill (`PH/26-27/…`, MRP includes GST); take payment
  with `POST /billing/payments`. Cancel an unpaid sale: `POST /pharmacy/sales/:id/cancel`; take back from a paid
  one: `POST /pharmacy/sales/:id/returns` (`pharmacy.return`, credit note + refund requests in billing).
- **Reports** (`stock.view` / `pharmacy.view`): `/stock/balances`, `/stock/near-expiry?days=30|60|90`,
  `/stock/expired`, `/stock/reorder`, `/stock/ledger?itemId=|batchId=`, `/pharmacy/h1-register`,
  `/pharmacy/reports/daily-sales?date=`.
- The main store, `stock.master` and the new number series need `pnpm db:seed` once. Spec coverage:
  `docs/checklists/M05.md`.

## OPD EMR (A09)

- **Vitals** (`nursing.vitals.record` or `emr.write`): `POST /emr/visits/:visitId/vitals`; BMI is worked out; an
  unusual value needs `confirmOutOfRange: true`.
- **Consult note**: `PUT /emr/visits/:visitId/note` saves the draft (`emr.write`), `POST …/note/sign` signs it
  (`emr.sign`, the visit's doctor or `emr.sign.any`). A signed note is locked; corrections go to
  `POST …/note/addenda` (text + reason).
- **Prescription**: `PUT /emr/visits/:visitId/prescription` (`emr.prescribe`) saves the draft lines (item master or
  free-text generic, dose, frequency "1-0-1" / BD / SOS, timing, days, route, English + Hindi instructions) and
  returns allergy / duplicate warnings; `POST …/prescription/sign` gives the Rx number (`RX/2026-27/…`);
  `GET /emr/prescriptions/:id/pdf?size=A5|A4` prints it (A5 by default). The grid searches drugs with
  `GET /emr/drugs?search=` (`emr.prescribe`: active items, name / generic / form / strength / schedule, no stock).
- **Reading**: `GET /emr/visits/:visitId/summary` (vitals, note, prescription, alerts, `canSign`),
  `GET /emr/patients/:patientId/history` (`emr.view`).
- **Templates** (`emr.write`, each user's own): `GET / POST /emr/templates`, `PATCH /emr/templates/:id`.
- `emr.sign.any` and the PRESCRIPTION number series need `pnpm db:seed` once. Allergy groups for the warning: setting
  `emr.allergyClasses`. Spec coverage: `docs/checklists/M04.md`.

## IPD admission & beds (A11)

- **Masters** (`ipd.master.manage`): `/ipd/wards`, `/ipd/rooms`, `/ipd/beds` (GET / POST, PATCH `/:id`; retire with
  `isActive: false`). Bed status: `PATCH /ipd/beds/:id/status` `{action: BLOCK | UNBLOCK | START_CLEANING | READY}`.
- **Bed board**: `GET /ipd/beds/board?block=&wardId=&category=&status=` (beds with occupant / reservation, per-category
  summary, waitlist counts, overdue flags).
- **Requests**: `POST / GET /ipd/admission-requests` (waitlist order), `GET …/:id/bed-suggestions`, `POST …/:id/reserve`,
  `POST …/:id/cancel`.
- **Admission**: `POST /ipd/admissions` (IP number, bed), `GET /ipd/admissions`, `GET / PATCH /ipd/admissions/:id`,
  `POST …/:id/cancel`, `POST …/:id/change-doctor`, `POST …/:id/documents?kind=` (raw PDF / JPEG / PNG).
- **Transfers**: `POST /ipd/admissions/:id/transfers`, `GET /ipd/transfers`, `POST /ipd/transfers/:id/accept | complete
| cancel`; temporary absence `POST /ipd/admissions/:id/temporary-absence` and `…/return`.
- **Passes**: `POST /ipd/admissions/:id/passes`, `POST /ipd/passes/:id/revoke`, `POST /ipd/passes/scan`, `GET /ipd/gate-log`.
- **Discharge**: `POST /ipd/admissions/:id/discharge-advice` (+ `/cancel`), `POST …/clearances/:item`,
  `GET /ipd/discharges` (cockpit), `POST …/discharge`.
- The new permissions and the ADMISSION / TRANSFER number series need `pnpm db:seed` once. Settings: `ipd.*`. Spec
  coverage: `docs/checklists/M03.md`.
