import { prisma } from '../../lib/prisma.js';
import { SUPER_ROLE } from './catalog.js';

// role code → permission codes, loaded from the database and kept for 60 s per instance (CLAUDE.md).
// A role change made by an admin therefore takes effect within a minute on every instance.
const TTL_MS = 60_000;
let cache: { at: number; map: Map<string, Set<string>> } | undefined;
let loading: Promise<Map<string, Set<string>>> | undefined;

async function load(): Promise<Map<string, Set<string>>> {
  const rows = await prisma.authRolePermission.findMany({ select: { roleCode: true, permissionCode: true } });
  const map = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = map.get(r.roleCode) ?? new Set<string>();
    set.add(r.permissionCode);
    map.set(r.roleCode, set);
  }
  cache = { at: Date.now(), map };
  return map;
}

async function rolePermissionMap(): Promise<Map<string, Set<string>>> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.map;
  loading ??= load().finally(() => {
    loading = undefined;
  });
  return loading;
}

/** Every permission the given roles grant. ADMIN gets the whole catalog. */
export async function permissionsForRoles(roles: readonly string[]): Promise<string[]> {
  if (roles.includes(SUPER_ROLE)) {
    const all = await prisma.authPermission.findMany({ select: { code: true }, orderBy: { code: 'asc' } });
    return all.map((p) => p.code);
  }
  const map = await rolePermissionMap();
  const out = new Set<string>();
  for (const role of roles) map.get(role)?.forEach((p) => out.add(p));
  return [...out].sort();
}

export async function hasPermission(roles: readonly string[], code: string): Promise<boolean> {
  if (roles.includes(SUPER_ROLE)) return true;
  const map = await rolePermissionMap();
  return roles.some((role) => map.get(role)?.has(code) ?? false);
}

/** Forget the cache (after an admin changes role permissions, and in tests). */
export function clearPermissionCache(): void {
  cache = undefined;
}
