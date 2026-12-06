import { describe, expect, it } from 'vitest';
import { isUuid, newId } from './ids.js';

describe('ids', () => {
  it('makes unique, time-ordered UUIDv7 values', () => {
    const ids = Array.from({ length: 1000 }, newId);
    expect(new Set(ids).size).toBe(1000);
    expect(ids.every(isUuid)).toBe(true);
    expect(ids[0]?.[14]).toBe('7'); // version nibble
    expect([...ids].sort()).toEqual(ids); // later ids sort after earlier ones
  });
});
