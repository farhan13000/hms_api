# M09 emergency: spec checklist (A19, ER API)

Every ER rule and test case from `../docs/specs/M09.md` that is in step A19 points to the test that covers it. Tests:
`src/modules/er/er.test.ts` (integration, "er"), `src/modules/er/rules.test.ts` (pure rules, "rules"),
`src/lib/openapi.test.ts` ("openapi"). Quoted names are `it(...)` titles (shortened). OT is step A20 and ICU step A21
(marked "A20" / "A21"); items outside these steps are "Later" and listed in PROGRESS open questions.

**Run status** (23-12-2026): `rules.test.ts` 17/17 and `auth/catalog.test.ts` pass; `er.test.ts` 20/20,
`openapi.test.ts`, `ipd.test.ts` 21/21 and `patient.test.ts` 25/25 pass (first run 74/79: TC-05 hit the IPD admit
transaction limit, fixed in `e571e13`; the other four were Neon timeouts and passed on rerun). The full suite runs at
close-out.

## Step A19 acceptance

| Item                                                                                                         | Status | Where                                                                                                   |
| ------------------------------------------------------------------------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------- |
| Models: visits, triage, bays, notes, treatments, MLC + addenda, codes + timeline, pre-alerts, daily counters | Done   | `er_*` tables, migration `20261224100000_er` (one open visit per patient / per bay, ESI and qty CHECKs) |
| Quick registration: known, new, unknown ("Unknown Male 4")                                                   | Done   | er "TC-01: an unknown patient gets a temporary UHID…", "new patient with a mobile…"                     |
| Triage + re-triage with ESI suggestion, red flags, override reason                                           | Done   | er "TC-02…", "TC-03…", "vitals or a reason why not"; rules `suggestEsi`, `redFlags`                     |
| Track board                                                                                                  | Done   | er board assertions in TC-01, TC-03, TC-05, TC-06, pre-alerts                                           |
| Disposition incl. admit → IPD, LAMA / DAMA, death                                                            | Done   | er "admit with a free bed…", "TC-05…", "LAMA needs…", "brought dead…", "LWBS only…"                     |
| MLC register: gapless number, police required, signed → addenda                                              | Done   | er "TC-04…", "MLC numbers are gapless under concurrent registration"                                    |
| Codes with team paging and timeline                                                                          | Done   | er "TC-06 / TC-07…", "a code blue on a ward…"; rules `codeIntervals`                                    |
| ER billing: fee + procedures as open charges; moved to the IP account on admission                           | Done   | er "TC-01…", "the doctor takes the patient…", "admit with a free bed…"                                  |
| Unknown patient merge: records under the real UHID, MLC number unchanged                                     | Done   | er "visits and the MLC show under the real UHID…"                                                       |
| openapi.json updated                                                                                         | Done   | openapi "lists the A19 ER endpoints"                                                                    |

## Business rules (ER part)

| Rule                                                                       | Status     | Where / note                                                                                                             |
| -------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| BR-01 treatment never waits for registration, payment or MLC               | Done       | quick registration without duplicate block / guardian rule; fee is an open charge; MLC can be made after the visit       |
| BR-02 triage within 5 min; ESI override reason                             | Done       | door-to-triage in the audit row; board `overTarget` (setting `er.triageTargetMinutes`); 422 without a reason             |
| BR-03 unknown patient temporary UHID; after merge records on the real UHID | Done       | reads follow the merge (`mergedIdsOf`, `currentPatientBriefs`); rows keep their original patient id (M01 merge design)   |
| BR-04 police intimation mandatory; MLC privacy tier 3                      | Done       | 422 MLC_INTIMATION_MISSING; MLC routes need `er.mlc`; the visit shows only the number                                    |
| BR-05 Good Samaritan details never forced                                  | Done       | `broughtBy` optional on the visit and the MLC                                                                            |
| BR-06 LAMA / DAMA risk form + signatures + witness                         | Done       | `riskExplained: true`, signer, relationship, witness required (422)                                                      |
| BR-07 code reaches the team; every code has a timeline                     | Done (API) | messages queued in the activation transaction (`lib/notify`); the < 5 s delivery depends on the SMS / app sender (Later) |
| BR-19 signed records not edited; addendum                                  | Done       | MLC 409 RECORD_SIGNED; ER notes are signed when saved, corrections are addenda                                           |
| BR-20 break-glass access during a code                                     | Later      |                                                                                                                          |
| BR-08 … BR-13 OT                                                           | A20        |                                                                                                                          |
| BR-14 … BR-18 ICU / family                                                 | A21        |                                                                                                                          |

## Test cases (ER part)

| Case                                                | Status | Where                                                                           |
| --------------------------------------------------- | ------ | ------------------------------------------------------------------------------- |
| TC-01 unknown patient: temporary UHID, on the board | Done   | er "TC-01…" (wristband printing is the web's)                                   |
| TC-02 GCS 10, HR 124 → red flags, ESI 2             | Done   | er "TC-02…"; rules "TC-02…"                                                     |
| TC-03 ESI 3 at 60 min → re-triage alert             | Done   | er "TC-03…"; rules `nextTriageAt`                                               |
| TC-04 MLC without police → MLC_INTIMATION_MISSING   | Done   | er "TC-04…"                                                                     |
| TC-05 admit → M03 bed request, boarding timer       | Done   | er "TC-05…"                                                                     |
| TC-06 code blue → team page, timeline               | Done   | er "TC-06 / TC-07…", "a code blue on a ward…"                                   |
| TC-07 STEMI → milestones, D2B                       | Done   | er "TC-06 / TC-07…"; rules `codeIntervals` (the D2B report itself: A26 reports) |
| TC-08 … TC-14 OT                                    | A20    |                                                                                 |
| TC-15 … TC-22 ICU / devices                         | A21    |                                                                                 |

## Edge cases (ER part)

| Situation                           | Status | Note                                                                                                      |
| ----------------------------------- | ------ | --------------------------------------------------------------------------------------------------------- |
| Mass casualty                       | Partly | bulk unknown IDs work (daily counters per sex); simplified MCI triage mode, OT / ICU capacity view: Later |
| Deterioration in the ER (ESI 3 → 1) | Done   | re-triage; board sorts ESI 1 first; code activation                                                       |
| Boarding (no bed)                   | Done   | BOARDING status, boarding minutes and over-limit count on the board; IPD admit closes the visit           |
| Brought dead                        | Done   | visit closed, patient deceased, MLC flagged, MLC_RECORD_MISSING warning                                   |
| Absconded                           | Done   | own disposition (not LAMA); INFORM_POLICE / MLC_RECORD_MISSING warnings for MLC patients                  |
| Patient merge keeps the MLC number  | Done   | er merge test                                                                                             |
| DNR on code activation              | A21    | code status lives with the ICU stay                                                                       |

## Not in A19 (Later / other steps)

- Device integration (monitors → triage vitals), ambulance app API (pre-alerts are entered by staff), MCCD form
  (M04), wristband printing (web), break-glass logging, ER reports (door-to-doctor, LOS, LWBS %, D2B / D2N): A26.
- A hospital triage scale other than ESI (spec setting): thresholds live in `er/rules.ts` for the ER head to review.
- Radiology and pharmacy orders from the ER (M07 / M05): lab tests are ordered through the lab (walk-in STAT order)
  and show on the board.
