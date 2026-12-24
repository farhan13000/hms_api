import { describe, expect, it } from 'vitest';
import {
  aldreteTotal,
  antibioticProblem,
  checkAnswers,
  countMismatches,
  otBlocks,
  overlaps,
  pacuProblem,
  PREOP_ITEMS,
  preopProblems,
  readiness,
  scanMatches,
  stageItems,
  timeOrderProblem,
  WHO_ITEMS,
  type Answer,
} from './rules.js';

const allTicked = (keys: readonly { key: string }[]) =>
  Object.fromEntries(keys.map((k) => [k.key, true])) as Record<string, Answer>;
const at = (hhmm: string) => new Date(`2026-12-24T${hhmm}:00+05:30`);

describe('WHO checklist items', () => {
  it('passes when every item is ticked and refuses N/A where not allowed, gaps and unknown keys', () => {
    const defs = WHO_ITEMS.SIGN_IN;
    expect(checkAnswers(defs, allTicked(defs))).toEqual([]);
    const answers = { ...allTicked(defs), siteMarked: 'NA', pulseOximeterOn: 'NA', extra: true } as Record<
      string,
      Answer
    >;
    delete answers.allergyReviewed;
    expect(checkAnswers(defs, answers)).toEqual([
      { key: 'pulseOximeterOn', message: 'Cannot be marked N/A' },
      { key: 'allergyReviewed', message: 'Must be ticked' },
      { key: 'extra', message: 'Unknown item' },
    ]);
  });

  it("adds the hospital's own items after the WHO ones, never twice", () => {
    const items = stageItems('TIME_OUT', {
      TIME_OUT: [
        { key: 'implantAvailable', label: 'Implant in the OT', allowNa: true },
        { key: 'teamIntroduced', label: 'dup', allowNa: true },
      ],
    });
    expect(items.map((i) => i.key).slice(-2)).toEqual(['imagingDisplayed', 'implantAvailable']);
    expect(items.filter((i) => i.key === 'teamIntroduced')).toHaveLength(1);
  });

  it('wants the antibiotic within the window before the time-out', () => {
    expect(antibioticProblem(at('07:52'), at('08:30'), 60)).toBeNull();
    expect(antibioticProblem(at('07:00'), at('08:30'), 60)).toMatch(/more than 60 min/);
    expect(antibioticProblem(at('09:00'), at('08:30'), 60)).toMatch(/future/);
    expect(antibioticProblem(null, at('08:30'), 60)).toMatch(/required/);
  });
});

describe('pre-op readiness', () => {
  const sided = { side: 'L', anaesthesiaType: 'GA' };
  it('needs every item, the NPO time, a site mark on a sided operation and the anaesthesia consent under GA', () => {
    expect(preopProblems(allTicked(PREOP_ITEMS), at('00:00'), sided)).toEqual([]);
    const keys = preopProblems(
      { ...allTicked(PREOP_ITEMS), siteMarked: 'NA', anaesthesiaConsent: 'NA' },
      null,
      sided,
    ).map((p) => p.key);
    expect(keys).toEqual(['npoSince', 'siteMarked', 'anaesthesiaConsent']);
    expect(
      preopProblems({ ...allTicked(PREOP_ITEMS), siteMarked: 'NA', anaesthesiaConsent: 'NA' }, at('00:00'), {
        side: 'NA',
        anaesthesiaType: 'LA',
      }),
    ).toEqual([]);
  });

  it('is ready only with a fit, valid PAC and a complete pre-op checklist', () => {
    expect(readiness({ fitness: 'FIT', validTill: '2026-12-30' }, true, '2026-12-24')).toEqual({
      ready: true,
      missing: [],
    });
    expect(readiness(null, false, '2026-12-24').missing).toEqual([
      'PAC not done',
      'Pre-op checklist incomplete',
    ]);
    expect(readiness({ fitness: 'UNFIT', validTill: '2026-12-30' }, true, '2026-12-24').ready).toBe(false);
    expect(
      readiness({ fitness: 'FIT_WITH_RISK', validTill: '2026-12-23' }, true, '2026-12-24').missing,
    ).toEqual(['PAC expired on 2026-12-23']);
  });
});

describe('schedule, times and charges', () => {
  it('treats back-to-back slots as free and any overlap as a conflict', () => {
    expect(overlaps(at('08:00'), at('09:00'), at('09:00'), at('10:00'))).toBe(false);
    expect(overlaps(at('08:00'), at('09:30'), at('09:00'), at('10:00'))).toBe(true);
    expect(overlaps(at('08:00'), at('12:00'), at('09:00'), at('10:00'))).toBe(true);
  });

  it('keeps the case times in order', () => {
    expect(
      timeOrderProblem('INCISION', at('08:30'), { IN_OT: at('08:00'), INDUCTION: at('08:10') }),
    ).toBeNull();
    expect(timeOrderProblem('INCISION', at('08:05'), { INDUCTION: at('08:10') })).toMatch(/before INDUCTION/);
    expect(timeOrderProblem('IN_OT', at('09:00'), { CLOSURE: at('08:50') })).toMatch(/after CLOSURE/);
  });

  it('charges OT time per started block, at least one', () => {
    expect(otBlocks(at('08:00'), at('09:00'), 30)).toBe(2);
    expect(otBlocks(at('08:00'), at('09:01'), 30)).toBe(3);
    expect(otBlocks(at('08:00'), at('08:00'), 30)).toBe(1);
  });
});

describe('counts, recovery and identity', () => {
  it('flags a closing count that is missing or does not match start + added', () => {
    expect(
      countMismatches([
        { kind: 'SWAB', item: 'Raytec', startQty: 10, addedQty: 5, finalQty: 15 },
        { kind: 'NEEDLE', item: 'Suture needle', startQty: 4, addedQty: 0, finalQty: 3 },
        { kind: 'INSTRUMENT', item: 'Set GS-04', startQty: 1, addedQty: 0, finalQty: null },
      ]),
    ).toEqual([
      { kind: 'NEEDLE', item: 'Suture needle', expected: 4, final: 3 },
      { kind: 'INSTRUMENT', item: 'Set GS-04', expected: 1, final: null },
    ]);
  });

  it('lets a patient leave recovery at Aldrete >= 9 with pain controlled', () => {
    const a = { activity: 2, respiration: 2, circulation: 2, consciousness: 2, saturation: 1 };
    expect(aldreteTotal(a)).toBe(9);
    expect(pacuProblem({ aldreteTotal: 9, pain: 3 }, 9, 4)).toBeNull();
    expect(pacuProblem({ aldreteTotal: 8, pain: 3 }, 9, 4)).toMatch(/below 9/);
    expect(pacuProblem({ aldreteTotal: 10, pain: 6 }, 9, 4)).toMatch(/above 4/);
    expect(pacuProblem(null, 9, 4)).toMatch(/No recovery score/);
  });

  it('matches a wristband scan on the UHID or the IP number', () => {
    expect(scanMatches(' uh-26-000123 ', 'UH-26-000123', 'IP/26-27/000045')).toBe(true);
    expect(scanMatches('IP/26-27/000045', 'UH-26-000123', 'IP/26-27/000045')).toBe(true);
    expect(scanMatches('UH-26-000124', 'UH-26-000123', 'IP/26-27/000045')).toBe(false);
    expect(scanMatches('', 'UH-26-000123', 'IP/26-27/000045')).toBe(false);
  });
});
