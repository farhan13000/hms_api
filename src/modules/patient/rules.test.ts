import { describe, expect, it } from 'vitest';
import {
  POSSIBLE_MATCH,
  scoreCandidate,
  STRONG_MATCH,
  type CandidateSignals,
  type MatchInput,
} from './duplicates.js';
import {
  ageFromDob,
  estimatedDob,
  hasValidCheckDigit,
  luhnDigit,
  maskMobile,
  NAME_PATTERN,
  normaliseMobile,
  titleCase,
  UHID_PATTERN,
  withCheckDigit,
} from './rules.js';

// 10-12-2026 10:00 IST
const NOW = new Date('2026-12-10T04:30:00Z');

describe('UHID check digit (Luhn)', () => {
  it('matches the textbook Luhn example', () => {
    expect(luhnDigit('7992739871')).toBe(3);
  });

  it('appends a digit that validates, ignoring letters and separators', () => {
    const uhid = withCheckDigit('UHID/2026-27/000123');
    expect(uhid).toMatch(/^UHID\/2026-27\/000123-\d$/);
    expect(hasValidCheckDigit(uhid)).toBe(true);
    expect(UHID_PATTERN.test(uhid)).toBe(true);
  });

  it('catches a single wrong digit and a swap of neighbouring digits', () => {
    const uhid = withCheckDigit('UHID/2026-27/000123');
    expect(hasValidCheckDigit(uhid.replace('000123', '000124'))).toBe(false);
    expect(hasValidCheckDigit(uhid.replace('000123', '000213'))).toBe(false);
    expect(hasValidCheckDigit('UHID/2026-27/000123')).toBe(false);
  });
});

describe('names', () => {
  it('trims, collapses spaces and title-cases', () => {
    expect(titleCase('  ramesh   KUMAR ')).toBe('Ramesh Kumar');
    expect(titleCase("d'souza")).toBe("D'Souza");
    expect(titleCase('s.k. rao')).toBe('S.K. Rao');
  });

  it('allows letters (any script), spaces, dots and apostrophes only', () => {
    expect(NAME_PATTERN.test("Ramesh O'Neil Jr.")).toBe(true);
    expect(NAME_PATTERN.test('रमेश')).toBe(true);
    expect(NAME_PATTERN.test('Ramesh2')).toBe(false);
    expect(NAME_PATTERN.test('.Ramesh')).toBe(false);
  });
});

describe('mobile', () => {
  it('normalises Indian numbers to 10 digits starting 6-9', () => {
    expect(normaliseMobile('98765 43212')).toBe('9876543212');
    expect(normaliseMobile('+91 98765-43212')).toBe('9876543212');
    expect(normaliseMobile('919876543212')).toBe('9876543212');
    expect(normaliseMobile('09876543212')).toBe('9876543212');
  });

  it('refuses numbers that are not Indian mobiles', () => {
    expect(normaliseMobile('5876543212')).toBeNull();
    expect(normaliseMobile('987654321')).toBeNull();
    expect(normaliseMobile('98765432123')).toBeNull();
  });

  it('masks all but the first and last two digits', () => {
    expect(maskMobile('9876543212')).toBe('98xxxxxx12');
  });
});

describe('date of birth and age (IST)', () => {
  it('estimates 1 July for an age (spec TC-05: age 52 in 2026 → 01-07-1974)', () => {
    expect(estimatedDob(52, NOW)).toBe('1974-07-01');
  });

  it('counts completed years in IST', () => {
    expect(ageFromDob('1974-12-10', NOW)).toBe(52);
    expect(ageFromDob('1974-12-11', NOW)).toBe(51);
    // 31-12-2026 20:00 UTC is already 01-01-2027 in IST
    expect(ageFromDob('2000-01-01', new Date('2026-12-31T20:00:00Z'))).toBe(27);
  });
});

describe('duplicate score', () => {
  const input: MatchInput = {
    gender: 'M',
    dob: '1974-03-14',
    dobEstimated: false,
    mobile: '9876543212',
    pincode: '284002',
  };
  const same: CandidateSignals = { ...input, nameSimilarity: 1, relativeSimilarity: 1 };

  it('same name, father, mobile and DOB is a strong match (spec TC-03)', () => {
    const { score, matched } = scoreCandidate(input, { ...same, pincode: null });
    expect(score).toBe(90);
    expect(score).toBeGreaterThanOrEqual(STRONG_MATCH);
    expect(matched).toEqual(['name', 'dob', 'relativeName', 'mobile', 'gender']);
  });

  it('a family member on the same mobile is no warning (spec TC-04)', () => {
    const { score } = scoreCandidate(input, {
      ...same,
      gender: 'F',
      dob: '1979-05-02',
      nameSimilarity: 0.1,
      relativeSimilarity: 0.2,
    });
    expect(score).toBeLessThan(POSSIBLE_MATCH);
  });

  it('caps the score at 50 when the gender differs', () => {
    expect(scoreCandidate(input, { ...same, gender: 'F' }).score).toBe(50);
  });

  it('an estimated DOB only counts as a birth-year match', () => {
    const { score, matched } = scoreCandidate(
      { ...input, dob: '1974-07-01', dobEstimated: true },
      { ...same, pincode: null },
    );
    expect(matched).toContain('dobYear');
    expect(score).toBe(78);
  });
});
