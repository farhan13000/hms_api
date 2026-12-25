# M09 ICU: spec checklist (A21, ICU API)

Every ICU rule and test case from `../docs/specs/M09.md` that is in step A21 points to the test that covers it. Tests:
`src/modules/icu/icu.test.ts` (integration, "icu"), `src/modules/icu/rules.test.ts` (pure rules, "rules"),
`src/lib/openapi.test.ts` ("openapi"). Quoted names are `it(...)` titles (shortened). ER was step A19, OT was A20;
items outside A21 are "Later" and listed in PROGRESS open questions.

**Run status** (25-12-2026): `rules.test.ts` + `lib/openapi.test.ts` 29/29. `icu.test.ts` (9 tests) not yet passed:
the first run lost the Neon connection (the first test hung ~1 h 47 min, the rest failed with "network error or
non-101 status code"; no assertion was reached). Rerun pending.

## Step A21 acceptance

| Item                                                                             | Status | Where                                                                                                    |
| -------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------- |
| ICU bed board (units, occupied, ventilated, pressors, SOFA, alarms, bundles due) | Done   | `GET /icu/board` from IPD `bedBoard` (ward types ICU / NICU / HDU); icu "needs an ICU bed…"              |
| ICU transfer in (stay starts only in an ICU bed, one open stay per admission)    | Done   | `POST /icu/stays`; 409 NOT_IN_ICU_BED / STAY_EXISTS; icu "needs an ICU bed…"                             |
| Hourly flowsheet: vitals, ventilator settings, GCS, neuro                        | Done   | `GET/POST …/flowsheet` (IST hour grid, last value of the hour, artefacts left out); icu "works out MAP…" |
| Infusions with the dose in mcg/kg/min                                            | Done   | `POST …/infusions`, `…/rate`, `…/stop`; rules "gives the dose…"; icu "scores SOFA…"                      |
| Intake / output                                                                  | Done   | read from nursing `ioChart` into the flowsheet (totals, balance, urine, per hour)                        |
| Scores: SOFA computed, GCS computed, APACHE II optional (typed in)               | Done   | `GET/POST …/sofa`; rules "SOFA" block; icu "scores SOFA…"; `apache2` on the stay                         |
| Daily goals and bundles (VAP, CLABSI, CAUTI)                                     | Done   | `PUT …/goals`, `POST …/bundles` (items from settings); icu "records bundles and goals…"                  |
| Threshold alerts with escalation                                                 | Done   | alarms from `icu.alarmLimits`; escalation 60 s / 3 min; icu "works out MAP… raises one alarm…"           |
| ICU transfer out (criteria + SBAR handover; step-down asked of IPD)              | Done   | `POST …/transfer-out`; icu "needs every criterion…", "closes a stay on death…"                           |
| Family update log                                                                | Done   | `POST …/family-updates` (texted to the registered mobile, masked in the log)                             |
| Tests: score calculations; threshold alerts; bundle compliance report            | Done*  | rules (pass); icu (written, rerun pending)                                                               |
| docs/checklists/M09-icu.md; "API ready for web" updated                          | Done   | this file; root PROGRESS.md at close-out                                                                 |
| openapi.json updated                                                             | Done   | openapi test passes with the ICU paths registered                                                        |

## Business rules (ICU part)

| Rule                                                                     | Status  | Where / note                                                                                                     |
| ------------------------------------------------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------- |
| BR-15 crisis alarm to the phone; escalation when unacknowledged for 60 s | Partial | SMS (not a push app); escalation is lazy: on board / alarm-list reads or `POST /icu/alarms/escalate` (no timers) |
| BR-16 daily goals + bundles every day                                    | Done    | `bundlesDue` / `goalsDone` on the board tiles; compliance report per device day                                  |
| BR-17 transfer out only with the criteria checklist + handover           | Done    | 422 TRANSFER_CRITERIA (step-down / transfer); handover required by the schema; death / LAMA need a reason        |
| BR-18 family gets only doctor-written updates on the registered mobile   | Done    | `icu.family` permission (DOCTOR); only the typed text is sent                                                    |

## Test cases (ICU part)

| TC    | Case                           | Status  | Where                                                                        |
| ----- | ------------------------------ | ------- | ---------------------------------------------------------------------------- |
| TC-15 | Device data flow               | Later   | hms-gateway adapter (source DEVICE already in the table)                     |
| TC-16 | Edit a device value            | Done    | 423 DEVICE_VALUE_READONLY + artefact; icu "never edits a device value…"      |
| TC-17 | Bed transfer with monitor      | Later   | needs device binding (gateway)                                               |
| TC-18 | Crisis alarm (phone, 60 s)     | Partial | SMS + escalation; icu "…raises one alarm…" (time moved back in the test)     |
| TC-19 | SOFA auto from labs + vitals   | Partial | flowsheet + pressors + ventilator tested; lab inputs coded, not in a DB test |
| TC-20 | Transfer out without checklist | Done    | icu "needs every criterion…"                                                 |
| TC-21 | Gateway down                   | Later   | gateway                                                                      |
| TC-22 | Load: 310 monitors             | Later   | gateway + D-steps                                                            |

## Later (not in A21)

Device import and binding (hms-gateway), technical alarms and nuisance-alarm review, per-unit ICU phone lists (global
settings now), ICU per-day charge (billing charges the ICU bed tariff through IPD), tele-ICU, visitor slots, ICU
reports beyond bundle compliance (LOS, SMR, readmission < 48 h, alarm load), OT trips during a stay (the stay simply
continues).
