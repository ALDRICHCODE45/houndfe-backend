/**
 * move-user-customer / T5 (S8; doc 80 §5) — real PostgreSQL proof of
 * «Crear usuario con sucursal»:
 *
 *   GET /admin/users/create-options (§5.1) — active sucursales where the
 *     caller has create:TenantMembership, each with its roles and `grantable`,
 *     the current one first with `isCurrent: true`.
 *   POST /admin/users with `memberships: [{ tenantId, roleIds[] }]` (§5.2) —
 *     user + every membership in ONE transaction; per-sucursal errors carry
 *     `tenantId`; the legacy `roleId` keeps working; both forms → 400.
 *
 * World: Ana is Manager in Centro (session) and Norte, Cashier in Sur (no
 * create:TenantMembership there), Manager in Cerrada (inactive) and not a
 * member of Oeste. Norte has «Dueño», a role stronger than the Manager.
 * Real CaslAbilityFactory abilities, real membership service checks.
 */
import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { PERMISSION_REGISTRY } from '../auth/authorization/domain/permission';
import type { AppAbility } from '../auth/authorization/domain/permission';
import { PrismaUserRepository } from '../auth/infrastructure/prisma-user.repository';
import { PrismaTenantRepository } from '../tenants/infrastructure/prisma-tenant.repository';
import { PrismaTenantMembershipRepository } from '../tenants/infrastructure/prisma-tenant-membership.repository';
import { TenantsMembershipService } from '../tenants/tenants-membership.service';
import { AdminUserService } from './admin-user.service';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb(
  'POST /admin/users in sucursales + create-options (PostgreSQL)',
  () => {
    let db: PrismaClient;
    let prisma: PrismaService;
    let casl: CaslAbilityFactory;
    const ownedTenants: string[] = [];
    const ownedUsers: string[] = [];
    const ownedPermissions: string[] = [];
    const createdEmails: string[] = [];

    beforeAll(async () => {
      normalizeTestDatabaseUrl(
        process.env.DATABASE_URL,
        '[admin-create-users]',
      );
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
      await db.user.deleteMany({ where: { email: { in: createdEmails } } });
      await db.tenant.deleteMany({ where: { id: { in: ownedTenants } } });
      await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
      await db.permission.deleteMany({
        where: { id: { in: ownedPermissions } },
      });
      await db.$disconnect();
    });

    async function tenant(name: string, isActive = true) {
      const slug = `cu-${randomUUID()}`;
      const t = await new PrismaTenantRepository(prisma).create({
        name: `${name} ${slug}`,
        slug,
      });
      ownedTenants.push(t.id);
      if (!isActive) {
        await db.tenant.update({ where: { id: t.id }, data: { isActive } });
      }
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
      return role.id;
    }

    async function person(memberships: Array<[string, string]>) {
      const id = randomUUID();
      ownedUsers.push(id);
      await db.user.create({
        data: {
          id,
          name: 'Persona',
          email: `${id}@cu.invalid`,
          hashedPassword: await bcrypt.hash('Current123!', 4),
        },
      });
      for (const [tenantId, rid] of memberships) {
        await db.tenantMembership.create({
          data: { userId: id, tenantId, roleId: rid },
        });
      }
      return id;
    }

    function services(ctx: {
      userId: string;
      tenantId: string | null;
      isSuperAdmin: boolean;
    }) {
      const cls = { get: () => ctx };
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
      const users = new AdminUserService(
        new PrismaUserRepository(prisma),
        {} as never,
        prisma,
        tenantPrisma,
        cls as never,
        members,
      );
      return { users, members };
    }

    async function world() {
      const centro = await tenant('Centro');
      const norte = await tenant('Norte');
      const sur = await tenant('Sur');
      const cerrada = await tenant('Cerrada', false);
      const oeste = await tenant('Oeste');
      const dueno = await ownerRole(norte);
      const ana = await person([
        [centro, await roleId(centro, 'Manager')],
        [norte, await roleId(norte, 'Manager')],
        [sur, await roleId(sur, 'Cashier')],
        [cerrada, await roleId(cerrada, 'Manager')],
      ]);
      const ability: AppAbility = await casl.createForUser(ana, {
        tenantId: centro,
        isSuperAdmin: false,
      });
      const s = services({
        userId: ana,
        tenantId: centro,
        isSuperAdmin: false,
      });
      return { centro, norte, sur, cerrada, oeste, dueno, ana, ability, ...s };
    }

    function newEmail() {
      const email = `${randomUUID()}@cu.invalid`;
      createdEmails.push(email);
      return email;
    }

    const body = (extra: object) => ({
      email: newEmail(),
      password: 'Nueva1234!',
      name: 'Nueva Persona',
      ...extra,
    });

    async function errorOf(promise: Promise<unknown>): Promise<HttpException> {
      const outcome = await promise.then(
        () => null,
        (error: unknown) => error,
      );
      if (!(outcome instanceof HttpException)) {
        throw new Error(`expected an HttpException, got ${String(outcome)}`);
      }
      return outcome;
    }

    async function expectRejected(
      promise: Promise<unknown>,
      status: number,
      code: string,
      tenantId?: string,
    ) {
      const error = await errorOf(promise);
      expect(error.getStatus()).toBe(status);
      expect(error.message).toBe(code);
      // Per-sucursal errors: { statusCode, error, code, message, tenantId }.
      if (tenantId) {
        expect(error.getResponse()).toEqual({
          statusCode: status,
          error: code,
          code,
          message: code,
          tenantId,
        });
      }
    }

    /** Nothing was written for that email: no user, no membership. */
    async function expectNothingFor(email: string) {
      expect(await db.user.count({ where: { email } })).toBe(0);
      expect(
        await db.tenantMembership.count({ where: { user: { email } } }),
      ).toBe(0);
    }

    async function membershipsOf(email: string) {
      const rows = await db.tenantMembership.findMany({
        where: { user: { email } },
        select: { tenantId: true, roleId: true },
      });
      return rows.map((r) => `${r.tenantId}:${r.roleId}`).sort();
    }

    describe('GET /admin/users/create-options (§5.1)', () => {
      it('lists the active sucursales with create:TenantMembership, current first, roles with grantable', async () => {
        const w = await world();
        const { branches } = await w.users.createOptions();

        expect(branches.map((b) => b.tenantId)).toEqual([w.centro, w.norte]);
        expect(branches.map((b) => b.isCurrent)).toEqual([true, false]);
        expect(branches[0].name).toMatch(/^Centro /);

        const norteRoles = Object.fromEntries(
          branches[1].roles.map((r) => [r.id, r.grantable]),
        );
        expect(norteRoles[w.dueno]).toBe(false);
        expect(norteRoles[await roleId(w.norte, 'Manager')]).toBe(true);
        expect(norteRoles[await roleId(w.norte, 'Cashier')]).toBe(true);
        // Only roles of that sucursal, each with id, name and grantable.
        const norteIds = (
          await db.role.findMany({ where: { tenantId: w.norte } })
        ).map((r) => r.id);
        expect(branches[1].roles.map((r) => r.id).sort()).toEqual(
          [...norteIds].sort(),
        );
        const first = branches[1].roles[0];
        expect(Object.keys(first).sort()).toEqual(['grantable', 'id', 'name']);
        expect(typeof first.name).toBe('string');
        expect(typeof first.grantable).toBe('boolean');
      });

      it('super admin (no sucursal): every active sucursal, every role grantable, none current', async () => {
        const w = await world();
        const root = await person([]);
        const { users } = services({
          userId: root,
          tenantId: null,
          isSuperAdmin: true,
        });
        const { branches } = await users.createOptions();
        const ids = branches.map((b) => b.tenantId);
        for (const t of [w.centro, w.norte, w.sur, w.oeste]) {
          expect(ids).toContain(t);
        }
        expect(ids).not.toContain(w.cerrada);
        expect(branches.every((b) => !b.isCurrent)).toBe(true);
        const norte = branches.find((b) => b.tenantId === w.norte)!;
        expect(norte.roles.every((r) => r.grantable)).toBe(true);
      });
    });

    describe('POST /admin/users memberships[] (§5.2)', () => {
      it('creates the user and every membership of several sucursales', async () => {
        const w = await world();
        const centroCashier = await roleId(w.centro, 'Cashier');
        const norteCashier = await roleId(w.norte, 'Cashier');
        const norteDriver = await roleId(w.norte, 'Repartidor');
        const dto = body({
          memberships: [
            { tenantId: w.centro, roleIds: [centroCashier] },
            { tenantId: w.norte, roleIds: [norteCashier, norteDriver] },
          ],
        });
        const created = await w.users.create(dto, w.ability);
        expect(created).toMatchObject({ email: dto.email, name: dto.name });
        expect(await membershipsOf(dto.email)).toEqual(
          [
            `${w.centro}:${centroCashier}`,
            `${w.norte}:${norteCashier}`,
            `${w.norte}:${norteDriver}`,
          ].sort(),
        );
      });

      it('400 INVALID_TENANT_ROLE_SET when roleId and memberships come together; nothing written', async () => {
        const w = await world();
        const cashier = await roleId(w.centro, 'Cashier');
        const dto = body({
          roleId: cashier,
          memberships: [{ tenantId: w.centro, roleIds: [cashier] }],
        });
        await expectRejected(
          w.users.create(dto, w.ability),
          400,
          'INVALID_TENANT_ROLE_SET',
        );
        await expectNothingFor(dto.email);
      });

      it('400 INVALID_TENANT_ROLE_SET for a repeated sucursal; nothing written', async () => {
        const w = await world();
        const dto = body({
          memberships: [
            {
              tenantId: w.centro,
              roleIds: [await roleId(w.centro, 'Cashier')],
            },
            {
              tenantId: w.centro,
              roleIds: [await roleId(w.centro, 'Vendedor')],
            },
          ],
        });
        await expectRejected(
          w.users.create(dto, w.ability),
          400,
          'INVALID_TENANT_ROLE_SET',
        );
        await expectNothingFor(dto.email);
      });

      it('400 INVALID_TENANT_ROLE_SET for empty memberships or an entry without roles; nothing written', async () => {
        const w = await world();
        for (const memberships of [[], [{ tenantId: w.centro, roleIds: [] }]]) {
          const dto = body({ memberships });
          await expectRejected(
            w.users.create(dto, w.ability),
            400,
            'INVALID_TENANT_ROLE_SET',
          );
          await expectNothingFor(dto.email);
        }
      });

      it('403 TENANT_ACCESS_DENIED with tenantId for a sucursal where the caller is not a member, or an inactive one; nothing written', async () => {
        const w = await world();
        for (const target of [w.oeste, w.cerrada]) {
          const centroCashier = await roleId(w.centro, 'Cashier');
          const dto = body({
            memberships: [
              { tenantId: w.centro, roleIds: [centroCashier] },
              { tenantId: target, roleIds: [await roleId(target, 'Cashier')] },
            ],
          });
          await expectRejected(
            w.users.create(dto, w.ability),
            403,
            'TENANT_ACCESS_DENIED',
            target,
          );
          await expectNothingFor(dto.email);
        }
      });

      it('403 INSUFFICIENT_PERMISSIONS_IN_TARGET_TENANT with tenantId without create:TenantMembership there; nothing written', async () => {
        const w = await world();
        const dto = body({
          memberships: [
            {
              tenantId: w.centro,
              roleIds: [await roleId(w.centro, 'Cashier')],
            },
            { tenantId: w.sur, roleIds: [await roleId(w.sur, 'Cashier')] },
          ],
        });
        await expectRejected(
          w.users.create(dto, w.ability),
          403,
          'INSUFFICIENT_PERMISSIONS_IN_TARGET_TENANT',
          w.sur,
        );
        await expectNothingFor(dto.email);
      });

      it('400 ROLE_TENANT_MISMATCH with tenantId for a role of another sucursal; nothing written', async () => {
        const w = await world();
        const dto = body({
          memberships: [
            {
              tenantId: w.centro,
              roleIds: [await roleId(w.centro, 'Cashier')],
            },
            {
              tenantId: w.norte,
              roleIds: [await roleId(w.centro, 'Vendedor')],
            },
          ],
        });
        await expectRejected(
          w.users.create(dto, w.ability),
          400,
          'ROLE_TENANT_MISMATCH',
          w.norte,
        );
        await expectNothingFor(dto.email);
      });

      it('403 ROLE_NOT_GRANTABLE with tenantId for a stronger role; the user and the first sucursal roll back (one transaction)', async () => {
        const w = await world();
        const dto = body({
          memberships: [
            {
              tenantId: w.centro,
              roleIds: [await roleId(w.centro, 'Cashier')],
            },
            { tenantId: w.norte, roleIds: [w.dueno] },
          ],
        });
        await expectRejected(
          w.users.create(dto, w.ability),
          403,
          'ROLE_NOT_GRANTABLE',
          w.norte,
        );
        await expectNothingFor(dto.email);
      });

      it('409 EMAIL_ALREADY_EXISTS as today; nothing attached to the existing account', async () => {
        const w = await world();
        const existing = await person([
          [w.oeste, await roleId(w.oeste, 'Cashier')],
        ]);
        await expectRejected(
          w.users.create(
            body({
              email: `${existing}@cu.invalid`,
              memberships: [
                {
                  tenantId: w.centro,
                  roleIds: [await roleId(w.centro, 'Cashier')],
                },
              ],
            }),
            w.ability,
          ),
          409,
          'EMAIL_ALREADY_EXISTS',
        );
        expect(
          await db.tenantMembership.count({
            where: { userId: existing, tenantId: w.centro },
          }),
        ).toBe(0);
      });

      it('super admin without a sucursal creates the user in any active sucursal', async () => {
        const w = await world();
        const root = await person([]);
        const { users } = services({
          userId: root,
          tenantId: null,
          isSuperAdmin: true,
        });
        const ability = await casl.createForUser(root, {
          tenantId: null,
          isSuperAdmin: true,
        });
        const dto = body({
          memberships: [
            { tenantId: w.oeste, roleIds: [await roleId(w.oeste, 'Manager')] },
            { tenantId: w.norte, roleIds: [w.dueno] },
          ],
        });
        await users.create(dto, ability);
        expect(await membershipsOf(dto.email)).toEqual(
          [
            `${w.oeste}:${await roleId(w.oeste, 'Manager')}`,
            `${w.norte}:${w.dueno}`,
          ].sort(),
        );
      });
    });

    describe('existing behavior still holds', () => {
      it('legacy roleId creates the user in the session sucursal', async () => {
        const w = await world();
        const cashier = await roleId(w.centro, 'Cashier');
        const dto = body({ roleId: cashier });
        const created = await w.users.create(dto, w.ability);
        expect(created).toMatchObject({ email: dto.email });
        expect(await membershipsOf(dto.email)).toEqual([
          `${w.centro}:${cashier}`,
        ]);
      });

      it('legacy roleId keeps its errors: foreign role 400 INVALID_TENANT_ROLE_SET, stronger role 403 INSUFFICIENT_RANK; nothing written', async () => {
        const w = await world();
        // Legacy errors keep today's plain Nest body ({ message: CODE }).
        const foreign = body({ roleId: await roleId(w.norte, 'Cashier') });
        const mismatch = await errorOf(w.users.create(foreign, w.ability));
        expect(mismatch.getStatus()).toBe(400);
        expect(mismatch.message).toBe('INVALID_TENANT_ROLE_SET');
        await expectNothingFor(foreign.email);

        const stronger = await ownerRole(w.centro);
        const dto = body({ roleId: stronger });
        const error = await errorOf(w.users.create(dto, w.ability));
        expect(error.getStatus()).toBe(403);
        expect(error.message).toBe('INSUFFICIENT_RANK');
        await expectNothingFor(dto.email);
      });

      it('super admin without a sucursal: legacy roleId creates the account only (no membership), as today', async () => {
        const w = await world();
        const root = await person([]);
        const { users } = services({
          userId: root,
          tenantId: null,
          isSuperAdmin: true,
        });
        const ability = await casl.createForUser(root, {
          tenantId: null,
          isSuperAdmin: true,
        });
        const dto = body({ roleId: await roleId(w.centro, 'Cashier') });
        await users.create(dto, ability);
        expect(await db.user.count({ where: { email: dto.email } })).toBe(1);
        expect(await membershipsOf(dto.email)).toEqual([]);
      });

      it('POST /admin/tenants/:tenantId/members still adds an existing person', async () => {
        const w = await world();
        const joiner = await person([
          [w.norte, await roleId(w.norte, 'Cashier')],
        ]);
        const cashier = await roleId(w.centro, 'Cashier');
        const member = await w.members.create(w.centro, {
          userId: joiner,
          roleIds: [cashier],
        });
        expect(member).toMatchObject({ userId: joiner, tenantId: w.centro });
        await expect(
          w.members.create(w.centro, { userId: joiner, roleIds: [cashier] }),
        ).rejects.toMatchObject({
          status: 409,
          message: 'TENANT_MEMBERSHIP_EXISTS',
        });
      });
    });
  },
);
