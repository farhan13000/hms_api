// HR core rules (A23): credential expiry and clinical standing, roster rule violations, leave balance maths,
// attendance from punches, punch CSV parsing. Pure: no database.
import { describe, expect, it } from 'vitest';
import {
  accruedHalfDays,
  availableHalfDays,
  carryForward,
  checkRoster,
  clinicalStanding,
  credentialState,
  dayAttendance,
  maskTail,
  parsePunchCsv,
  reminderDue,
  requestHalfDays,
  type CredentialLike,
  type RosterEntryLike,
  type ShiftDef,
} from './rules.js';

const today = '2026-12-25';

describe('credentials (BR-02, BR-03)', () => {
  it('state from validTill: valid through the day, EXPIRING inside the window, PENDING until verified', () => {
    const v = (validTill: string | null) => credentialState({ status: 'VERIFIED', validTill }, today, 90);
    expect(v('2027-06-30')).toEqual({ state: 'ACTIVE', daysLeft: 187 });
    expect(v('2027-01-24')).toEqual({ state: 'EXPIRING', daysLeft: 30 });
    expect(v(today)).toEqual({ state: 'EXPIRING', daysLeft: 0 });
    expect(v('2026-12-24')).toEqual({ state: 'EXPIRED', daysLeft: -1 });
    expect(v(null).state).toBe('ACTIVE');
    expect(credentialState({ status: 'SUBMITTED', validTill: '2030-01-01' }, today, 90).state).toBe(
      'PENDING',
    );
    expect(credentialState({ status: 'REVOKED', validTill: '2030-01-01' }, today, 90).state).toBe('REVOKED');
  });

  const reg = (validTill: string, extra: Partial<CredentialLike> = {}): CredentialLike => ({
    type: 'COUNCIL_REG',
    status: 'VERIFIED',
    validTill,
    hardStop: true,
    ...extra,
  });

  it('a doctor needs a verified current council registration; its expiry suspends (TC-04 / TC-05)', () => {
    expect(clinicalStanding('DOCTOR', [], today, 90)).toMatchObject({ ok: false, reason: 'NO_COUNCIL_REG' });
    expect(clinicalStanding('DOCTOR', [reg('2030-01-01', { status: 'SUBMITTED' })], today, 90)).toMatchObject(
      {
        ok: false,
        reason: 'NO_COUNCIL_REG',
      },
    );
    expect(clinicalStanding('DOCTOR', [reg('2027-01-10')], today, 90).ok).toBe(true); // expiring still works
    expect(clinicalStanding('NURSE', [reg('2026-12-24')], today, 90)).toMatchObject({
      ok: false,
      reason: 'CREDENTIAL_EXPIRED',
    });
    // renewed: a new verified row makes the old expired one irrelevant; a renewal still pending does not
    expect(clinicalStanding('DOCTOR', [reg('2026-12-24'), reg('2031-12-24')], today, 90).ok).toBe(true);
    expect(
      clinicalStanding('DOCTOR', [reg('2026-12-24'), reg('2031-12-24', { status: 'SUBMITTED' })], today, 90)
        .ok,
    ).toBe(false);
  });

  it('any hard-stop credential lapsing suspends; soft ones and non-clinical staff do not need a registration', () => {
    const bls = (validTill: string, hardStop: boolean): CredentialLike => ({
      type: 'BLS',
      status: 'VERIFIED',
      validTill,
      hardStop,
    });
    expect(clinicalStanding('ADMIN', [], today, 90).ok).toBe(true);
    expect(clinicalStanding('PARAMEDICAL', [bls('2026-01-01', false)], today, 90).ok).toBe(true);
    expect(clinicalStanding('PARAMEDICAL', [bls('2026-01-01', true)], today, 90)).toMatchObject({
      ok: false,
      reason: 'CREDENTIAL_EXPIRED',
    });
    expect(clinicalStanding('DOCTOR', [reg('2030-01-01'), bls('2026-01-01', true)], today, 90).ok).toBe(
      false,
    );
  });

  it('reminders at 90 / 30 / 7 days, each once', () => {
    const w = [90, 30, 7];
    expect(reminderDue(120, w, null)).toBeNull();
    expect(reminderDue(90, w, null)).toBe(90);
    expect(reminderDue(80, w, 90)).toBeNull();
    expect(reminderDue(29, w, 90)).toBe(30);
    expect(reminderDue(5, w, null)).toBe(7);
    expect(reminderDue(5, w, 7)).toBeNull();
    expect(reminderDue(-1, w, null)).toBeNull();
  });
});

describe('roster rules (BR-06, TC-06, TC-07)', () => {
  const shifts = new Map<string, ShiftDef>([
    ['M', { code: 'M', startMinute: 480, endMinute: 840, isNight: false, isOff: false }],
    ['E', { code: 'E', startMinute: 840, endMinute: 1200, isNight: false, isOff: false }],
    ['N', { code: 'N', startMinute: 1200, endMinute: 480, isNight: true, isOff: false }],
    ['G', { code: 'G', startMinute: 540, endMinute: 1020, isNight: false, isOff: false }],
    ['OFF', { code: 'OFF', startMinute: 0, endMinute: 0, isNight: false, isOff: true }],
  ]);
  const rules = { minRestHours: 12, maxWeeklyHours: 48, maxConsecutiveNights: 3, weeklyOffRequired: true };
  // Monday 2027-01-04 ... Sunday 2027-01-10
  const week = [
    '2027-01-04',
    '2027-01-05',
    '2027-01-06',
    '2027-01-07',
    '2027-01-08',
    '2027-01-09',
    '2027-01-10',
  ];
  const run = (entries: RosterEntryLike[], extra: Partial<Parameters<typeof checkRoster>[0]> = {}) =>
    checkRoster({
      from: week[0]!,
      to: week[6]!,
      entries,
      shifts,
      rules,
      requirements: [],
      people: new Map(),
      onLeave: () => false,
      ...extra,
    });
  const plan = (employeeId: string, codes: string[]) =>
    codes.map((shiftCode, i) => ({ employeeId, date: week[i]!, shiftCode }));

  it('a clean week has no violations', () => {
    expect(run(plan('a', ['M', 'M', 'E', 'E', 'M', 'OFF', 'OFF']))).toEqual([]);
  });

  it('a night followed by a morning has no rest (N then M); an evening then a morning is exactly 12 h (allowed)', () => {
    const v = run(plan('a', ['N', 'M', 'OFF', 'E', 'M', 'OFF', 'OFF']));
    expect(v.map((x) => [x.rule, x.date])).toEqual([['REST', '2027-01-05']]);
    expect(v[0]!.detail).toBe('No rest after N on 2027-01-04 (minimum 12h).');
    const short = run(plan('a', ['E', 'M', 'OFF', 'OFF', 'OFF', 'OFF', 'OFF']), {
      rules: { ...rules, minRestHours: 14 },
    });
    expect(short.map((x) => x.detail)).toEqual(['Only 12h rest after E on 2027-01-04 (minimum 14h).']);
  });

  it('nights in a row beyond the limit, hours beyond 48 and no day off are flagged', () => {
    const v = run(plan('a', ['N', 'N', 'N', 'N', 'OFF', 'OFF', 'OFF']));
    expect(v.map((x) => x.rule)).toEqual(['CONSECUTIVE_NIGHTS']);
    expect(v[0]!.date).toBe('2027-01-07');

    const long = run(plan('b', ['G', 'G', 'G', 'G', 'G', 'G', 'G']));
    expect(long.map((x) => x.rule).sort()).toEqual(['WEEKLY_HOURS', 'WEEKLY_OFF']);
    expect(long.find((x) => x.rule === 'WEEKLY_HOURS')!.detail).toMatch(/56h/);
  });

  it('the night before the period counts for rest and nights in a row', () => {
    const v = run([{ employeeId: 'a', date: '2027-01-03', shiftCode: 'N' }, ...plan('a', ['M'])]);
    expect(v.map((x) => [x.rule, x.date])).toEqual([['REST', '2027-01-04']]);
  });

  it('rostered on approved leave; leave counts as the weekly off', () => {
    const onLeave = (id: string, d: string) => id === 'a' && d === '2027-01-06';
    const v = run(plan('a', ['M', 'M', 'M', 'M', 'M', 'M', 'M']), { onLeave });
    expect(v.map((x) => x.rule).sort()).toEqual(['ON_LEAVE']);
  });

  it('coverage: fewer staff than the requirement per shift and day, category-aware; leave does not count', () => {
    const people = new Map([
      ['n1', { category: 'NURSE' as const }],
      ['n2', { category: 'NURSE' as const }],
      ['s1', { category: 'SUPPORT' as const }],
    ]);
    const entries = [
      { employeeId: 'n1', date: week[0]!, shiftCode: 'M' },
      { employeeId: 'n2', date: week[0]!, shiftCode: 'M' },
      { employeeId: 's1', date: week[0]!, shiftCode: 'M' },
    ];
    const v = checkRoster({
      from: week[0]!,
      to: week[0]!,
      entries,
      shifts,
      rules,
      requirements: [
        { shiftCode: 'M', category: 'NURSE', minStaff: 2 },
        { shiftCode: 'N', category: null, minStaff: 1 },
      ],
      people,
      onLeave: (id) => id === 'n2',
    });
    expect(v.map((x) => [x.rule, x.shiftCode, x.detail])).toEqual([
      ['COVERAGE', 'M', 'M: 1 of 2 NURSE staff.'],
      ['COVERAGE', 'N', 'N: 0 of 1 staff.'],
      ['ON_LEAVE', 'M', 'On approved leave on 2027-01-04.'],
    ]);
  });
});

describe('leave balance maths (TC-11)', () => {
  const CL = { accrual: 'MONTHLY' as const, annualHalfDays: 24 }; // 12 days a year
  const EL = { accrual: 'MONTHLY' as const, annualHalfDays: 60 }; // 30 days a year

  it('monthly accrual credits at the start of each month, from the joining month', () => {
    expect(accruedHalfDays(CL, 2027, '2027-01-01', '2020-04-01')).toBe(2);
    expect(accruedHalfDays(CL, 2027, '2027-03-15', '2020-04-01')).toBe(6);
    expect(accruedHalfDays(EL, 2027, '2027-03-15', '2020-04-01')).toBe(15); // 7.5 days
    expect(accruedHalfDays(EL, 2027, '2027-01-31', '2020-04-01')).toBe(5);
    expect(accruedHalfDays(CL, 2027, '2027-06-10', '2027-05-20')).toBe(4); // joined in May
    expect(accruedHalfDays(CL, 2026, '2027-06-10', '2020-01-01')).toBe(24); // a past year: all of it
    expect(accruedHalfDays(CL, 2028, '2027-06-10', '2020-01-01')).toBe(0); // the future: nothing
  });

  it('yearly accrual: the whole quota on 1 January, pro-rata in the joining year; NONE earns nothing', () => {
    const SL = { accrual: 'YEARLY' as const, annualHalfDays: 24 };
    expect(accruedHalfDays(SL, 2027, '2027-01-01', '2019-01-01')).toBe(24);
    expect(accruedHalfDays(SL, 2027, '2027-10-01', '2027-10-01')).toBe(6); // Oct-Dec
    expect(accruedHalfDays({ accrual: 'NONE', annualHalfDays: 0 }, 2027, '2027-10-01', '2019-01-01')).toBe(0);
  });

  it('request days: both ends counted, a half day is 1; available and carry-forward', () => {
    expect(requestHalfDays('2027-01-04', '2027-01-04', false)).toBe(2);
    expect(requestHalfDays('2027-01-04', '2027-01-06', false)).toBe(6);
    expect(requestHalfDays('2027-01-04', '2027-01-04', true)).toBe(1);
    const b = { opening: 4, adjusted: 2, accrued: 6, used: 3, pending: 4 };
    expect(availableHalfDays(b)).toBe(5);
    expect(carryForward(b, 6)).toBe(6); // 9 left, capped at 6
    expect(carryForward(b, 0)).toBe(0); // CL lapses
    expect(carryForward({ ...b, used: 20 }, 10)).toBe(0);
  });
});

describe('attendance from punches', () => {
  const rules = { graceMinutes: 10, halfDayMinutes: 240, overtimeAfterMinutes: 30 };
  const at = (hhmm: string) => Date.parse(`2027-01-04T${hhmm}:00+05:30`);
  const shift = { start: at('08:00'), end: at('14:00') };

  it('present, late beyond grace, early, overtime only past the threshold', () => {
    expect(dayAttendance({ shift, punches: [at('07:55'), at('14:05')], leave: null, rules })).toMatchObject({
      status: 'PRESENT',
      workedMinutes: 370,
      lateMinutes: 0,
      earlyMinutes: 0,
      overtimeMinutes: 0,
    });
    expect(dayAttendance({ shift, punches: [at('08:25'), at('13:40')], leave: null, rules })).toMatchObject({
      status: 'PRESENT',
      lateMinutes: 25,
      earlyMinutes: 20,
    });
    expect(
      dayAttendance({ shift, punches: [at('08:00'), at('11:00'), at('15:00')], leave: null, rules }),
    ).toMatchObject({ overtimeMinutes: 60, workedMinutes: 420 });
  });

  it('absent, missed punch, half day, leave, off-day work', () => {
    expect(dayAttendance({ shift, punches: [], leave: null, rules }).status).toBe('ABSENT');
    expect(dayAttendance({ shift, punches: [at('08:00')], leave: null, rules }).status).toBe('MISSED_PUNCH');
    expect(dayAttendance({ shift, punches: [at('08:00'), at('11:00')], leave: null, rules }).status).toBe(
      'HALF_DAY',
    );
    expect(dayAttendance({ shift, punches: [at('08:00'), at('14:00')], leave: 'FULL', rules }).status).toBe(
      'LEAVE',
    );
    expect(dayAttendance({ shift, punches: [], leave: 'HALF', rules }).status).toBe('HALF_DAY');
    expect(dayAttendance({ shift: null, punches: [], leave: null, rules }).status).toBe('OFF');
    expect(
      dayAttendance({ shift: null, punches: [at('09:00'), at('12:00')], leave: null, rules }),
    ).toMatchObject({
      status: 'PRESENT',
      overtimeMinutes: 180,
    });
  });
});

describe('helpers', () => {
  it('masks all but the last 4', () => {
    expect(maskTail('ABCDE1234F')).toBe('XXXXXX234F');
    expect(maskTail(null)).toBeNull();
  });

  it('parses a biometric CSV: header skipped, IST local times, bad lines reported', () => {
    const { rows, errors } = parsePunchCsv(
      'emp,time\nEMP/26-27/00001,2027-01-04 07:58\n"EMP/26-27/00002",2027-01-04T14:02:10+05:30\nX,nonsense\n\nY\n',
    );
    expect(rows).toEqual([
      { code: 'EMP/26-27/00001', at: '2027-01-04T02:28:00.000Z' },
      { code: 'EMP/26-27/00002', at: '2027-01-04T08:32:10.000Z' },
    ]);
    expect(errors).toEqual(['Line 4: "nonsense" is not a time.', 'Line 6: expected "employee code, time".']);
  });
});
