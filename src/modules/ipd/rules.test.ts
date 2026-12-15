import { describe, expect, it } from 'vitest';
import {
  BED_TRANSITIONS,
  canMoveBed,
  genderMismatch,
  insideSlots,
  passQr,
  readPassQr,
  suggestBeds,
  waitlistScore,
  type BedStatus,
  type SuggestBed,
} from './rules.js';

describe('bed state machine', () => {
  it('allows only the listed moves', () => {
    expect(canMoveBed('AVAILABLE', 'OCCUPIED')).toBe(true);
    expect(canMoveBed('RESERVED', 'OCCUPIED')).toBe(true);
    expect(canMoveBed('OCCUPIED', 'CLEANING')).toBe(true);
    expect(canMoveBed('TEMP_ABSENT', 'OCCUPIED')).toBe(true);
    expect(canMoveBed('CLEANING', 'AVAILABLE')).toBe(true);
    // a dirty bed is never given out, an occupied bed is never blocked, a blocked bed is never reserved
    expect(canMoveBed('CLEANING', 'OCCUPIED')).toBe(false);
    expect(canMoveBed('OCCUPIED', 'BLOCKED')).toBe(false);
    expect(canMoveBed('BLOCKED', 'RESERVED')).toBe(false);
    expect(canMoveBed('OCCUPIED', 'AVAILABLE')).toBe(false);
  });

  it('never moves a bed to the status it already has', () => {
    for (const [from, tos] of Object.entries(BED_TRANSITIONS)) {
      expect(tos).not.toContain(from as BedStatus);
    }
  });
});

describe('ward gender rule', () => {
  const adultMan = { gender: 'M', ageYears: 40 };
  const girl = { gender: 'F', ageYears: 9 };
  it('fits or explains why not', () => {
    expect(genderMismatch('MIXED', adultMan, 14)).toBeNull();
    expect(genderMismatch('MALE', adultMan, 14)).toBeNull();
    expect(genderMismatch('FEMALE', adultMan, 14)).toMatch(/female patients only/);
    expect(genderMismatch('MALE', { gender: 'OTHER', ageYears: 30 }, 14)).not.toBeNull();
  });
  it('takes children up to the paediatric age setting', () => {
    expect(genderMismatch('PAEDIATRIC', girl, 14)).toBeNull();
    expect(genderMismatch('PAEDIATRIC', { gender: 'F', ageYears: 14 }, 14)).toBeNull();
    expect(genderMismatch('PAEDIATRIC', { gender: 'F', ageYears: 15 }, 14)).toMatch(/paediatric/);
    expect(genderMismatch('PAEDIATRIC', { gender: 'F', ageYears: null }, 14)).not.toBeNull();
  });
});

describe('waitlist order', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  it('puts priority first, then the longest wait', () => {
    expect(waitlistScore('EMERGENCY', ago(0), now)).toBeGreaterThan(waitlistScore('URGENT', ago(600), now));
    expect(waitlistScore('URGENT', ago(60), now)).toBeGreaterThan(waitlistScore('URGENT', ago(30), now));
  });
  it('never lifts a long wait above a higher priority', () => {
    const tenDays = 10 * 24 * 60;
    expect(waitlistScore('ELECTIVE', ago(tenDays * 5), now)).toBeLessThan(
      waitlistScore('URGENT', ago(0), now),
    );
    expect(waitlistScore('URGENT', ago(tenDays * 5), now)).toBeLessThan(
      waitlistScore('EMERGENCY', ago(0), now),
    );
  });
});

describe('bed suggestions', () => {
  const bed = (id: string, over: Partial<SuggestBed> = {}): SuggestBed => ({
    id,
    category: 'GENERAL',
    equipment: [],
    isolationCapable: false,
    isVirtual: false,
    ward: { departmentId: null, genderRule: 'MIXED', type: 'GENERAL' },
    ...over,
  });
  const req = {
    bedCategory: 'GENERAL',
    needs: ['O2'],
    departmentId: 'dep-med',
    patient: { gender: 'M', ageYears: 50 },
  };

  it('keeps the category, prefers equipment, specialty ward and a fitting gender rule', () => {
    const beds = [
      bed('plain'),
      bed('icu', { category: 'ICU', equipment: ['O2'] }),
      bed('o2', { equipment: ['O2'] }),
      bed('o2-medicine', {
        equipment: ['O2'],
        ward: { departmentId: 'dep-med', genderRule: 'MALE', type: 'GENERAL' },
      }),
      bed('female-ward', {
        equipment: ['O2'],
        ward: { departmentId: 'dep-med', genderRule: 'FEMALE', type: 'GENERAL' },
      }),
      bed('corridor', { equipment: ['O2'], isVirtual: true }),
    ];
    const ids = suggestBeds(req, beds, 14).map((s) => s.bedId);
    expect(ids).not.toContain('icu');
    expect(ids[0]).toBe('o2-medicine');
    expect(ids.indexOf('o2')).toBeLessThan(ids.indexOf('plain'));
    expect(ids.indexOf('female-ward')).toBeGreaterThan(ids.indexOf('plain'));
    expect(ids.at(-1)).toBe('corridor');
  });

  it('returns at most the limit', () => {
    const beds = Array.from({ length: 9 }, (_, i) => bed(`b${i}`));
    expect(suggestBeds(req, beds, 14)).toHaveLength(5);
  });
});

describe('visiting slots', () => {
  const slots = [{ from: '11:00', to: '12:00' }];
  it('compares in IST, end exclusive', () => {
    expect(insideSlots(new Date('2026-12-15T05:30:00Z'), slots)).toBe(true); // 11:00 IST
    expect(insideSlots(new Date('2026-12-15T06:29:00Z'), slots)).toBe(true); // 11:59 IST
    expect(insideSlots(new Date('2026-12-15T06:30:00Z'), slots)).toBe(false); // 12:00 IST
    expect(insideSlots(new Date('2026-12-15T11:00:00Z'), slots)).toBe(false); // 16:30 IST
  });
});

describe('pass QR', () => {
  const secret = 'x'.repeat(40);
  const id = '019b2a6e-0000-7000-8000-000000000001';
  it('round-trips and refuses a forged or foreign code', () => {
    const qr = passQr(id, secret);
    expect(readPassQr(qr, secret)).toBe(id);
    expect(readPassQr(` ${qr} `, secret)).toBe(id);
    expect(readPassQr(qr, 'y'.repeat(40))).toBeNull();
    expect(readPassQr(`${id}.AAAAAAAAAAAAAAAAAAAAAA`, secret)).toBeNull();
    expect(readPassQr(`019b2a6e-0000-7000-8000-000000000002.${qr.split('.')[1]}`, secret)).toBeNull();
    expect(readPassQr('not-a-pass', secret)).toBeNull();
  });
});
