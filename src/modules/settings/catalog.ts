import { z } from 'zod';
import { ROLES } from '../auth/catalog.js';

const roleCodes = ROLES.map(([code]) => code) as [string, ...string[]];
const Time24h = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time like 06:00 (24-hour)');
const BasisPoints = z.number().int().min(0).max(10000);

type Definition<S extends z.ZodType> = { schema: S; default: z.output<S>; description: string };
const define = <S extends z.ZodType>(d: Definition<S>) => d;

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
  'stock.minShelfDaysAtGrn': define({
    schema: z.number().int().min(0).max(1095),
    default: 180,
    description: 'Stock received with less shelf life than this many days is refused at GRN (spec BR-17)',
  }),
} as const;

export type SettingKey = keyof typeof SETTINGS;
export type SettingValue<K extends SettingKey> = z.output<(typeof SETTINGS)[K]['schema']>;
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];
export const isSettingKey = (key: string): key is SettingKey => key in SETTINGS;
