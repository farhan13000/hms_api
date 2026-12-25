# M10 HR core: spec checklist (A23, API)

Every rule and test case from `../docs/specs/M10.md` that is in step A23 points to the test that covers it. Tests:
`src/modules/hr/hr.test.ts` (integration, "hr"), `src/modules/hr/rules.test.ts` ("hr rules"). Quoted names are
`it(...)` titles (shortened). Payroll, statutory filing and full and final settlement are step A24. Recruitment,
training and occupational health are not in the A23 prompt; they are "Later" and listed in PROGRESS open questions.

**Run status**: see the bottom of this file.

## Step A23 acceptance

| Item                                                               | Status | Where                                                                                                                      |
| ------------------------------------------------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------- |
| Employee master: personal, job, department, grade, documents       | Done   | `/hr/employees` (+ PATCH, `/documents` upload); PAN / bank masked; hr "refused while onboarding is open…"                  |
| Joining makes / links the sign-in (A03)                            | Done   | `/hr/employees/{id}/join` (username → new sign-in + temporary password, or linkUserId); hr "refused while…"                |
| Doctor / nurse credentials, council registration with expiry       | Done   | `/hr/employees/{id}/credentials`, `/hr/credentials/{id}/(verify, revoke, file)`, `/hr/credentials/expiring`                |
| Expiry suspends clinical privileges automatically                  | Done   | read-time standing + `/hr/jobs/daily`; OT booking and Rx signing refuse (PRIVILEGES_SUSPENDED); hr "a lapsed…"             |
| Privileging per doctor                                             | Done   | `/hr/employees/{id}/privileges`, `/hr/privileges/{id}/(decide, suspend, reinstate, revoke)`, `/hr/privileges/check`        |
| Shift masters and roster with rule checks (rest hours, max nights) | Done   | `/hr/shifts`, `/hr/roster/requirements`, `/hr/roster` (GET / PUT), `/hr/roster/publish`, `/hr/roster/swaps`                |
| Attendance import (biometric CSV / API) with regularisation        | Done   | `/hr/attendance/punches`, `/hr/attendance/import` (text/csv), `/hr/attendance`, `/hr/regularisations`                      |
| Leave types, balances and approvals                                | Done   | `/hr/leave-types`, `/hr/employees/{id}/(leave-balances, leave-adjustments, leave)`, `/hr/leave`, `/hr/leave/carry-forward` |
| Exit process (disables login)                                      | Done   | `/hr/employees/{id}/exit`, `/hr/exits/{id}/(clearance/{key}, complete, withdraw)`; hr "completing an exit…"                |
| Tests: credential expiry suspends privileges                       | Done   | hr "a lapsed council registration suspends…"; hr rules "a doctor needs a verified current council…"                        |
| Tests: roster rule violations flagged                              | Done   | hr "N then M breaks the rest rule…"; hr rules "roster rules" (6 tests)                                                     |
| Tests: leave balance math                                          | Done   | hr "apply within the balance…"; hr rules "leave balance maths" (3 tests)                                                   |
| docs/checklists/M10-hr.md; "API ready for web" updated             | Done   | this file; root PROGRESS.md at close-out                                                                                   |

## Business rules

| Rule                                                         | Status  | Where / note                                                                                                                |
| ------------------------------------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------- |
| BR-01 HR is the source of truth for the sign-in and roles    | Done    | joining makes / links the sign-in; a ROLES event sets the sign-in's roles; hr "refused while onboarding is open…"           |
| BR-02 clinical work only with a verified registration        | Done    | joining a DOCTOR / NURSE / CONSULTANT needs a verified current COUNCIL_REG (422 NO_COUNCIL_REG / CREDENTIAL_EXPIRED)        |
| BR-03 hard expiry → privileges auto-suspend                  | Done    | shown SUSPENDED at once (read time), written by `/hr/jobs/daily` (+ SMS to the person and `hr.mobiles`); OT / Rx hooks      |
| BR-04 privileges only via committee + MS, review date        | Done    | `hr.privilege.approve` (MANAGEMENT, not HR); a grant needs a future reviewDue; reinstating needs current credentials        |
| BR-05 sign-in active from joining; exit / suspension off     | Done    | join on or before today (JOIN_DATE_FUTURE); suspend / exit call users `setActiveTx` (sessions revoked); hr "completing…"    |
| BR-06 roster rules; a failure needs a reason + Nursing Supt  | Done    | rest, weekly hours, nights in a row, weekly off, on leave, coverage (settings `hr.roster`); 422 ROSTER_RULE / 403 OVERRIDE… |
| BR-07 roster published (14 days ahead)                       | Partial | drafts until published; a published day changes only with a reason. "14 days ahead" is not enforced (open question)         |
| BR-08 a punch is never deleted; regularisation only          | Done    | no edit / delete endpoint; duplicate punches skipped; approved regularisation adds REGULARISATION punches; hr "punches…"    |
| BR-09 overtime approval                                      | Later   | overtime minutes are computed per day; approval goes with payroll (A24)                                                     |
| BR-17 masked identifiers                                     | Done    | PAN and bank account show the last 4; Aadhaar: only the last 4 digits are ever stored (hms-api rule); audit rows masked     |
| BR-18 training expiry                                        | Later   | BLS / ACLS / PALS are credentials (hardStop optional, reminders at 90 / 30 / 7); a training record module is Later          |
| BR-20 clearance before full and final                        | Partial | exit clearance checklist (settings `hr.exitClearance`); F&F is A24 and must check `clearancePending = 0`                    |
| BR-10..BR-16, BR-19 (payroll, statutory, bank maker-checker) | A24     | a bank change clears `bankVerified` now; maker-checker for it comes with payroll                                            |

## Test cases (spec)

| TC                                | Case                                            | Status      | Where                                                                                   |
| --------------------------------- | ----------------------------------------------- | ----------- | --------------------------------------------------------------------------------------- |
| TC-02                             | joining with incomplete onboarding refused      | Done        | hr "refused while onboarding is open…" (422 ONBOARDING_INCOMPLETE)                      |
| TC-03                             | joining creates the IAM user                    | Done        | same test: sign-in with the employee's roles, temporary password works                  |
| TC-04                             | privilege grant with an expired credential      | Done        | hr "a lapsed council registration…" (422 CREDENTIAL_EXPIRED)                            |
| TC-05                             | council registration expiry suspends privileges | Done        | same test: read-time SUSPENDED, daily job writes it + SMS, OT / Rx guard refuses        |
| TC-06                             | N then M → ROSTER_RULE                          | Done        | hr "N then M breaks the rest rule…"; hr rules "a night followed by a morning…"          |
| TC-07                             | coverage gap needs an override reason           | Done        | same hr test (COVERAGE, 422 ROSTER_RULE, 403 OVERRIDE_NOT_ALLOWED, publish with reason) |
| TC-08                             | swap across grades rejected                     | Done        | same hr test (422 SWAP_GRADE_MISMATCH; same grade swap approved)                        |
| TC-10                             | punch delete not allowed                        | Done        | hr "punches stored once…" (no delete route → 404)                                       |
| TC-11                             | leave above the balance → LEAVE_BALANCE         | Done        | hr "apply within the balance…"; hr rules "leave balance maths"                          |
| TC-19                             | exit disables login                             | Done        | hr "completing an exit disables the sign-in…" (refresh 401, login 403 ACCOUNT_INACTIVE) |
| TC-01, TC-09, TC-12..TC-18, TC-20 | recruitment, payroll, statutory                 | A24 / Later | not in A23                                                                              |

## Decisions made in A23 (also in PROGRESS)

- Employee numbers use the shared series shape `EMP/26-27/00001` (spec: EMP-xxxxx); never reused.
- Credential state (ACTIVE / EXPIRING / EXPIRED) is worked out from `validTill` on read; a renewal is a new row.
  Clinical standing = on the rolls + every hard-stop credential type has a current verified row + (clinical staff) a
  current council registration. The OT / EMR guard only acts on doctors who have an HR record.
- Attendance days are computed on read from roster + punches + leave; freezing a month is payroll's step (A24).
- Leave is kept in half-days; balances = opening (carry-forward) + adjustments + accrual − approved − pending, per
  calendar year. Leave across 1 January is applied as two requests.
- A swap exchanges what the two people had on both dates; only violations the swap itself creates block it.
- Leave approval: anyone with `hr.leave.approve` except the applicant (no department scoping yet: open question).

## Run status

26-12-2026: pure tests `rules.test.ts` 17/17 and the A23 OpenAPI test pass. DB tests: `users.test.ts` 6/6 (after
the transaction-helper refactor). `hr.test.ts` run 1: 5/8, three test-side failures (a 60 s timeout on slow Neon,
the leave year read from /hr/me, the run crossing midnight), all fixed. Run 2: 7/8. The exit test failed on its last
line only: it expected login 401, and the API answers 403 ACCOUNT_INACTIVE as documented. Every exit assertion
before that line passed. Expectation corrected; that one line has not been re-run.
