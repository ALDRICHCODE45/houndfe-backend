/**
 * Real-PostgreSQL proof of the account / role escalation guards (audit wave 1
 * D-1, D-2 and the re-verification): cross-branch takeover, self
 * deactivation, demote-then-takeover, peer reset, assigning a stronger role
 * (POST /admin/users, PATCH roleIds incl. self, membership create/update)
 * and cross-tenant role editing. Real CaslAbilityFactory abilities.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { PERMISSION_REGISTRY } from '../auth/authorization/domain/permission';
import type { AppAbility } from '../auth/authorization/domain/permission';
import { PrismaUserRepository } from '../auth/infrastructure/prisma-user.repository';
import { PrismaRoleRepository } from '../auth/authorization/infrastructure/prisma-role.repository';
import { PrismaPermissionRepository } from '../auth/authorization/infrastructure/prisma-permission.repository';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { PrismaTenantRepository } from '../tenants/infrastructure/prisma-tenant.repository';
import { PrismaTenantMembershipRepository } from '../tenants/infrastructure/prisma-tenant-membership.repository';
import { TenantsMembershipService } from '../tenants/tenants-membership.service';
import { AdminUserService } from './admin-user.service';
import { AdminRoleService } from './admin-role.service';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('admin account & role escalation guards (PostgreSQL)', () => {
  let db: PrismaClient;
  let prisma: PrismaService;
  let casl: CaslAbilityFactory;
  const ownedTenants: string[] = [];
  const ownedUsers: string[] = [];
  const ownedPermissions: string[] = [];

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[admin-security]');
    db = new PrismaClient();
    prisma = db as unknown as PrismaService;
    casl = new CaslAbilityFactory(prisma);
    for (const p of PERMISSION_REGISTRY) {
      const existing = await db.permission.findUnique({
        where: { subject_action: { subject: p.subject, action: p.action } },
      });
      if (!existing) {
        const created = await db.permission.create({
          data: {
            subject: p.subject,
            action: p.action,
            description: p.description,
          },
        });
        ownedPermissions.push(created.id);
      }
    }
  });

  afterAll(async () => {
    await db.tenant.deleteMany({ where: { id: { in: ownedTenants } } });
    await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
    await db.permission.deleteMany({ where: { id: { in: ownedPermissions } } });
    await db.$disconnect();
  });

  async function tenant() {
    const slug = `sec-${randomUUID()}`;
    const t = await new PrismaTenantRepository(prisma).create({
      name: slug,
      slug,
    });
    ownedTenants.push(t.id);
    return t.id;
  }

  async function roleId(tenantId: string, name: string) {
    return (await db.role.findFirstOrThrow({ where: { tenantId, name } })).id;
  }

  /** A custom role holding update:Role — stronger than the Manager. */
  async function ownerRole(tenantId: string) {
    const role = await db.role.create({
      data: { tenantId, name: `Dueño-${randomUUID()}` },
    });
    const perm = await db.permission.findUniqueOrThrow({
      where: { subject_action: { subject: 'Role', action: 'update' } },
    });
    await db.rolePermission.create({
      data: { roleId: role.id, permissionId: perm.id },
    });
    return role;
  }

  async function person(memberships: Array<[string, string]>) {
    const id = randomUUID();
    ownedUsers.push(id);
    await db.user.create({
      data: {
        id,
        name: 'Persona',
        email: `${id}@sec.invalid`,
        hashedPassword: await bcrypt.hash('Current123!', 4),
        hashedRefreshToken: 'refresh',
      },
    });
    for (const [tenantId, rid] of memberships) {
      await db.tenantMembership.create({
        data: { userId: id, tenantId, roleId: rid },
      });
    }
    return id;
  }

  async function manager(tenantId: string) {
    const id = await person([[tenantId, await roleId(tenantId, 'Manager')]]);
    const ability: AppAbility = await casl.createForUser(id, {
      tenantId,
      isSuperAdmin: false,
    });
    const actor: AuthenticatedUser = {
      userId: id,
      email: `${id}@sec.invalid`,
      tenantId,
      tenantSlug: 'x',
      isSuperAdmin: false,
    };
    const cls = { get: () => ({ userId: id, tenantId, isSuperAdmin: false }) };
    const tenantPrisma = {
      getClient: () => db,
    } as unknown as TenantPrismaService;
    const members = new TenantsMembershipService(
      new PrismaTenantMembershipRepository(prisma),
      cls as never,
      casl,
      tenantPrisma,
      prisma,
    );
    return {
      actor,
      ability,
      users: new AdminUserService(
        new PrismaUserRepository(prisma),
        {} as never,
        prisma,
        tenantPrisma,
        cls as never,
        members,
      ),
      roles: new AdminRoleService(
        new PrismaRoleRepository(prisma),
        new PrismaPermissionRepository(prisma),
        tenantPrisma,
        cls as never,
      ),
      members,
    };
  }

  const row = (id: string) => db.user.findUniqueOrThrow({ where: { id } });

  it('D-1 — a person who also works in another sucursal: password and DELETE are refused', async () => {
    const a = await tenant();
    const b = await tenant();
    const target = await person([
      [a, await roleId(a, 'Cashier')],
      [b, await roleId(b, 'Cashier')],
    ]);
    const m = await manager(a);
    await expect(
      m.users.update(
        target,
        { name: 'Persona', password: 'Nueva1234!' },
        m.actor,
        m.ability,
      ),
    ).rejects.toMatchObject({ message: 'ACCOUNT_MANAGED_ELSEWHERE' });
    await expect(
      m.users.deactivate(target, m.actor, m.ability),
    ).rejects.toMatchObject({ message: 'ACCOUNT_MANAGED_ELSEWHERE' });
    expect((await row(target)).isActive).toBe(true);
  });

  it('D-2 — DELETE yourself is 400 CANNOT_DEACTIVATE_SELF', async () => {
    const a = await tenant();
    const m = await manager(a);
    await expect(
      m.users.deactivate(m.actor.userId, m.actor, m.ability),
    ).rejects.toMatchObject({ status: 400, message: 'CANNOT_DEACTIVATE_SELF' });
    expect((await row(m.actor.userId)).isActive).toBe(true);
  });

  it('demote-then-takeover — a Manager cannot demote a peer Manager (roles untouched)', async () => {
    const a = await tenant();
    const peer = await person([[a, await roleId(a, 'Manager')]]);
    const m = await manager(a);
    await expect(
      m.users.update(
        peer,
        { name: 'Persona', roleIds: [await roleId(a, 'Cashier')] },
        m.actor,
        m.ability,
      ),
    ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
    const membership = await db.tenantMembership.findFirstOrThrow({
      where: { userId: peer, tenantId: a },
    });
    await expect(
      m.members.update(a, membership.id, {
        roleId: await roleId(a, 'Cashier'),
      }),
    ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
    await expect(m.members.remove(a, membership.id)).rejects.toMatchObject({
      message: 'INSUFFICIENT_RANK',
    });
    const roles = await db.tenantMembership.findMany({
      where: { userId: peer },
    });
    expect(roles.map((r) => r.roleId)).toEqual([await roleId(a, 'Manager')]);
  });

  it('peer reset — a Manager cannot set the password of a peer Manager; can for a Cashier', async () => {
    const a = await tenant();
    const peer = await person([[a, await roleId(a, 'Manager')]]);
    const cashier = await person([[a, await roleId(a, 'Cashier')]]);
    const m = await manager(a);
    await expect(
      m.users.update(
        peer,
        { name: 'Persona', password: 'Nueva1234!' },
        m.actor,
        m.ability,
      ),
    ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
    await m.users.update(
      cashier,
      { name: 'Persona', password: 'Nueva1234!' },
      m.actor,
      m.ability,
    );
    expect((await row(peer)).hashedRefreshToken).toBe('refresh');
    expect((await row(cashier)).hashedRefreshToken).toBeNull();
  });

  it('assign stronger role — POST /admin/users, PATCH roleIds (self) and membership create are 403', async () => {
    const a = await tenant();
    const owner = await ownerRole(a);
    const m = await manager(a);
    await expect(
      m.users.create(
        {
          email: `${randomUUID()}@sec.invalid`,
          password: 'Nueva1234!',
          name: 'Nuevo',
          roleId: owner.id,
        },
        m.ability,
      ),
    ).rejects.toMatchObject({ status: 403, message: 'INSUFFICIENT_RANK' });
    await expect(
      m.users.update(
        m.actor.userId,
        {
          name: 'Persona',
          roleIds: [await roleId(a, 'Manager'), owner.id],
        },
        m.actor,
        m.ability,
      ),
    ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
    const outsider = await person([]);
    await expect(
      m.members.create(a, { userId: outsider, roleId: owner.id }),
    ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
    const mine = await db.tenantMembership.findMany({
      where: { userId: m.actor.userId },
    });
    expect(mine.map((r) => r.roleId)).toEqual([await roleId(a, 'Manager')]);
  });

  it('cross-tenant role edit — other tenant / global roles are 404; granting a permission the Manager lacks is 403', async () => {
    const a = await tenant();
    const b = await tenant();
    const m = await manager(a);
    const foreign = await roleId(b, 'Cashier');
    await expect(m.roles.findOne(foreign)).rejects.toThrow('not found');
    await expect(
      m.roles.update(foreign, { name: 'Hack' }, m.ability),
    ).rejects.toThrow('not found');
    const global = await db.role.findFirst({ where: { tenantId: null } });
    if (global) {
      await expect(m.roles.findOne(global.id)).rejects.toThrow('not found');
    }
    const roleUpdate = await db.permission.findUniqueOrThrow({
      where: { subject_action: { subject: 'Role', action: 'update' } },
    });
    const cashier = await roleId(a, 'Cashier');
    await expect(
      m.roles.assignPermissions(
        cashier,
        { permissionIds: [roleUpdate.id] },
        m.ability,
      ),
    ).rejects.toMatchObject({ status: 403, message: 'INSUFFICIENT_RANK' });
    expect(
      await db.rolePermission.count({
        where: { roleId: cashier, permissionId: roleUpdate.id },
      }),
    ).toBe(0);
    expect(
      (await db.role.findUniqueOrThrow({ where: { id: foreign } })).name,
    ).toBe('Cashier');
  });

  it('L9 #1 role-editor demote — stripping or deleting a role held by a peer is 403; by a Cashier is allowed', async () => {
    const a = await tenant();
    const managerRole = await roleId(a, 'Manager');
    await person([[a, managerRole]]); // the peer
    const m = await manager(a);
    const before = await db.rolePermission.count({
      where: { roleId: managerRole },
    });
    const kept = await db.rolePermission.findMany({
      where: { roleId: managerRole },
      select: { permissionId: true },
    });
    await expect(
      m.roles.assignPermissions(
        managerRole,
        { permissionIds: kept.slice(1).map((r) => r.permissionId) },
        m.ability,
      ),
    ).rejects.toMatchObject({ status: 403, message: 'INSUFFICIENT_RANK' });
    expect(
      await db.rolePermission.count({ where: { roleId: managerRole } }),
    ).toBe(before);

    // A custom sub-role held by a peer Manager too: delete refused.
    const sub = await db.role.create({
      data: { tenantId: a, name: `Sub-${randomUUID()}` },
    });
    const peer2 = await person([
      [a, managerRole],
      [a, sub.id],
    ]);
    await expect(m.roles.delete(sub.id, m.ability)).rejects.toMatchObject({
      message: 'INSUFFICIENT_RANK',
    });
    expect(await db.role.count({ where: { id: sub.id } })).toBe(1);
    await db.tenantMembership.deleteMany({
      where: { userId: peer2, roleId: sub.id },
    });

    // Held only by a Cashier: the Manager may delete it.
    await person([
      [a, await roleId(a, 'Cashier')],
      [a, sub.id],
    ]);
    await m.roles.delete(sub.id, m.ability);
    expect(await db.role.count({ where: { id: sub.id } })).toBe(0);
  });

  it('L9 #2 orphan account — attaching an account with no memberships is 403 ACCOUNT_UNASSIGNED', async () => {
    const a = await tenant();
    const m = await manager(a);
    const orphan = await person([]);
    await expect(
      m.members.create(a, {
        userId: orphan,
        roleId: await roleId(a, 'Cashier'),
      }),
    ).rejects.toMatchObject({ status: 403, message: 'ACCOUNT_UNASSIGNED' });
    expect(await db.tenantMembership.count({ where: { userId: orphan } })).toBe(
      0,
    );
  });

  it('D6 multi-role members — roleIds create / replace / list / remove, every rule per role', async () => {
    const a = await tenant();
    const b = await tenant();
    const cashier = await roleId(a, 'Cashier');
    const driver = await roleId(a, 'Repartidor');
    const owner = await ownerRole(a);
    const m = await manager(a);
    const rolesOf = async (userId: string) =>
      (await db.tenantMembership.findMany({ where: { userId, tenantId: a } }))
        .map((r) => r.roleId)
        .sort();

    // Create: a person from another sucursal joins with two roles.
    const joiner = await person([[b, await roleId(b, 'Cashier')]]);
    await expect(
      m.members.create(a, { userId: joiner, roleIds: [cashier, owner.id] }),
    ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
    expect(await rolesOf(joiner)).toEqual([]);
    const created = await m.members.create(a, {
      userId: joiner,
      roleIds: [cashier, driver],
    });
    expect(await rolesOf(joiner)).toEqual([cashier, driver].sort());
    expect(created.roles.map((r) => r.id).sort()).toEqual(
      [cashier, driver].sort(),
    );
    expect(created.role).toEqual(created.roles[0]);
    await expect(
      m.members.create(a, { userId: joiner, roleIds: [cashier] }),
    ).rejects.toMatchObject({ status: 409 });

    // Update: a person only managed here; the role set is replaced.
    const local = await person([[a, cashier]]);
    const row = await db.tenantMembership.findFirstOrThrow({
      where: { userId: local, tenantId: a },
    });
    const grown = await m.members.update(a, row.id, {
      roleIds: [cashier, driver],
    });
    expect(await rolesOf(local)).toEqual([cashier, driver].sort());
    expect(grown.id).toBe(row.id);
    await expect(
      m.members.update(a, row.id, { roleIds: [driver, owner.id] }),
    ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
    await expect(
      m.members.update(a, row.id, {
        roleIds: [driver, await roleId(b, 'Cashier')],
      }),
    ).rejects.toMatchObject({ status: 400, message: 'ROLE_TENANT_MISMATCH' });
    expect(await rolesOf(local)).toEqual([cashier, driver].sort());
    const shrunk = await m.members.update(a, row.id, { roleIds: [driver] });
    expect(await rolesOf(local)).toEqual([driver]);
    expect(shrunk.roles).toEqual([{ id: driver, name: 'Repartidor' }]);

    // The joiner works in another sucursal too: their roles here are locked.
    const joinerRow = await db.tenantMembership.findFirstOrThrow({
      where: { userId: joiner, tenantId: a },
    });
    await expect(
      m.members.update(a, joinerRow.id, { roleIds: [driver] }),
    ).rejects.toMatchObject({ message: 'ACCOUNT_MANAGED_ELSEWHERE' });

    // List: each person once, with every role. The cashier row was dropped,
    // so the member is now addressed by the id the last response returned.
    await expect(
      m.members.update(a, row.id, { roleIds: [cashier] }),
    ).rejects.toMatchObject({ status: 404 });
    await m.members.update(a, shrunk.id, { roleIds: [cashier, driver] });
    const list = await m.members.findByTenantDetailed(a);
    const mine = list.filter((x) => x.userId === local);
    expect(mine).toHaveLength(1);
    expect(mine[0].roles.map((r) => r.id).sort()).toEqual(
      [cashier, driver].sort(),
    );
    expect(mine[0].user.id).toBe(local);

    // Remove: every role row of the person here goes.
    await m.members.remove(a, mine[0].id);
    expect(await rolesOf(local)).toEqual([]);
  });

  it('L9 #3 eligible users — tenant admins only get an exact email match', async () => {
    const a = await tenant();
    const b = await tenant();
    const elsewhere = await person([[b, await roleId(b, 'Cashier')]]);
    const m = await manager(a);
    const partial = await m.members.findEligibleUsers(a, {
      search: 'sec.invalid',
    });
    expect(partial.data).toEqual([]);
    const exact = await m.members.findEligibleUsers(a, {
      search: `${elsewhere}@SEC.INVALID`,
    });
    expect(exact.data.map((u) => u.id)).toEqual([elsewhere]);
  });
});
