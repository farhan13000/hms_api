# M05 pharmacy, inpatient part: spec checklist (A13)

Every rule and test case from `../docs/specs/M05.md` that is in step A13 points to the test that covers it. Tests:
`src/modules/pharmacy/ip.test.ts` ("ip") and `src/modules/pharmacy/ip-rules.test.ts` ("ip rules"). Quoted names are
`it(...)` titles (shortened). The OP counter part (A08) is in `M05.md`. Design notes: `../decisions.md` (A13).

## Step A13 acceptance

| Item                                                                                             | Status                 | Where                                                                                                                                      |
| ------------------------------------------------------------------------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| IP worklist from medication orders: STAT, new orders, daily cart fill                            | Done                   | `GET /pharmacy/ip/worklist` lanes stat / new / cartFill / floorStock / issues; ip "STAT orders wait at the top…"                           |
| Pharmacist verification: interaction / allergy warnings shown, approve / query the doctor        | Done                   | review with the order's allergy / duplicate warnings; verify / query / answer; ip "no issue before verification…"                          |
| Dispense to ward with FEFO batches                                                               | Done                   | issue picked FEFO with the course-end rule; ip "pick FEFO → check → dispatch…", "a batch that expires before the course ends…"             |
| Charges to the patient's IP account (billing addCharge, idempotent)                              | Done (patient charges) | one charge per pick on receipt (source PHARMACY_IP + pick); ip "pick FEFO…" (only what arrived is charged). IP account itself: A14         |
| Ward receive by scan                                                                             | Done                   | receive needs the bag's indent no. (422 BAG_MISMATCH); missing units → PARTIAL → resolve; ip "pick FEFO…"                                  |
| Ward indents (floor stock) and sub-stores (ward, OT, ICU, ER) with transfers from the main store | Done                   | stores with type / ward; FLOOR_STOCK / CRASH_CART indents, par levels, from-par; transfers; ip "a transfer posts both stores…"             |
| Ward stock ledger                                                                                | Done                   | `GET /stock/ledger?storeId=` and `GET /stock/balances?storeId=`; WARD_USE out of the ward store; ip "a transfer posts both stores…"        |
| Returns: ward and discharge returns with credit to the bill                                      | Done                   | request / accept / reject; billing `creditCharge`; ip "a return credits the patient's charge exactly once…"                                |
| "Pharmacy returns cleared" flag for discharge (A11)                                              | Done                   | PHARMACY checklist item via `…/clear` or the last discharge return; ip "discharge returns clear the pharmacy checklist item…"              |
| Schedule H1 / X and NDPS registers with running balance                                          | Done                   | `GET /pharmacy/registers/{H1\|X\|NDPS}` from the ledger; ip "NDPS issue needs a second pharmacist; the register balance equals the stock…" |
| Double sign for NDPS issue and wastage                                                           | Done                   | witness on dispatch, return acceptance and wastage; ip "NDPS issue…"                                                                       |
| Test: STAT queue ordering                                                                        | Done                   | ip "STAT orders wait at the top, oldest first, escalated after 20 minutes…"; ip rules "worklist order…", "STAT clock…"                     |
| Test: returns credit the bill exactly once                                                       | Done                   | ip "a return credits the patient's charge exactly once…" (second accept 409, retry of the same credit adds nothing, bill takes the rest)   |
| Test: register balance equals stock                                                              | Done                   | ip "NDPS issue…" (PURCHASE 10 → ISSUE 2 → WASTAGE 1 → RETURN 1, last balance = stock)                                                      |
| Test: transfer posts both stores                                                                 | Done                   | ip "a transfer posts both stores…" (TRANSFER_OUT at dispatch, TRANSFER_IN at receipt, both ledgers consistent)                             |
| docs/checklists/M05-ip.md; "API ready for web" updated                                           | Done                   | this file; PROGRESS.md at close-out                                                                                                        |

## Business rules (spec "BR") in the IP part

| Rule                                                                          | Status       | Where / note                                                                                                               |
| ----------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| BR-01 stock only through the ledger                                           | Done         | every movement through `moveStock`; ip ledgers checked with `expectLedgerConsistent`                                       |
| BR-02 never negative; reserve before dispensing                               | Partly       | never negative (conditional decrement + CHECK); picks are not reserved: dispatch fails with 409 if stock went (decision)   |
| BR-03 no dispensing without pharmacist verification                           | Done         | 409 RX_NOT_VERIFIED; cart fill skips NOT_VERIFIED. Emergency floor-stock exception: floor-stock use is recorded (WARD_USE) |
| BR-04 FEFO; batch valid past the course end                                   | Done         | `usableForCourse` with `pharmacy.ipBufferDays`; ip rules + ip "a batch that expires…"                                      |
| BR-05 every pack scanned                                                      | Partly       | the bag is scanned at receipt; pack-level scanning at pick: later (open question 30)                                       |
| BR-08 Schedule H1 / X / NDPS rules (register, double sign)                    | Done (IP)    | registers + witness; the prescriber's registration no. is not stored for IP orders (open question)                         |
| BR-09 STAT 30 min, escalation at 20                                           | Done (flags) | `escalate` / `overTarget` on the worklist; notifications: later                                                            |
| BR-10 daily cart fill cut-off; later orders in their own lane                 | Done         | `pharmacy.cartFillCutoff`; `afterCutoff` on new orders                                                                     |
| BR-11 indent not closed without the ward receive scan; discrepancies reported | Done         | PARTIAL until resolved; clearance waits for it                                                                             |
| BR-12 returns: window, condition, register for controlled                     | Partly       | condition per line, register + witness for X / NDPS; no return window for IP (a ward return is any time)                   |
| BR-13 discharge returns first; returns_cleared to M03                         | Done         | return list sorts DISCHARGE first; PHARMACY checklist item                                                                 |
| BR-20 high-alert double check                                                 | Done         | check by someone other than the picker; ip "a high-alert medicine is checked by someone other…"                            |

## Test cases (spec "TC") in the IP part

| TC                                                                            | Status                 | Where                                                                                         |
| ----------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------- |
| TC-02 dispense an unverified order                                            | Done                   | ip "no issue before verification…"                                                            |
| TC-04 batch expires before the course ends                                    | Done                   | ip "a batch that expires before the course ends…"                                             |
| TC-08 pharmacist query                                                        | Done (no notification) | ip "no issue before verification…" (query, answer, verify again)                              |
| TC-09 STAT order: top of the lane, escalation at 20 min                       | Done                   | ip "STAT orders wait at the top…"                                                             |
| TC-10 cart fill run at 16:00: ward-wise lists; qty = 24-hr doses − ward stock | Done                   | ip "cart fill sends the next 24 hours…"; ip rules "cart fill quantity…"                       |
| TC-11 ward receive with a missing item                                        | Done                   | ip "pick FEFO…" (PARTIAL, resolve RESTOCKED)                                                  |
| TC-12 discharge return accepted                                               | Done                   | ip "discharge returns clear…"                                                                 |
| TC-13 cold-chain item returned without a record                               | Later                  | cold chain not built                                                                          |
| TC-16 Schedule X without register details                                     | Done (IP)              | witness required (422 WITNESS_REQUIRED); counter sale of X / NDPS refused                     |
| TC-17 controlled daily count mismatch                                         | Later                  | stock counts not built                                                                        |
| TC-21 double scan / double click                                              | Done                   | Idempotency-Key on issue / indent / transfer / ward use / return; status guards on every step |

## Later (not in A13)

Cold chain and temperature logs, recall / batch block, cycle counts and adjustment approval, reorder → purchase request
(M11), labels PDF, the OP prescription queue and generic substitution, notifications (STAT escalation, queries), patient
waste records at the bedside, a quarantine store, the IP account / bill (A14).
