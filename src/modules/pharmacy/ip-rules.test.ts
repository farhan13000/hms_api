import { describe, expect, it } from 'vitest';
import { istInstant } from '../../lib/time.js';
import {
  byWaiting,
  cartFillQty,
  cartFillWindow,
  defaultUnitsPerDose,
  lastCutoff,
  needsWitness,
  parShortfall,
  rateFromMrp,
  statClock,
  usableForCourse,
} from './ip-rules.js';

describe('inpatient pharmacy rules', () => {
  it('units per dose: counted units take the dose (rounded up), others one unit', () => {
    expect(defaultUnitsPerDose(2, 'tab')).toBe(2);
    expect(defaultUnitsPerDose(0.5, 'Tablet')).toBe(1);
    expect(defaultUnitsPerDose(1.5, 'cap')).toBe(2);
    expect(defaultUnitsPerDose(1, 'vial')).toBe(1);
    expect(defaultUnitsPerDose(500, 'mg')).toBe(1);
    expect(defaultUnitsPerDose(10, 'units')).toBe(1);
    expect(defaultUnitsPerDose(500, 'tab')).toBe(100);
  });

  it('a batch must stay in date past the course end + buffer (or today + buffer with no end)', () => {
    expect(usableForCourse('2027-01-20', '2027-01-04', '2027-01-10', 7)).toBe(true);
    expect(usableForCourse('2027-01-17', '2027-01-04', '2027-01-10', 7)).toBe(false);
    expect(usableForCourse('2027-01-18', '2027-01-04', '2027-01-10', 7)).toBe(true);
    expect(usableForCourse('2027-01-12', '2027-01-04', null, 7)).toBe(true);
    expect(usableForCourse('2027-01-11', '2027-01-04', null, 7)).toBe(false);
    // a course that already ended counts from today
    expect(usableForCourse('2027-01-12', '2027-01-04', '2026-12-30', 7)).toBe(true);
  });

  it('STAT clock: minutes waiting, escalation at 20, late after 30', () => {
    const at = new Date('2027-01-04T10:00:00Z');
    const limits = { escalate: 20, target: 30 };
    expect(statClock(at, new Date('2027-01-04T10:19:59Z'), limits)).toEqual({
      waitingMinutes: 19,
      escalate: false,
      overTarget: false,
    });
    expect(statClock(at, new Date('2027-01-04T10:20:00Z'), limits).escalate).toBe(true);
    expect(statClock(at, new Date('2027-01-04T10:30:00Z'), limits).overTarget).toBe(false);
    expect(statClock(at, new Date('2027-01-04T10:31:00Z'), limits).overTarget).toBe(true);
    expect(statClock(at, new Date('2027-01-04T09:00:00Z'), limits).waitingMinutes).toBe(0);
  });

  it('worklist order: longest waiting first, ties by order no.', () => {
    const rows = [
      { orderNo: 'ORD-3', orderedAt: new Date('2027-01-04T10:05:00Z') },
      { orderNo: 'ORD-2', orderedAt: new Date('2027-01-04T10:00:00Z') },
      { orderNo: 'ORD-1', orderedAt: new Date('2027-01-04T10:00:00Z') },
    ];
    expect(byWaiting(rows).map((r) => r.orderNo)).toEqual(['ORD-1', 'ORD-2', 'ORD-3']);
  });

  it('cart fill window: 24 hours from the day’s cut-off (IST); the last cut-off before now', () => {
    const w = cartFillWindow('2027-01-04', '16:00');
    expect(w.from).toEqual(istInstant('2027-01-04', 16 * 60));
    expect(w.to.getTime() - w.from.getTime()).toBe(24 * 3_600_000);
    expect(lastCutoff(istInstant('2027-01-04', 17 * 60), '16:00')).toEqual(istInstant('2027-01-04', 16 * 60));
    expect(lastCutoff(istInstant('2027-01-04', 15 * 60), '16:00')).toEqual(istInstant('2027-01-03', 16 * 60));
  });

  it('cart fill quantity: doses in the window minus what is still on the ward, never below 0', () => {
    expect(cartFillQty({ dosesInWindow: 3, unitsPerDose: 2, received: 0, givenDoses: 0, returned: 0 })).toBe(
      6,
    );
    // 10 received, 3 doses x 2 given, 1 returned: 3 left on the ward
    expect(cartFillQty({ dosesInWindow: 3, unitsPerDose: 2, received: 10, givenDoses: 3, returned: 1 })).toBe(
      3,
    );
    expect(cartFillQty({ dosesInWindow: 2, unitsPerDose: 1, received: 10, givenDoses: 0, returned: 0 })).toBe(
      0,
    );
    // more given than received (floor stock used): nothing is "left", the full need goes
    expect(cartFillQty({ dosesInWindow: 2, unitsPerDose: 1, received: 1, givenDoses: 4, returned: 0 })).toBe(
      2,
    );
  });

  it('charge rate: MRP with GST worked back, half up to the paisa', () => {
    expect(rateFromMrp(11_200, 1200)).toBe(10_000);
    expect(rateFromMrp(10_500, 500)).toBe(10_000);
    expect(rateFromMrp(1_000, 0)).toBe(1_000);
    // 100 / 1.12 = 89.2857 → 89
    expect(rateFromMrp(100, 1200)).toBe(89);
    // 56 / 1.12 = 50 exactly; 57 / 1.12 = 50.89 → 51
    expect(rateFromMrp(57, 1200)).toBe(51);
  });

  it('par shortfall: what tops each item up, only the short ones', () => {
    const onHand = new Map([
      ['a', 3],
      ['b', 10],
    ]);
    expect(
      parShortfall(
        [
          { itemId: 'a', parQty: 10 },
          { itemId: 'b', parQty: 10 },
          { itemId: 'c', parQty: 5 },
        ],
        onHand,
      ),
    ).toEqual([
      { itemId: 'a', parQty: 10, onHand: 3, qty: 7 },
      { itemId: 'c', parQty: 5, onHand: 0, qty: 5 },
    ]);
  });

  it('Schedule X and NDPS need a witness; H1 does not', () => {
    expect(needsWitness('X')).toBe(true);
    expect(needsWitness('NDPS')).toBe(true);
    expect(needsWitness('H1')).toBe(false);
    expect(needsWitness('NONE')).toBe(false);
  });
});
