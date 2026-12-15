/**
 * move-user-customer / T6 (doc 80 §7.2, owner 2026-12-15: «Sí: puede quien
 * tenga permiso en todas») — PostgreSQL: PATCH / DELETE of a member who also
 * works in another sucursal count only the sucursales where the editor lacks
 * `update:TenantMembership`. INSUFFICIENT_RANK is unchanged; a person only in
 * this sucursal keeps today's behaviour.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { PERMISSION_REGISTRY } from '../auth/authorization/domain/permission';
import { PrismaTenantRepository } from './infrastructure/prisma-tenant.repository';
import { PrismaTenantMembershipRepository } from './infrastructure/prisma-tenant-membership.repository';
import { TenantsMembershipService } from './tenants-membership.service';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb(
  'membership PATCH / DELETE — ACCOUNT_MANAGED_ELSEWHERE §7.2 (PostgreSQL)',
  () => {
    let db: PrismaClient;
    let tenants: PrismaTenantRepository;
    const ownedTenants: string[] = [];
    const ownedUsers: string[] = [];
    const ownedPermissions: string[] = [];

    beforeAll(async () => {
      normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[members-elsewhere]');
      db = new PrismaClient();
      tenants = new PrismaTenantRepository(db as unknown as PrismaService);
      for (const p of PERMISSION_REGISTRY) {
        const existing = await db.permission.findUnique({
          where: { subject_action: { subject: p.subject, action: p.action } },
        });
        if (!existing) {
          const created = await db.permission.create({
            data: { subject: p.subject, action: p.action },
          });
          ownedPermissions.push(created.id);
        }
      }
    });

    afterAll(async () => {
      await db.tenant.deleteMany({ where: { id: { in: ownedTenants } } });
      await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
      await db.permission.deleteMany({
        where: { id: { in: ownedPermissions } },
      });
      await db.$disconnect();
    });

    async function branch() {
      const slug = `elsewhere-${randomUUID()}`;
      const tenant = await tenants.create({ name: slug, slug });
      ownedTenants.push(tenant.id);
      return tenant.id;
    }

    async function person(roles: Array<[string, string]>) {
      const id = randomUUID();
      ownedUsers.push(id);
      await db.user.create({
        data: {
          id,
          name: 'Persona',
          email: `${id}@elsewhere.invalid`,
          hashedPassword: await bcrypt.hash('Current123!', 4),
        },
      });
      for (const [tenantId, roleName] of roles) {
        const role = await db.role.findFirstOrThrow({
          where: { tenantId, name: roleName },
        });
        await db.tenantMembership.create({
          data: { userId: id, tenantId, roleId: role.id },
        });
      }
      return id;
    }

    function serviceAs(actorId: string) {
      const prisma = db as unknown as PrismaService;
      const cls = {
        get: () => ({ userId: actorId, isSuperAdmin: false }),
      };
      return new TenantsMembershipService(
        new PrismaTenantMembershipRepository(prisma),
        cls as never,
        new CaslAbilityFactory(prisma),
        {} as TenantPrismaService,
        prisma,
      );
    }

    const membershipOf = async (userId: string, tenantId: string) =>
      (
        await db.tenantMembership.findFirstOrThrow({
          where: { userId, tenantId },
        })
      ).id;

    const rolesOf = async (userId: string, tenantId: string) =>
      (
        await db.tenantMembership.findMany({
          where: { userId, tenantId },
          include: { role: true },
        })
      )
        .map((m) => m.role.name)
        .sort();

    it('PATCH and DELETE are allowed when the editor is Manager in every branch of the person', async () => {
      const a = await branch();
      const b = await branch();
      const editor = await person([
        [a, 'Manager'],
        [b, 'Manager'],
      ]);
      const target = await person([
        [a, 'Cashier'],
        [b, 'Cashier'],
      ]);
      const vendedor = await db.role.findFirstOrThrow({
        where: { tenantId: a, name: 'Vendedor' },
      });
      const service = serviceAs(editor);
      await service.update(a, await membershipOf(target, a), {
        roleIds: [vendedor.id],
      });
      expect(await rolesOf(target, a)).toEqual(['Vendedor']);
      await service.remove(a, await membershipOf(target, a));
      expect(await rolesOf(target, a)).toEqual([]);
      expect(await rolesOf(target, b)).toEqual(['Cashier']);
    });

    it('PATCH and DELETE are still 403 ACCOUNT_MANAGED_ELSEWHERE when the editor lacks update:TenantMembership in one branch', async () => {
      const a = await branch();
      const b = await branch();
      const c = await branch();
      // Manager in B, but only Cashier in C (no update:TenantMembership).
      const editor = await person([
        [a, 'Manager'],
        [b, 'Manager'],
        [c, 'Cashier'],
      ]);
      const target = await person([
        [a, 'Cashier'],
        [b, 'Cashier'],
        [c, 'Cashier'],
      ]);
      const service = serviceAs(editor);
      const id = await membershipOf(target, a);
      await expect(
        service.update(a, id, { roleIds: [(await vendedorOf(a)).id] }),
      ).rejects.toMatchObject({
        status: 403,
        message: 'ACCOUNT_MANAGED_ELSEWHERE',
      });
      await expect(service.remove(a, id)).rejects.toMatchObject({
        message: 'ACCOUNT_MANAGED_ELSEWHERE',
      });
      expect(await rolesOf(target, a)).toEqual(['Cashier']);
    });

    it('a branch where the editor is not a member still counts (403)', async () => {
      const a = await branch();
      const b = await branch();
      const editor = await person([[a, 'Manager']]);
      const target = await person([
        [a, 'Cashier'],
        [b, 'Cashier'],
      ]);
      await expect(
        serviceAs(editor).remove(a, await membershipOf(target, a)),
      ).rejects.toMatchObject({ message: 'ACCOUNT_MANAGED_ELSEWHERE' });
    });

    it('regression — a person only in this branch: PATCH / DELETE as today; a peer is INSUFFICIENT_RANK', async () => {
      const a = await branch();
      const b = await branch();
      const editor = await person([
        [a, 'Manager'],
        [b, 'Manager'],
      ]);
      const target = await person([[a, 'Cashier']]);
      const service = serviceAs(editor);
      await service.update(a, await membershipOf(target, a), {
        roleIds: [(await vendedorOf(a)).id],
      });
      expect(await rolesOf(target, a)).toEqual(['Vendedor']);
      // A peer Manager in both branches: rank still refuses.
      const peer = await person([
        [a, 'Manager'],
        [b, 'Manager'],
      ]);
      await expect(
        service.remove(a, await membershipOf(peer, a)),
      ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
      await service.remove(a, await membershipOf(target, a));
      expect(await rolesOf(target, a)).toEqual([]);
    });

    const vendedorOf = (tenantId: string) =>
      db.role.findFirstOrThrow({ where: { tenantId, name: 'Vendedor' } });
  },
);
