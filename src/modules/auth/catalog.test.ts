import { describe, expect, it } from 'vitest';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS, ROLES, SUPER_ROLE, expandPermissions } from './catalog.js';

describe('auth catalog', () => {
  it('has the 24 roles from CLAUDE.md, ADMIN among them', () => {
    const codes = ROLES.map(([code]) => code);
    expect(codes).toHaveLength(24);
    expect(new Set(codes).size).toBe(24);
    expect(codes).toContain(SUPER_ROLE);
  });

  it('has unique permission codes shaped module.action', () => {
    const codes = PERMISSIONS.map((p) => p.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const p of PERMISSIONS) {
      expect(p.code).toMatch(/^[a-z]+(\.[a-z_]+)+$/);
      expect(p.code.startsWith(`${p.module}.`)).toBe(true);
    }
  });

  it('maps every non-admin role, and every mapping uses real permissions', () => {
    const roles = ROLES.map(([code]) => code).filter((c) => c !== SUPER_ROLE);
    expect(Object.keys(DEFAULT_ROLE_PERMISSIONS).sort()).toEqual([...roles].sort());
    for (const patterns of Object.values(DEFAULT_ROLE_PERMISSIONS)) {
      expect(expandPermissions(patterns).length).toBeGreaterThan(0);
    }
  });

  it('expands module.* and rejects unknown codes', () => {
    expect(expandPermissions(['billing.*'])).toContain('billing.refund');
    expect(() => expandPermissions(['billing.refnud'])).toThrow(/unknown permission/);
    expect(() => expandPermissions(['nothing.*'])).toThrow(/no permissions match/);
  });
});
