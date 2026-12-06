import type { PrismaClient } from '../../generated/prisma/client.js';
import { hashPassword } from '../../lib/passwords.js';
import { DEFAULT_ROLE_PERMISSIONS, expandPermissions, PERMISSIONS, ROLES, SUPER_ROLE } from './catalog.js';

/**
 * Loads roles, the permission catalog and the default role mapping; safe to run again (it only adds what is
 * missing and updates names / descriptions). Optionally creates the first admin user, once.
 */
export async function seedAuth(
  prisma: PrismaClient,
  admin?: { username?: string | undefined; password?: string | undefined },
): Promise<{ adminCreated: boolean }> {
  for (const [code, name] of ROLES) {
    await prisma.authRole.upsert({ where: { code }, create: { code, name }, update: { name } });
  }
  for (const p of PERMISSIONS) {
    await prisma.authPermission.upsert({
      where: { code: p.code },
      create: p,
      update: { module: p.module, description: p.description },
    });
  }
  const mappings = Object.entries(DEFAULT_ROLE_PERMISSIONS).flatMap(([roleCode, patterns]) =>
    expandPermissions(patterns).map((permissionCode) => ({ roleCode, permissionCode })),
  );
  await prisma.authRolePermission.createMany({ data: mappings, skipDuplicates: true });

  let adminCreated = false;
  if (admin?.username && admin.password) {
    const username = admin.username.trim().toLowerCase();
    const existing = await prisma.authUser.findUnique({ where: { username } });
    if (!existing) {
      await prisma.authUser.create({
        data: {
          username,
          name: 'Administrator',
          passwordHash: await hashPassword(admin.password),
          roles: { create: { roleCode: SUPER_ROLE } },
        },
      });
      adminCreated = true;
    } else {
      await prisma.authUserRole.upsert({
        where: { userId_roleCode: { userId: existing.id, roleCode: SUPER_ROLE } },
        create: { userId: existing.id, roleCode: SUPER_ROLE },
        update: {},
      });
    }
  }
  return { adminCreated };
}
