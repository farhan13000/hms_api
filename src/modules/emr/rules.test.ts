import { describe, expect, it } from 'vitest';
import {
  allergyWarnings,
  bmi,
  courseUnits,
  duplicateWarnings,
  frequencyWords,
  outOfRange,
  parseFrequency,
  type RxLineForCheck,
} from './rules.js';

describe('parseFrequency (1-0-1 notation)', () => {
  it('reads morning-noon-night counts and the daily total', () => {
    expect(parseFrequency('1-0-1')).toEqual({ text: '1-0-1', slots: [1, 0, 1], perDay: 2, prn: false });
    expect(parseFrequency(' 1 - 1 - 1 ')).toMatchObject({ text: '1-1-1', perDay: 3 });
    expect(parseFrequency('0-0-1')).toMatchObject({ slots: [0, 0, 1], perDay: 1 });
    expect(parseFrequency('2-0-2')).toMatchObject({ perDay: 4 });
    expect(parseFrequency('1-1-1-1')).toMatchObject({ slots: [1, 1, 1, 1], perDay: 4 });
  });

  it('reads half doses', () => {
    expect(parseFrequency('½-0-½')).toMatchObject({ text: '½-0-½', perDay: 1 });
    expect(parseFrequency('1/2-0-1/2')).toMatchObject({ text: '½-0-½', perDay: 1 });
    expect(parseFrequency('0.5-0-1')).toMatchObject({ text: '½-0-1', perDay: 1.5 });
    expect(parseFrequency('1½-0-0')).toMatchObject({ text: '1½-0-0', perDay: 1.5 });
  });

  it('turns abbreviations into the notation, and knows SOS / STAT', () => {
    expect(parseFrequency('od')?.text).toBe('1-0-0');
    expect(parseFrequency('BD')?.text).toBe('1-0-1');
    expect(parseFrequency('TDS')?.text).toBe('1-1-1');
    expect(parseFrequency('QID')?.text).toBe('1-1-1-1');
    expect(parseFrequency('HS')?.text).toBe('0-0-1');
    expect(parseFrequency('sos')).toEqual({ text: 'SOS', slots: null, perDay: null, prn: true });
    expect(parseFrequency('PRN')?.text).toBe('SOS');
    expect(parseFrequency('STAT')).toEqual({ text: 'STAT', slots: null, perDay: null, prn: false });
  });

  it('refuses what it cannot read', () => {
    for (const bad of ['', '1-0', '1-0-1-1-1', 'x-0-1', '0-0-0', '1--1', 'twice', '25-0-0', '1,0,1']) {
      expect(parseFrequency(bad), bad).toBeNull();
    }
  });

  it('works out the course and the printed words', () => {
    const f = parseFrequency('1-0-1')!;
    expect(courseUnits(f, 5)).toBe(10);
    expect(courseUnits(parseFrequency('½-0-½')!, 3)).toBe(3);
    expect(courseUnits(parseFrequency('½-0-0')!, 3)).toBe(2);
    expect(courseUnits(parseFrequency('SOS')!, 5)).toBeNull();
    expect(courseUnits(f, null)).toBeNull();
    expect(frequencyWords(f, 'en')).toBe('1 morning, 1 night');
    expect(frequencyWords(f, 'hi')).toBe('सुबह 1, रात 1');
    expect(frequencyWords(parseFrequency('1-1-1-1')!, 'hi')).toBe('सुबह 1, दोपहर 1, शाम 1, रात 1');
    expect(frequencyWords(parseFrequency('SOS')!, 'hi')).toBe('ज़रूरत पड़ने पर');
  });
});

describe('vitals', () => {
  it('works out BMI with one decimal', () => {
    expect(bmi(70, 170)).toBe(24.2);
    expect(bmi(70, null)).toBeNull();
    expect(bmi(null, 170)).toBeNull();
  });

  it('lists values outside the usual range', () => {
    expect(outOfRange({ temperatureF: 98.6, pulse: 80, spo2: 98 })).toEqual([]);
    expect(outOfRange({ temperatureF: 111, spo2: 40 }).map((e) => e.path)).toEqual(['temperatureF', 'spo2']);
  });
});

describe('prescription warnings', () => {
  const line = (
    lineNo: number,
    drugName: string,
    genericName: string | null = null,
    stockItemId: string | null = null,
  ) => ({ lineNo, drugName, genericName, stockItemId }) satisfies RxLineForCheck;
  const classes = { penicillin: ['penicillin', 'amoxicillin', 'ampicillin'], sulfa: ['sulfamethoxazole'] };

  it('warns when a drug matches an allergy alert, directly or through its group', () => {
    const lines = [
      line(1, 'Augmentin 625', 'Amoxicillin + Clavulanic acid'),
      line(2, 'Paracetamol 650'),
      line(3, 'Septran DS', 'Sulfamethoxazole + Trimethoprim'),
    ];
    const w = allergyWarnings(lines, ['Allergy: Penicillin (anaphylaxis)', 'Hearing impaired'], classes);
    expect(w).toEqual([
      {
        type: 'ALLERGY',
        lineNos: [1],
        message: 'Augmentin 625 (penicillin group): patient alert "Allergy: Penicillin (anaphylaxis)"',
        alertText: 'Allergy: Penicillin (anaphylaxis)',
      },
    ]);
    const direct = allergyWarnings([line(1, 'Brufen 400', 'Ibuprofen')], ['Allergic to ibuprofen'], classes);
    expect(direct).toHaveLength(1);
    expect(direct[0]!.message).toBe('Brufen 400: patient alert "Allergic to ibuprofen"');
  });

  it('ignores alerts that are not about allergies, and short or generic words', () => {
    expect(allergyWarnings([line(1, 'Penicillin V')], ['Penicillin trial patient'], classes)).toEqual([]);
    expect(allergyWarnings([line(1, 'Drug tablet')], ['Drug allergy: severe rash'], classes)).toEqual([]);
  });

  it('warns on the same item or the same generic twice', () => {
    const w = duplicateWarnings([
      line(1, 'Pan 40', 'Pantoprazole', 'i1'),
      line(2, 'Pantocid 40', 'pantoprazole ', 'i2'),
      line(3, 'Dolo 650', null, 'i3'),
      line(4, 'Dolo 650', null, 'i3'),
      line(5, 'ORS'),
    ]);
    expect(w.map((x) => x.lineNos)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(w[0]!.message).toBe('Pantoprazole is on 2 lines (1, 2)');
  });
});
