import { z } from 'zod';
import { ROLES } from '../auth/catalog.js';

const roleCodes = ROLES.map(([code]) => code) as [string, ...string[]];
const Time24h = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time like 06:00 (24-hour)');
const BasisPoints = z.number().int().min(0).max(10000);

type Definition<S extends z.ZodType> = { schema: S; default: z.output<S>; description: string };
const define = <S extends z.ZodType>(d: Definition<S>) => d;

/** A checklist line kept in settings (ICU bundles, goals, transfer criteria). */
const ItemDef = z.object({
  key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,39}$/),
  label: z.string().min(2).max(120),
  allowNa: z.boolean().optional(),
});

/**
 * Every hospital-editable setting: its Zod schema (checked on write AND on read) and its default.
 * A setting not stored yet reads as its default. Add new keys here; other modules read them with getAppSetting().
 */
export const SETTINGS = {
  'opd.tokenResetTime': define({
    schema: Time24h,
    default: '00:00',
    description: 'OPD token numbers start again at 1 every day at this time (IST)',
  }),
  'opd.tokenFormat': define({
    schema: z.object({
      prefix: z.string().regex(/^[A-Z]{0,4}$/, 'Up to 4 capital letters'),
      padding: z.number().int().min(1).max(5),
    }),
    default: { prefix: 'T', padding: 3 },
    description: 'OPD token look, e.g. T-007 (prefix, digits); tokens count per doctor per day',
  }),
  'opd.lateGraceMinutes': define({
    schema: z.number().int().min(0).max(120),
    default: 15,
    description:
      'An appointment patient arriving more than this many minutes after the slot time queues like a walk-in',
  }),
  'opd.priorityCreditMinutes': define({
    schema: z.number().int().min(0).max(120),
    default: 15,
    description:
      'Queue credit for 60+, under 5, pregnant and divyang patients, in minutes (never more than 5 places ahead)',
  }),
  'opd.emergencyCreditMinutes': define({
    schema: z.number().int().min(0).max(240),
    default: 20,
    description:
      'Queue credit for an urgent / emergency OPD patient, in minutes (never more than 5 places ahead)',
  }),
  'opd.bookingWindowDays': define({
    schema: z.number().int().min(0).max(365),
    default: 30,
    description: 'Appointments can be booked from today up to this many days ahead',
  }),
  'billing.cashPaymentLimitPaise': define({
    schema: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    default: 19_999_900,
    description:
      'Largest cash payment accepted per bill, in paise (₹1,99,999: cash of ₹2 lakh or more is not allowed)',
  }),
  'billing.discountLimitBp': define({
    schema: z.partialRecord(z.enum(roleCodes), BasisPoints),
    default: { CASHIER: 0, BILLING_EXECUTIVE: 1000, ACCOUNTS: 2000, MANAGEMENT: 10000 },
    description:
      'Highest discount each role may give on a bill, in basis points (1000 = 10 %); roles not listed: none',
  }),
  'billing.billFooterText': define({
    schema: z.string().trim().max(500),
    default: 'Thank you. Wishing you good health.',
    description: 'Text printed at the bottom of bills and receipts',
  }),
  'billing.receiptPaperSize': define({
    schema: z.enum(['A4', 'A5', 'THERMAL_80MM']),
    default: 'THERMAL_80MM',
    description: 'Paper for printed receipts',
  }),
  'billing.ip.bedServiceCode': define({
    schema: z.string().trim().min(1).max(40),
    default: 'IP-BED',
    description:
      'Rate-list service charged once per inpatient day for the bed (its rate per bed category comes from the tariffs)',
  }),
  'billing.ip.nursingServiceCode': define({
    schema: z.string().trim().max(40),
    default: 'IP-NURSING',
    description:
      'Rate-list service charged once per inpatient day for nursing care (empty: no nursing charge)',
  }),
  'billing.ip.chargeDischargeDay': define({
    schema: z.boolean(),
    default: false,
    description:
      'Charge the bed and nursing for the day of discharge too (the admission day is always charged)',
  }),
  'billing.ip.roomRentGstThresholdPaise': define({
    schema: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    default: 500_000,
    description: 'Room rent per day above this (in paise; ₹5,000) carries GST, except ICU / HDU / NICU beds',
  }),
  'billing.ip.roomRentGstBp': define({
    schema: z.number().int().min(0).max(10_000),
    default: 500,
    description: 'GST on room rent above the threshold, in basis points (500 = 5 %)',
  }),
  'insurance.associatedSources': define({
    schema: z.array(z.string().min(1).max(40)).max(30),
    default: ['IPD_DAILY', 'IPD_VISIT', 'IP_MANUAL'],
    description:
      'Charge sources paid in proportion (cap / room rate) when the room is above the policy cap; others (medicines, diagnostics) are not cut. Confirm with the insurance desk.',
  }),
  'insurance.capExemptCategories': define({
    schema: z.array(z.string().min(1).max(20)).max(10),
    default: ['ICU', 'HDU', 'NICU'],
    description: 'Bed categories the room rent cap and the proportionate cut do not apply to',
  }),
  'insurance.enhancementAlertBp': define({
    schema: z.number().int().min(1_000).max(10_000),
    default: 8_500,
    description:
      'Warn when the bill reaches this share of the approved amount (8500 = 85 %): ask for an enhancement',
  }),
  'lab.collectBeforePayment': define({
    schema: z.boolean(),
    default: true,
    description:
      'OPD samples are collected only once the lab charge is on a paid bill (spec BR-03); inpatients are billed on their account',
  }),
  'lab.statSkipsPayment': define({
    schema: z.boolean(),
    default: true,
    description: 'A STAT order may be collected before payment (emergency)',
  }),
  'lab.criticalEscalationMinutes': define({
    schema: z.number().int().min(5).max(120),
    default: 15,
    description:
      'A critical result without a call after this many minutes is marked for escalation (spec BR-08)',
  }),
  'lab.criticalCallTargetMinutes': define({
    schema: z.number().int().min(5).max(240),
    default: 30,
    description: 'Target time from a critical result to the call (quality indicator)',
  }),
  'er.deskMobile': define({
    schema: z.string().regex(/^[6-9]\d{9}$/, 'A 10-digit mobile starting 6-9'),
    default: '9000000000',
    description:
      'Mobile saved on an unknown ER patient (the ER desk number) until the real details are known; set it to the ER desk phone',
  }),
  'er.feeServiceCode': define({
    schema: z.string().max(30),
    default: 'ER_REG',
    description:
      'Rate-list service charged once per ER visit (emergency registration fee); empty or inactive = no fee. Payment never holds up treatment',
  }),
  'er.retriageMinutes': define({
    schema: z.object({
      '3': z.number().int().min(5).max(240),
      '4': z.number().int().min(5).max(480),
      '5': z.number().int().min(5).max(480),
    }),
    default: { '3': 30, '4': 60, '5': 60 },
    description:
      'Re-triage due this many minutes after a triage, per ESI level (ESI 1–2 are with the doctor)',
  }),
  'er.doctorTargetMinutes': define({
    schema: z.object({
      '1': z.number().int().min(0).max(60),
      '2': z.number().int().min(0).max(120),
      '3': z.number().int().min(0).max(240),
      '4': z.number().int().min(0).max(480),
      '5': z.number().int().min(0).max(480),
    }),
    default: { '1': 0, '2': 10, '3': 30, '4': 60, '5': 120 },
    description: 'Door-to-doctor target per ESI level; the board shows a patient not yet seen past it in red',
  }),
  'er.triageTargetMinutes': define({
    schema: z.number().int().min(1).max(60),
    default: 5,
    description: 'Door-to-triage target (spec BR-02); later triage shows as late on the board and in reports',
  }),
  'er.boardingAlertMinutes': define({
    schema: z.number().int().min(15).max(1440),
    default: 120,
    description:
      'An admitted patient still waiting in the ER for a bed longer than this counts as boarding too long',
  }),
  'er.preAlertMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(20),
    default: [],
    description: 'Mobiles told about an ambulance pre-alert (ER in-charge, ER doctor on duty)',
  }),
  'er.codeTeams': define({
    schema: z.partialRecord(
      z.enum(['BLUE', 'STROKE', 'STEMI', 'TRAUMA', 'MCI', 'PEDIATRIC']),
      z.array(z.string().regex(/^[6-9]\d{9}$/)).max(30),
    ),
    default: {},
    description:
      'Who is paged for each code type (mobiles); the message goes out through the notification service when the code is activated',
  }),
  'er.mlcMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(20),
    default: [],
    description: 'Mobiles told when an MLC is registered (MLC officer, CMO)',
  }),
  'icu.alarmLimits': define({
    schema: z
      .array(
        z.object({
          param: z.string().max(20),
          low: z.number().optional(),
          high: z.number().optional(),
          priority: z.enum(['WARNING', 'CRISIS']),
        }),
      )
      .max(100),
    default: [
      { param: 'SPO2', low: 88, priority: 'WARNING' },
      { param: 'SPO2', low: 80, priority: 'CRISIS' },
      { param: 'MAP', low: 60, priority: 'WARNING' },
      { param: 'MAP', low: 50, priority: 'CRISIS' },
      { param: 'HR', high: 140, priority: 'WARNING' },
      { param: 'HR', low: 40, priority: 'CRISIS' },
      { param: 'HR', high: 180, priority: 'CRISIS' },
      { param: 'RR', high: 35, priority: 'WARNING' },
      { param: 'RR', low: 6, priority: 'CRISIS' },
      { param: 'TEMP', high: 39.5, priority: 'WARNING' },
      { param: 'SBP', high: 200, priority: 'WARNING' },
      { param: 'GLUCOSE', low: 60, priority: 'WARNING' },
    ],
    description:
      'ICU alarm limits per flowsheet parameter (spec F12; illustrations until the ICU head signs them off): a value below low / above high raises an alarm',
  }),
  'icu.alarmEscalateSeconds': define({
    schema: z.object({
      inCharge: z.number().int().min(15).max(1800),
      resident: z.number().int().min(30).max(3600),
    }),
    default: { inCharge: 60, resident: 180 },
    description:
      'An ICU alarm not acknowledged after this many seconds goes to the in-charge nurse, then to the ICU resident (spec BR-15)',
  }),
  'icu.nurseMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(30),
    default: [],
    description: 'ICU nurse phones told about every ICU alarm at once',
  }),
  'icu.inChargeMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(20),
    default: [],
    description: 'ICU in-charge nurse phones (first escalation of an unacknowledged alarm)',
  }),
  'icu.residentMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(20),
    default: [],
    description: 'ICU resident phones (second escalation of an unacknowledged alarm)',
  }),
  'icu.crisisMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(30),
    default: [],
    description: 'Code team / central station phones paged at once for a CRISIS alarm',
  }),
  'icu.bundleItems': define({
    schema: z.object({
      VAP: z.array(ItemDef).min(1).max(20),
      CLABSI: z.array(ItemDef).min(1).max(20),
      CAUTI: z.array(ItemDef).min(1).max(20),
    }),
    default: {
      VAP: [
        { key: 'headElevated', label: 'Head of bed raised 30-45°' },
        { key: 'sedationHold', label: 'Daily sedation hold (SAT) done or not suitable', allowNa: true },
        { key: 'sbtConsidered', label: 'Spontaneous breathing trial considered', allowNa: true },
        { key: 'oralCare', label: 'Oral care with chlorhexidine' },
        { key: 'ulcerProphylaxis', label: 'Stress ulcer prophylaxis', allowNa: true },
        { key: 'dvtProphylaxis', label: 'DVT prophylaxis', allowNa: true },
        { key: 'cuffPressure', label: 'ETT cuff pressure checked' },
      ],
      CLABSI: [
        { key: 'lineNeeded', label: 'Central line still needed (reviewed today)' },
        { key: 'dressingIntact', label: 'Dressing clean, dry and intact' },
        { key: 'hubScrubbed', label: 'Hub scrubbed before every access' },
        { key: 'tubingChanged', label: 'Tubing changed as per policy', allowNa: true },
      ],
      CAUTI: [
        { key: 'catheterNeeded', label: 'Urinary catheter still needed (reviewed today)' },
        { key: 'closedDrainage', label: 'Closed drainage unbroken' },
        { key: 'bagBelowBladder', label: 'Bag below the bladder, off the floor' },
        { key: 'perinealCare', label: 'Catheter and perineal care done' },
      ],
    },
    description:
      'ICU care bundle items (spec BR-16); a bundle is compliant when every item is done or not applicable',
  }),
  'icu.goalItems': define({
    schema: z.array(ItemDef).min(1).max(30),
    default: [
      { key: 'painSedation', label: 'Pain and sedation target set (RASS / CPOT)' },
      { key: 'ventilation', label: 'Ventilation / weaning plan' },
      { key: 'fluids', label: 'Fluid balance target' },
      { key: 'nutrition', label: 'Nutrition plan' },
      { key: 'mobility', label: 'Mobilisation' },
      { key: 'lines', label: 'Lines and catheters reviewed' },
      { key: 'prophylaxis', label: 'DVT and ulcer prophylaxis' },
      { key: 'glucose', label: 'Glucose target' },
      { key: 'family', label: 'Family updated' },
    ],
    description: 'ICU daily goals checklist used on rounds',
  }),
  'icu.transferCriteria': define({
    schema: z.array(ItemDef).min(1).max(20),
    default: [
      { key: 'haemodynamicallyStable', label: 'Off vasopressors, haemodynamically stable' },
      { key: 'respiratoryStable', label: 'Off the ventilator, airway safe' },
      { key: 'noIcuMonitoring', label: 'No longer needs ICU-only monitoring or devices' },
      { key: 'neuroStable', label: 'Neurologically stable' },
      { key: 'receivingAccepted', label: 'Receiving ward told and ready' },
    ],
    description:
      'Criteria checklist for a step-down / transfer out of the ICU (spec BR-17, TRANSFER_CRITERIA)',
  }),
  'icu.sofaLabCodes': define({
    schema: z.object({
      pao2: z.string().max(30),
      platelets: z.string().max(30),
      bilirubin: z.string().max(30),
      creatinine: z.string().max(30),
    }),
    default: { pao2: 'PAO2', platelets: 'PLT', bilirubin: 'TBIL', creatinine: 'CREAT' },
    description:
      'Lab test codes SOFA reads (authorised results of the last 24 h): PaO₂ mmHg, platelets ×10³/µL, bilirubin mg/dL, creatinine mg/dL',
  }),
  'ot.pacValidDays': define({
    schema: z.number().int().min(1).max(180),
    default: 30,
    description:
      'A pre-anaesthesia check (PAC) stays valid this many days; an older one must be repeated before the OT',
  }),
  'ot.allowSurgeonOverlap': define({
    schema: z.boolean(),
    default: false,
    description:
      'Allow one surgeon in two theatres at overlapping times (only when an assistant operates); off = OT_SLOT_CONFLICT',
  }),
  'ot.keepEmergencyFree': define({
    schema: z.boolean(),
    default: true,
    description: 'Theatres marked emergency-reserved take only urgent / emergency cases (spec BR-13)',
  }),
  'ot.timeServiceCode': define({
    schema: z.string().max(30),
    default: 'OT_TIME',
    description:
      'Rate-list service for OT time, charged per started block at sign-out (rate from the stay tariff); empty or inactive = not charged',
  }),
  'ot.timeBlockMinutes': define({
    schema: z.number().int().min(15).max(240),
    default: 30,
    description:
      'OT time is charged in blocks of this many minutes (in OT to out of OT, every started block)',
  }),
  'ot.antibioticWindowMinutes': define({
    schema: z.number().int().min(15).max(180),
    default: 60,
    description:
      'At the time-out the prophylactic antibiotic must have been given within this many minutes (or marked N/A)',
  }),
  'ot.pacuMinAldrete': define({
    schema: z.number().int().min(5).max(10),
    default: 9,
    description: 'A patient leaves recovery (PACU) only with a latest Aldrete score of at least this',
  }),
  'ot.pacuMaxPain': define({
    schema: z.number().int().min(0).max(10),
    default: 4,
    description: 'and a latest pain score (0–10) of at most this',
  }),
  'ot.familyUpdates': define({
    schema: z.boolean(),
    default: true,
    description:
      "Surgery tracker: text the patient's registered mobile when the patient goes into the OT, reaches recovery and leaves recovery",
  }),
  'ot.coordinatorMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(20),
    default: [],
    description: 'Mobiles told when a case is postponed or cancelled (OT coordinator, OT manager)',
  }),
  'ot.inChargeMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(20),
    default: [],
    description: 'Mobiles alerted when a closing count does not match (OT in-charge), besides the surgeon',
  }),
  'ot.checklistExtraItems': define({
    schema: z.partialRecord(
      z.enum(['SIGN_IN', 'TIME_OUT', 'SIGN_OUT']),
      z
        .array(
          z.object({
            key: z.string().regex(/^[a-z][A-Za-z0-9]{1,39}$/),
            label: z.string().min(2).max(120),
            allowNa: z.boolean().default(false),
          }),
        )
        .max(20),
    ),
    default: {},
    description: "The hospital's own WHO checklist items per stage, asked after the standard WHO items",
  }),
  'pharmacy.nearExpiryDays': define({
    schema: z.number().int().min(1).max(365),
    default: 90,
    description: 'Stock expiring within this many days is flagged as near expiry',
  }),
  'pharmacy.minShelfDaysAtSale': define({
    schema: z.number().int().min(0).max(365),
    default: 30,
    description:
      'Batches expiring within this many days are not sold (batch suggestion skips them, a chosen one is refused)',
  }),
  'pharmacy.returnWindowDays': define({
    schema: z.number().int().min(0).max(90),
    default: 7,
    description: 'Medicines can be returned up to this many days after the sale',
  }),
  'pharmacy.maxDiscountBp': define({
    schema: BasisPoints,
    default: 1000,
    description:
      'Lowest selling price allowed below MRP, as a discount in basis points (1000 = 10 % off MRP); needs pharmacy.discount',
  }),
  'pharmacy.ipBufferDays': define({
    schema: z.number().int().min(0).max(90),
    default: 7,
    description:
      'Inpatient issues: a batch must stay in date this many days past the end of the course (spec FEFO rule 1)',
  }),
  'pharmacy.cartFillCutoff': define({
    schema: Time24h,
    default: '16:00',
    description:
      'Daily cart fill cut-off (IST): the 24-hour supply starts here; orders written after it go to the new-orders lane',
  }),
  'pharmacy.statTargetMinutes': define({
    schema: z.object({
      escalate: z.number().int().min(5).max(120),
      target: z.number().int().min(10).max(240),
    }),
    default: { escalate: 20, target: 30 },
    description:
      'STAT orders: flagged for escalation after this many minutes, and the delivery target (spec BR-09)',
  }),
  'emr.allergyClasses': define({
    schema: z.record(
      z.string().trim().toLowerCase().min(3).max(40),
      z.array(z.string().trim().toLowerCase().min(3).max(40)).max(50),
    ),
    default: {
      penicillin: ['penicillin', 'amoxicillin', 'amoxycillin', 'ampicillin', 'cloxacillin', 'piperacillin'],
      cephalosporin: ['cef', 'ceph'],
      sulfa: ['sulfa', 'sulpha', 'sulfamethoxazole', 'cotrimoxazole', 'co-trimoxazole', 'sulfasalazine'],
      nsaid: [
        'ibuprofen',
        'diclofenac',
        'aceclofenac',
        'naproxen',
        'aspirin',
        'mefenamic',
        'ketorolac',
        'nimesulide',
      ],
      quinolone: ['floxacin'],
      macrolide: ['azithromycin', 'clarithromycin', 'erythromycin'],
    },
    description:
      'Allergy groups for the prescription warning: an allergy alert naming the group (e.g. "penicillin") also warns on these drug names (part of a word is enough)',
  }),
  'emr.highRiskDrugs': define({
    schema: z.array(z.string().trim().toLowerCase().min(3).max(40)).max(100),
    default: [
      'insulin',
      'heparin',
      'enoxaparin',
      'potassium chloride',
      'warfarin',
      'morphine',
      'fentanyl',
      'digoxin',
    ],
    description:
      'High-alert medicines (part of the drug or generic name is enough): giving one on the MAR needs a second nurse as witness',
  }),
  'nursing.marSlotTimes': define({
    schema: z.object({
      three: z.tuple([Time24h, Time24h, Time24h]),
      four: z.tuple([Time24h, Time24h, Time24h, Time24h]),
    }),
    default: { three: ['08:00', '14:00', '20:00'], four: ['06:00', '12:00', '18:00', '22:00'] },
    description:
      'MAR clock times (IST) for a frequency written as 3 slots (1-0-1, 1-1-1: morning, noon, night) or 4 slots (1-1-1-1); in time order',
  }),
  'nursing.shiftStarts': define({
    schema: z.object({ morning: Time24h, evening: Time24h, night: Time24h }),
    default: { morning: '08:00', evening: '14:00', night: '20:00' },
    description: 'When the nursing shifts start (IST): the shift of a note or handover is read from its time',
  }),
  'nursing.ioDayStart': define({
    schema: Time24h,
    default: '08:00',
    description: 'The intake / output day runs from this time to the same time next day (IST)',
  }),
  'nursing.marWindowMinutes': define({
    schema: z.number().int().min(15).max(180),
    default: 60,
    description:
      'A dose given more than this many minutes before or after its time needs a reason and is marked late',
  }),
  'nursing.vitalsEveryHours': define({
    schema: z.number().int().min(1).max(24),
    default: 6,
    description: 'How often ward vitals are due when the doctor has not ordered a frequency',
  }),
  'stock.minShelfDaysAtGrn': define({
    schema: z.number().int().min(0).max(1095),
    default: 180,
    description: 'Stock received with less shelf life than this many days is refused at GRN (spec BR-17)',
  }),
  'ipd.reservationHoldHours': define({
    schema: z.number().int().min(1).max(48),
    default: 4,
    description:
      'A bed reserved for an admission request (or a transfer) goes back to Available after this many hours',
  }),
  'ipd.tempAbsenceMaxHours': define({
    schema: z.number().int().min(1).max(72),
    default: 12,
    description: 'Longest temporary absence (dialysis, cath lab, OT) before the bed board flags it overdue',
  }),
  'ipd.paediatricMaxAgeYears': define({
    schema: z.number().int().min(1).max(21),
    default: 14,
    description:
      'Oldest patient (in completed years) a PAEDIATRIC ward accepts without a gender-rule override',
  }),
  'ipd.attendantLimits': define({
    schema: z.record(
      z.enum(['GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'ICU', 'NICU', 'HDU', 'ER', 'DAYCARE']),
      z.number().int().min(0).max(5),
    ),
    default: { GENERAL: 1, SEMI_PRIVATE: 1, PRIVATE: 2, ICU: 1, NICU: 1, HDU: 1, ER: 1, DAYCARE: 1 },
    description: 'How many active attendant passes a patient may have, by ward type (spec BR-15)',
  }),
  'ipd.icuVisitingHours': define({
    schema: z.array(z.object({ from: Time24h, to: Time24h })).max(6),
    default: [
      { from: '11:00', to: '12:00' },
      { from: '17:00', to: '18:00' },
    ],
    description:
      'Visiting slots (IST) for ICU / NICU / HDU wards; a visitor pass scanned outside them is refused',
  }),
  'ipd.dischargeChecklist': define({
    schema: z
      .array(
        z.object({
          item: z.enum(['SUMMARY', 'NURSING', 'PHARMACY', 'REPORTS', 'BILLING', 'TPA']),
          mandatory: z.boolean(),
        }),
      )
      .min(1)
      .max(6)
      .refine((items) => new Set(items.map((i) => i.item)).size === items.length, 'Each item at most once'),
    default: [
      { item: 'SUMMARY', mandatory: true },
      { item: 'NURSING', mandatory: true },
      { item: 'PHARMACY', mandatory: true },
      { item: 'REPORTS', mandatory: false },
      { item: 'BILLING', mandatory: true },
      { item: 'TPA', mandatory: true },
    ],
    description:
      'Discharge clearances created when discharge is advised; TPA applies only to non-cash payers. Mandatory items must be Done before a normal discharge (spec BR-11)',
  }),
  'ipd.cleaningTargetMinutes': define({
    schema: z.number().int().min(5).max(240),
    default: 45,
    description: 'Bed turnaround target: a bed cleaning longer than this is flagged on the bed board',
  }),
  // ---- procurement & assets (A22, spec M11): amounts in paise; illustrations until the CFO signs them off ----
  'procurement.approvalMatrix': define({
    schema: z.object({
      bands: z
        .array(
          z.object({
            /** up to this value (paise, inclusive); null = no upper limit (the last band) */
            upTo: z.number().int().min(1).nullable(),
            level: z.number().int().min(1).max(4),
            label: z.string().trim().min(2).max(60),
          }),
        )
        .min(1)
        .max(4)
        .refine((b) => b.at(-1)?.upTo === null, 'The last band has no upper limit (upTo: null)')
        .refine(
          (b) => b.every((x, i) => i === 0 || (b[i - 1]!.upTo ?? Infinity) < (x.upTo ?? Infinity)),
          'Bands go up in value',
        ),
      /** minimum level for any PR / PO holding an item of this category (capital equipment ...) */
      categoryMinLevel: z.record(z.string(), z.number().int().min(1).max(4)).default({}),
    }),
    default: {
      bands: [
        { upTo: 1_00_000_00, level: 1, label: 'Purchase Manager' },
        { upTo: 10_00_000_00, level: 2, label: 'Materials Manager' },
        { upTo: 50_00_000_00, level: 3, label: 'CFO' },
        { upTo: null, level: 4, label: 'CEO' },
      ],
      categoryMinLevel: { EQUIPMENT: 2 },
    },
    description:
      'PR / PO approval matrix (spec M11): the value decides the level needed (≤ ₹1 L Purchase Manager, ≤ ₹10 L Materials Manager, ≤ ₹50 L CFO, above CEO); permissions procurement.approve.l1..l4 give the levels',
  }),
  'procurement.sourcingLimits': define({
    schema: z.object({
      singleQuoteMax: z.number().int().min(0),
      rfqMax: z.number().int().min(0),
      minQuotes: z.number().int().min(1).max(10),
    }),
    default: { singleQuoteMax: 25_000_00, rfqMax: 10_00_000_00, minQuotes: 3 },
    description:
      'Sourcing route of a PR line without a rate contract (paise): up to singleQuoteMax one quote, up to rfqMax an RFQ with at least minQuotes quotes, above that a tender',
  }),
  'procurement.matchTolerance': define({
    schema: z.object({ ratePctBp: BasisPoints, rateCapPaise: z.number().int().min(0) }),
    default: { ratePctBp: 50, rateCapPaise: 10_000 },
    description:
      '3-way match rate tolerance: an invoice rate may differ from the PO rate by at most ratePctBp (50 = 0.5%) per unit and rateCapPaise on the line; quantity and tax must match exactly',
  }),
  'procurement.msmeDays': define({
    schema: z.object({
      maxWithAgreement: z.number().int().min(1).max(365),
      withoutAgreement: z.number().int().min(1).max(365),
    }),
    default: { maxWithAgreement: 45, withoutAgreement: 15 },
    description:
      'MSME vendor payment due (MSMED Act): the agreed days capped at maxWithAgreement, or withoutAgreement days when nothing is agreed, counted from acceptance (the later of invoice and last GRN)',
  }),
  'procurement.minShelfLifeMonths': define({
    schema: z.number().int().min(0).max(60),
    default: 6,
    description:
      'GRN: goods with less than this many months to expiry are refused (SHELF_LIFE_LT_MIN) unless an allowed user accepts them; an item with its own minimum % uses that when the manufacture date is given',
  }),
  'procurement.grnExcessPct': define({
    schema: BasisPoints,
    default: 0,
    description:
      'GRN: accepted quantity may pass the PO balance by this much (basis points of the line, 0 = none)',
  }),
  'procurement.financeMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(20),
    default: [],
    description: 'Finance phones told when a vendor bank account is changed (spec BR-20)',
  }),
  'procurement.materialsMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(20),
    default: [],
    description:
      'Materials Manager / purchase phones told about urgent reorder PRs (V items below safety stock)',
  }),
  'assets.biomedMobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(20),
    default: [],
    description: 'Biomedical on-call phones paged for a P1 / P2 breakdown ticket',
  }),
  'assets.responseMinutes': define({
    schema: z.object({
      P1: z.number().int().min(5).max(1440),
      P2: z.number().int().min(5).max(2880),
      P3: z.number().int().min(5).max(10080),
    }),
    default: { P1: 30, P2: 120, P3: 480 },
    description:
      'Breakdown response targets by priority (a CRITICAL device is P1, HIGH P2, NORMAL P3; spec BR-18)',
  }),
  // ---- HR core (A23, spec M10) ----
  'hr.roster': define({
    schema: z.object({
      minRestHours: z.number().int().min(0).max(24),
      maxWeeklyHours: z.number().int().min(8).max(96),
      maxConsecutiveNights: z.number().int().min(1).max(14),
      weeklyOffRequired: z.boolean(),
    }),
    default: { minRestHours: 12, maxWeeklyHours: 48, maxConsecutiveNights: 4, weeklyOffRequired: true },
    description:
      'Roster rules (spec BR-06): rest between shifts (a night followed by a morning breaks it), hours in a Monday-Sunday week, nights in a row, one off day a week. A publish that breaks one needs an override reason',
  }),
  'hr.credentialReminderDays': define({
    schema: z.array(z.number().int().min(1).max(365)).min(1).max(5),
    default: [90, 30, 7],
    description:
      'Days before a registration / certificate expires when the person and HR are reminded; inside the first window it shows as EXPIRING',
  }),
  'hr.onboardingChecklist': define({
    schema: z.array(ItemDef.extend({ mandatory: z.boolean() })).max(30),
    default: [
      { key: 'offerSigned', label: 'Offer letter signed', mandatory: true },
      { key: 'idProof', label: 'ID and address proof seen', mandatory: true },
      { key: 'medical', label: 'Pre-employment medical / vaccination', mandatory: true },
      { key: 'bank', label: 'Bank details collected', mandatory: true },
      { key: 'policyAck', label: 'HR policies acknowledged', mandatory: false },
    ],
    description:
      'Joining checklist copied to every new employee; joining is refused while a mandatory line is open (ONBOARDING_INCOMPLETE)',
  }),
  'hr.exitClearance': define({
    schema: z.array(ItemDef).max(20),
    default: [
      { key: 'department', label: 'Department handover' },
      { key: 'it', label: 'IT: accounts and devices' },
      { key: 'stores', label: 'Stores / assets returned' },
      { key: 'library', label: 'ID card and uniform returned' },
      { key: 'accounts', label: 'Accounts: advances and dues' },
    ],
    description:
      'Exit clearance checklist; full and final settlement waits for every line (spec BR-20, payroll A24)',
  }),
  'hr.attendance': define({
    schema: z.object({
      graceMinutes: z.number().int().min(0).max(120),
      halfDayMinutes: z.number().int().min(60).max(600),
      overtimeAfterMinutes: z.number().int().min(0).max(240),
    }),
    default: { graceMinutes: 10, halfDayMinutes: 240, overtimeAfterMinutes: 30 },
    description:
      'Attendance from punches: late / early beyond grace minutes, worked less than halfDayMinutes of a shift = HALF_DAY, overtime counted only beyond overtimeAfterMinutes',
  }),
  'hr.mobiles': define({
    schema: z.array(z.string().regex(/^[6-9]\d{9}$/)).max(20),
    default: [],
    description: 'HR phones told about expiring / expired registrations and automatic privilege suspensions',
  }),
} as const;

export type SettingKey = keyof typeof SETTINGS;
export type SettingValue<K extends SettingKey> = z.output<(typeof SETTINGS)[K]['schema']>;
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];
export const isSettingKey = (key: string): key is SettingKey => key in SETTINGS;
