# M09 operation theatre: spec checklist (A20, OT API)

Every OT rule and test case from `../docs/specs/M09.md` that is in step A20 points to the test that covers it. Tests:
`src/modules/ot/ot.test.ts` (integration, "ot"), `src/modules/ot/rules.test.ts` (pure rules, "rules"),
`src/lib/openapi.test.ts` ("openapi"). Quoted names are `it(...)` titles (shortened). ER was step A19, ICU is step
A21; items outside A20 are "Later" and listed in PROGRESS open questions.

**Run status** (25-12-2026): `rules.test.ts` + `auth/catalog.test.ts` 15/15; `ot.test.ts` 7/7 (after fixing
three bugs it found: procedure service check, sign-in scan length, ward nurse access); `lib/openapi.test.ts` and
`stock/stock.test.ts` pass; `pharmacy/ip.test.ts` 8/10, the other 2 hit the 60 s test timeout on a very slow test
branch (~54 s per test). Full suite not run (see PROGRESS open questions).

## Step A20 acceptance

| Item                                                                                       | Status | Where                                                                                                       |
| ------------------------------------------------------------------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------- |
| OT rooms and schedule (surgeon, anaesthetist, procedure, duration, equipment)              | Done   | theatres / procedures / privileges masters; `POST /ot/cases` + `PATCH …/schedule`; ot "TC-08…", board       |
| Pre-anaesthesia check (PAC)                                                                | Done   | `POST …/pac` (ASA, airway, fitness, valid till); ot "TC-10…"                                                |
| Pre-op checklist                                                                           | Done   | `POST …/preop` (partial saves; PRE_OP_READY by itself); ot "TC-10…"; rules `preopProblems`, `readiness`     |
| WHO checklist (sign-in, time-out, sign-out) as hard gates; no incision before the time-out | Done   | ot "TC-11 / TC-12 / TC-13…"; rules `checkAnswers`, `stageItems`, `antibioticProblem`                        |
| Anaesthesia record (drugs, vitals, events), signed, then addenda                           | Done   | ot "TC-11 / TC-12 / TC-13…" (entries, sign, 409 RECORD_SIGNED, addendum)                                    |
| Intra-op notes                                                                             | Done   | `POST …/notes` (`ot.notes.write`)                                                                           |
| Swab / instrument counts; a mismatch blocks the sign-out                                   | Done   | ot "TC-11 / TC-12 / TC-13…" (422 COUNT_MISMATCH, in-charge alert, SIGNED_OUT lock); rules `countMismatches` |
| Implants by barcode with batch; charged to billing; consignment stock                      | Done   | ot "TC-11 / TC-12 / TC-13…" (one stock-out, one charge, 409 IMPLANT_DUPLICATE, Idempotency-Key)             |
| OT pharmacy consumption from the OT sub-store                                              | Done   | `POST …/consumption` (FEFO, ledger OT_USE, one charge per batch); ot "TC-11 / TC-12 / TC-13…"               |
| PACU recovery and transfer                                                                 | Done   | ot "TC-11 / TC-12 / TC-13…" (Aldrete gate, ward bed back), "leaving recovery for the ICU…"                  |
| OT charges (surgeon, anaesthetist, OT time) to billing                                     | Done   | charged at out-of-OT, refs `case:SURGEON / :ANAESTHETIST / :OT_TIME`; ot "TC-11…", "…for the ICU…"          |
| Tests: checklist gates; count mismatch block; implant charge exactly once                  | Done   | ot "TC-11 / TC-12 / TC-13…"                                                                                 |
| docs/checklists/M09-ot.md; "API ready for web" updated                                     | Done   | this file; root PROGRESS.md at close-out                                                                    |
| openapi.json updated                                                                       | Done   | openapi "lists the A20 OT endpoints"                                                                        |

## Business rules (OT part)

| Rule                                                                           | Status     | Where / note                                                                                                           |
| ------------------------------------------------------------------------------ | ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| BR-08 surgery only by a privileged surgeon; side mandatory where applicable    | Done       | 403 NOT_PRIVILEGED (privileges per surgeon x procedure); 422 on side NA for a sided procedure; ot "TC-09…"             |
| BR-09 no patient into the OT without PRE_OP_READY (emergency exception logged) | Done       | 422 PREOP_NOT_READY; urgent / emergency with `emergencyReason` → `emergencyOverride` on the case; ot "BR-09…"          |
| BR-10 no incision time without a time-out                                      | Done       | 422 TIME_OUT_PENDING; ot "TC-11…"                                                                                      |
| BR-11 a count mismatch blocks the sign-out                                     | Done       | 422 COUNT_MISMATCH (+ COUNT_MISSING when no count); alert to `ot.inChargeMobiles`                                      |
| BR-12 implant scan (UDI / lot / serial) mandatory                              | Done       | barcode → item, lot → batch, serial unique per item + lot; typed-in needs a witness (`ot.nursing`)                     |
| BR-13 one emergency OT kept free                                               | Done       | theatres marked `emergencyReserved` refuse elective slots while `ot.keepEmergencyFree` (409 OT_SLOT_CONFLICT)          |
| BR-18 family gets only status updates on the registered mobile                 | Done (API) | `ot.tracker` SMS at in-OT, recovery and ward / ICU (setting `ot.familyUpdates`); delivery depends on the SMS sender    |
| BR-19 signed records (checklist, anaesthesia) are not edited; addendum         | Done       | DB trigger blocks UPDATE / DELETE on checklist stages, anaesthesia entries and addenda; 409 RECORD_SIGNED / STAGE_DONE |
| BR-20 break-glass access                                                       | Later      | (as A19)                                                                                                               |

## Test cases (OT part)

| TC    | Scenario                         | Status     | Where                                                                                          |
| ----- | -------------------------------- | ---------- | ---------------------------------------------------------------------------------------------- |
| TC-08 | Surgery booking overlap          | Done       | ot "TC-08: the same theatre, surgeon or anaesthetist cannot be double-booked…"                 |
| TC-09 | Non-privileged surgeon           | Done       | ot "TC-09: only a privileged surgeon books it…"                                                |
| TC-10 | OT call without PAC / consent    | Done       | ot "TC-10: an elective case without PAC / pre-op cannot go in…"                                |
| TC-11 | Incision time before time-out    | Done       | ot "TC-11 / TC-12 / TC-13…"                                                                    |
| TC-12 | Count mismatch                   | Done       | ot "TC-11 / TC-12 / TC-13…" (sign-out blocked, alert queued)                                   |
| TC-13 | Implant scan                     | Done       | ot "TC-11 / TC-12 / TC-13…" (M08 charge once, stock out of the OT store, implant register row) |
| TC-14 | OT stage change → family tracker | Done (API) | ot "TC-11 / TC-12 / TC-13…" (three `ot.tracker` messages to the registered mobile)             |

## Edge cases (OT part)

| Situation                                      | Status  | Where / note                                                                                          |
| ---------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------- |
| Wrong patient in the OT (wristband mismatch)   | Done    | sign-in 409 PATIENT_MISMATCH, audit row `wrong_patient_blocked` kept although the request fails       |
| Implant barcode won't scan                     | Done    | `manual: true` + witness (username / password, `ot.nursing`, not the same user); sticker photo upload |
| Same surgeon overlapping in two theatres       | Done    | 409 OT_SLOT_CONFLICT unless `ot.allowSurgeonOverlap`                                                  |
| Emergency surgery, nobody to consent           | Partial | emergency override with a reason is logged; the two-doctor consent form itself is Later               |
| Plan changes during surgery (side / procedure) | Partial | intra-op note + checklist addendum; no structured side change                                         |
| ICU patient goes to the OT and back            | Later   | A21 (ICU stay)                                                                                        |
| Patient crashes in PACU                        | Done    | code blue through `/codes` (A19); return-to-OT is a new case                                          |

## Not in A20 (Later / other steps)

- CSSD set tracking (tray barcodes, sterilisation cycles): counts take a set name as text.
- Histopathology order from a specimen (M06 has no histopathology yet): the specimen is recorded and labelled only.
- Monitor / anaesthesia-machine vitals (device gateway, D02): vitals are typed into the anaesthesia record.
- OT utilisation, first-case on-time and cancellation reports (M12), surgeon block calendar.
- Checking uploaded consent documents at pre-op: the pre-op checklist ticks the consents with who confirmed them.
- Consignment vendor billing (M11): consignment implants are flagged on the implant row and the stock ledger.
