import { describe, expect, it } from 'vitest';
import {
  amountInWords,
  formatRupees,
  numberToIndianWords,
  parseRupees,
  percentage,
  splitEvenly,
  sum,
  toPaise,
} from './money.js';

describe('money: sum and integer guard', () => {
  it('adds paise', () => {
    expect(sum([100, 250, -50])).toBe(300);
    expect(sum([])).toBe(0);
  });
  it('refuses floats and unsafe numbers', () => {
    expect(() => sum([10.5])).toThrow(RangeError);
    expect(() => sum([Number.MAX_SAFE_INTEGER, 1])).toThrow(RangeError);
    expect(() => percentage(Number.NaN, 5)).toThrow(RangeError);
  });
  it('converts DB BigInt safely', () => {
    expect(toPaise(123456n)).toBe(123456);
    expect(() => toPaise(2n ** 60n)).toThrow(RangeError);
  });
});

describe('money: percentage rounds half up, once, to whole paise', () => {
  it.each([
    [10_000, 18, 1800], // 18% of ₹100
    [1_005, 5, 50], // 50.25 → 50
    [1_010, 5, 51], // 50.5 → 51 (half up)
    [1_030, 5, 52], // 51.5 → 52
    [999, 12, 120], // 119.88 → 120
    [10_000, 2.5, 250],
    [33_333, 12.25, 4083], // 4083.29 → 4083
    [1, 50, 1], // 0.5 → 1
    [0, 18, 0],
    [-1_010, 5, -51], // refunds: half away from zero
  ])('%i paise × %s%% = %i', (amount, rate, expected) => {
    expect(percentage(amount, rate)).toBe(expected);
  });
  it('stays exact for very large amounts', () => {
    expect(percentage(9_000_000_000_000, 18)).toBe(1_620_000_000_000);
  });
  it('refuses rates with more than 2 decimals', () => {
    expect(() => percentage(1000, 12.345)).toThrow(RangeError);
  });
});

describe('money: splitEvenly', () => {
  it('splits so parts add up exactly', () => {
    expect(splitEvenly(100, 3)).toEqual([34, 33, 33]);
    expect(splitEvenly(-100, 3)).toEqual([-34, -33, -33]);
    expect(sum(splitEvenly(1001, 7))).toBe(1001);
  });
});

describe('money: rupee strings', () => {
  it.each([
    [12_345_650, '₹1,23,456.50'],
    [100, '₹1.00'],
    [5, '₹0.05'],
    [0, '₹0.00'],
    [-123_400, '-₹1,234.00'],
    [1_000_000_000, '₹1,00,00,000.00'],
  ])('%i → %s', (paise, text) => {
    expect(formatRupees(paise)).toBe(text);
  });
  it('uses "Rs." for PDF fonts without ₹', () => {
    expect(formatRupees(12_345_650, { symbol: 'Rs.' })).toBe('Rs. 1,23,456.50');
  });
  it('parses typed amounts', () => {
    expect(parseRupees('1,234.5')).toBe(123_450);
    expect(parseRupees('₹ 99')).toBe(9_900);
    expect(parseRupees('0.75')).toBe(75);
    expect(parseRupees('-10')).toBe(-1000);
    expect(() => parseRupees('1.234')).toThrow(RangeError);
    expect(() => parseRupees('abc')).toThrow(RangeError);
  });
});

describe('money: amount in words (Indian system)', () => {
  it('spells lakh and crore', () => {
    expect(numberToIndianWords(12_345_678)).toBe(
      'One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight',
    );
    expect(numberToIndianWords(100_000)).toBe('One Lakh');
    expect(numberToIndianWords(1_000_000_000)).toBe('One Hundred Crore');
    expect(numberToIndianWords(101)).toBe('One Hundred One');
    expect(numberToIndianWords(0)).toBe('Zero');
  });
  it.each([
    [12_345_650, 'One Lakh Twenty Three Thousand Four Hundred Fifty Six Rupees and Fifty Paise Only'],
    [100, 'One Rupee Only'],
    [101, 'One Rupee and One Paisa Only'],
    [75, 'Seventy Five Paise Only'],
    [0, 'Zero Rupees Only'],
    [-50_000, 'Minus Five Hundred Rupees Only'],
  ])('%i paise → %s', (paise, words) => {
    expect(amountInWords(paise)).toBe(words);
  });
});
