import { describe, expect, it } from 'vitest';
import {
  ageFlags,
  creditMinutes,
  feeFor,
  onLeave,
  queueBase,
  queueOrder,
  sessionOfSlot,
  slotStarts,
  tokenDay,
  tokenLabel,
  type Session,
} from './rules.js';

const session = (o: Partial<Session> = {}): Session => ({
  id: 's1',
  kind: 'WEEKLY',
  startMinute: 600, // 10:00
  endMinute: 660, // 11:00
  slotMinutes: 15,
  maxPatients: 4,
  room: 'R4',
  ...o,
});

describe('opd rules: slots', () => {
  it('cuts a session into slots that fit completely', () => {
    expect(slotStarts(session())).toEqual([600, 615, 630, 645]);
    expect(slotStarts(session({ endMinute: 670 }))).toEqual([600, 615, 630, 645]); // 11:00-11:10 is too short
  });

  it('blocks slots that overlap a leave; a leave without times blocks the day', () => {
    const leaves = [{ startMinute: 620, endMinute: 640 }];
    expect([600, 615, 630, 645].map((m) => onLeave(m, 15, leaves))).toEqual([false, true, true, false]);
    expect(onLeave(600, 15, [{ startMinute: null, endMinute: null }])).toBe(true);
    expect(onLeave(600, 15, [])).toBe(false);
  });

  it('finds the session of a slot time only on the slot grid', () => {
    const s = [session(), session({ id: 's2', startMinute: 960, endMinute: 1020, slotMinutes: 10 })];
    expect(sessionOfSlot(s, 615)?.id).toBe('s1');
    expect(sessionOfSlot(s, 970)?.id).toBe('s2');
    expect(sessionOfSlot(s, 610)).toBeUndefined(); // between slots
    expect(sessionOfSlot(s, 660)).toBeUndefined(); // the session's end
  });
});

describe('opd rules: token day and label', () => {
  it('starts a new token day at the reset time (IST)', () => {
    const at0530 = new Date('2027-01-05T00:00:00Z'); // 05:30 IST on the 5th
    expect(tokenDay(at0530, '00:00')).toBe('2027-01-05');
    expect(tokenDay(at0530, '06:00')).toBe('2027-01-04');
    expect(tokenDay(new Date('2027-01-05T00:30:00Z'), '06:00')).toBe('2027-01-05'); // 06:00 IST
  });

  it('formats tokens from the setting', () => {
    expect(tokenLabel(7, { prefix: 'T', padding: 3 })).toBe('T-007');
    expect(tokenLabel(1234, { prefix: 'T', padding: 3 })).toBe('T-1234');
    expect(tokenLabel(7, { prefix: '', padding: 2 })).toBe('07');
  });
});

describe('opd rules: fee', () => {
  const doctor = { consultationFee: 50_000, followUpFee: 20_000, followUpDays: 7 };

  it('charges the follow-up fee within the follow-up days after a full-fee visit, and says why', () => {
    const fee = feeFor(doctor, { id: 'v1', visitDate: '2027-01-03', followUpUsed: false }, '2027-01-10');
    expect(fee).toEqual({
      feeKind: 'FOLLOW_UP',
      feePaise: 20_000,
      followUpOfVisitId: 'v1',
      feeReason: 'Follow-up of the visit on 03-01-2027 (within 7 days)',
    });
  });

  it('charges the full fee after the window, or with no earlier visit', () => {
    expect(
      feeFor(doctor, { id: 'v1', visitDate: '2027-01-03', followUpUsed: false }, '2027-01-11'),
    ).toMatchObject({
      feeKind: 'FULL',
      feePaise: 50_000,
      followUpOfVisitId: null,
    });
    expect(feeFor(doctor, null, '2027-01-11')).toMatchObject({
      feeKind: 'FULL',
      feeReason: 'Consultation fee',
    });
  });

  it('gives one follow-up per full-fee visit (spec BR-10)', () => {
    expect(
      feeFor(doctor, { id: 'v1', visitDate: '2027-01-03', followUpUsed: true }, '2027-01-05'),
    ).toMatchObject({
      feeKind: 'FULL',
      feePaise: 50_000,
      feeReason: 'Consultation fee: the follow-up after the visit on 03-01-2027 was already used',
    });
  });
});

describe('opd rules: queue', () => {
  const t = (hhmm: string) => new Date(`2027-01-05T${hhmm}:00+05:30`);
  const item = (tokenNo: number, at: string, credit = 0) => ({
    tokenNo,
    baseAt: t(at),
    creditMinutes: credit,
  });
  const tokens = (items: { tokenNo: number }[]) => items.map((i) => i.tokenNo);

  it('sets flags from age and takes the largest credit', () => {
    expect(ageFlags(60)).toEqual(['SENIOR']);
    expect(ageFlags(4)).toEqual(['CHILD']);
    expect(ageFlags(30)).toEqual([]);
    expect(ageFlags(null)).toEqual([]);
    expect(creditMinutes(['SENIOR', 'EMERGENCY'], { priority: 15, emergency: 20 })).toBe(20);
    expect(creditMinutes([], { priority: 15, emergency: 20 })).toBe(0);
  });

  it('queues an appointment by slot time unless later than the grace (spec BR-06)', () => {
    const slot = t('10:00');
    expect(queueBase(t('09:00'), slot, 15)).toEqual(slot); // early: still the slot time
    expect(queueBase(t('10:15'), slot, 15)).toEqual(slot); // within grace
    expect(queueBase(t('10:16'), slot, 15)).toEqual(t('10:16')); // late: like a walk-in
    expect(queueBase(t('10:16'), null, 15)).toEqual(t('10:16')); // walk-in
  });

  it('orders by base time, token number on a tie', () => {
    expect(tokens(queueOrder([item(3, '10:10'), item(1, '10:00'), item(2, '10:00')]))).toEqual([1, 2, 3]);
  });

  it('moves a priority patient ahead by the credit', () => {
    const q = [item(1, '10:00'), item(2, '10:05'), item(3, '10:10'), item(4, '10:12', 15)];
    // token 4: 10:12 − 15 min = 09:57, before everyone
    expect(tokens(queueOrder(q))).toEqual([4, 1, 2, 3]);
  });

  it('never moves anyone more than 5 places ahead (spec BR-07)', () => {
    const q = [...Array.from({ length: 8 }, (_, i) => item(i + 1, `10:0${i}`)), item(9, '10:09', 60)];
    // without the cap token 9 (09:09) would be first; it stands 9th, so it may reach the 4th place at best
    expect(tokens(queueOrder(q))).toEqual([1, 2, 3, 9, 4, 5, 6, 7, 8]);
  });
});
