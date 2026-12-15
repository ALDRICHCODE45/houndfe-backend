/**
 * ADMIN-SISTEMA-02 + D1/D2/D5 (PostgreSQL) — a sucursal created through the
 * repository is born with the four default system roles, and members of
 * those roles get exactly the decided abilities (real CaslAbilityFactory).
 * ADMIN-SISTEMA-01 — creating a user with an existing email is a 409 and
 * leaves the existing person's roles untouched.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { PERMISSION_REGISTRY } from '../auth/authorization/domain/permission';
import { DEFAULT_TENANT_ROLES } from '../auth/authorization/domain/default-roles';
import { PrismaTenantRepository } from './infrastructure/prisma-tenant.repository';
import { AdminUserService } from '../admin/admin-user.service';
import { PrismaUserRepository } from '../auth/infrastructure/prisma-user.repository';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('default tenant roles (PostgreSQL)', () => {
  let db: PrismaClient;
  let repo: PrismaTenantRepository;
  let casl: CaslAbilityFactory;
  const ownedTenants: string[] = [];
  const ownedUsers: string[] = [];
  const ownedPermissions: string[] = [];

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[tenant-roles]');
    db = new PrismaClient();
    const prisma = db as unknown as PrismaService;
    repo = new PrismaTenantRepository(prisma);
    casl = new CaslAbilityFactory(prisma);
    // The boot PermissionSeeder may not have run against the test DB.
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

  async function newTenant() {
    const slug = `roles-${randomUUID()}`;
    const tenant = await repo.create({ name: slug, slug });
    ownedTenants.push(tenant.id);
    return tenant;
  }

  async function member(tenantId: string, roleName: string) {
    const id = randomUUID();
    ownedUsers.push(id);
    await db.user.create({
      data: {
        id,
        name: roleName,
        email: `${id}@roles.invalid`,
        hashedPassword: await bcrypt.hash('Current123!', 4),
      },
    });
    const role = await db.role.findFirstOrThrow({
      where: { tenantId, name: roleName },
    });
    await db.tenantMembership.create({
      data: { userId: id, tenantId, roleId: role.id },
    });
    return casl.createForUser(id, { tenantId, isSuperAdmin: false });
  }

  it('a new sucursal has the four default roles, all system', async () => {
    const tenant = await newTenant();
    const roles = await db.role.findMany({
      where: { tenantId: tenant.id },
      include: { _count: { select: { permissions: true } } },
      orderBy: { name: 'asc' },
    });
    expect(roles.map((r) => r.name).sort()).toEqual(
      DEFAULT_TENANT_ROLES.map((r) => r.name).sort(),
    );
    for (const role of roles) {
      expect(role.isSystem).toBe(true);
      const def = DEFAULT_TENANT_ROLES.find((d) => d.name === role.name)!;
      expect(role._count.permissions).toBe(def.grants.length);
    }
  });

  it('D1/D5 — Manager: Resumen, Usuarios, abrir caja, guías, comprobantes, comentarios', async () => {
    const tenant = await newTenant();
    const ability = await member(tenant.id, 'Manager');
    expect(ability.can('read', 'Analytics')).toBe(true);
    expect(ability.can('create', 'User')).toBe(true);
    expect(ability.can('create', 'CashSession')).toBe(true);
    expect(ability.can('create', 'Shipment')).toBe(true);
    expect(ability.can('update', 'ReceiptEvidence')).toBe(true);
    expect(ability.can('create', 'SaleComment')).toBe(true);
    expect(ability.can('read', 'Order')).toBe(false);
  });

  it('D5 — Cashier comments and sells but cannot cancel (delete:Sale)', async () => {
    const tenant = await newTenant();
    const ability = await member(tenant.id, 'Cashier');
    expect(ability.can('create', 'SaleComment')).toBe(true);
    expect(ability.can('update', 'Sale')).toBe(true);
    expect(ability.can('delete', 'Sale')).toBe(false);
  });

  it('D2 — Vendedor can sell (create + update Sale), no cash', async () => {
    const tenant = await newTenant();
    const ability = await member(tenant.id, 'Vendedor');
    expect(ability.can('create', 'Sale')).toBe(true);
    expect(ability.can('update', 'Sale')).toBe(true);
    expect(ability.can('create', 'CashSession')).toBe(false);
  });

  it('ADMIN-SISTEMA-01 — an existing email is 409 and the person keeps only their roles', async () => {
    const tenant = await newTenant();
    const existingId = randomUUID();
    ownedUsers.push(existingId);
    const email = `${existingId}@roles.invalid`;
    await db.user.create({
      data: {
        id: existingId,
        name: 'Existente',
        email,
        hashedPassword: await bcrypt.hash('Current123!', 4),
      },
    });
    const cashier = await db.role.findFirstOrThrow({
      where: { tenantId: tenant.id, name: 'Cashier' },
    });
    const seller = await db.role.findFirstOrThrow({
      where: { tenantId: tenant.id, name: 'Vendedor' },
    });
    await db.tenantMembership.create({
      data: { userId: existingId, tenantId: tenant.id, roleId: cashier.id },
    });
    const prisma = db as unknown as PrismaService;
    const service = new AdminUserService(
      new PrismaUserRepository(prisma),
      {} as never,
      prisma,
      { getClient: () => db } as unknown as TenantPrismaService,
      { get: () => ({ tenantId: tenant.id, isSuperAdmin: false }) } as never,
      {} as never,
    );
    await expect(
      service.create(
        {
          email: email.toUpperCase(),
          password: 'Otra12345!',
          name: 'Duplicado',
          roleId: seller.id,
        },
        { can: () => true } as never,
      ),
    ).rejects.toMatchObject({ status: 409, message: 'EMAIL_ALREADY_EXISTS' });
    const memberships = await db.tenantMembership.findMany({
      where: { userId: existingId },
    });
    expect(memberships.map((m) => m.roleId)).toEqual([cashier.id]);
    const row = await db.user.findUniqueOrThrow({ where: { id: existingId } });
    expect(row.name).toBe('Existente');
  });

  describe('D-1 — a Manager cannot take over accounts managed elsewhere or above them', () => {
    async function person(tenantRoles: Array<[string, string]>) {
      const id = randomUUID();
      ownedUsers.push(id);
      await db.user.create({
        data: {
          id,
          name: 'Persona',
          email: `${id}@roles.invalid`,
          hashedPassword: await bcrypt.hash('Current123!', 4),
          hashedRefreshToken: 'refresh',
        },
      });
      for (const [tenantId, roleName] of tenantRoles) {
        const role = await db.role.findFirstOrThrow({
          where: { tenantId, name: roleName },
        });
        await db.tenantMembership.create({
          data: { userId: id, tenantId, roleId: role.id },
        });
      }
      return id;
    }

    function serviceFor(tenantId: string) {
      const prisma = db as unknown as PrismaService;
      return new AdminUserService(
        new PrismaUserRepository(prisma),
        {} as never,
        prisma,
        { getClient: () => db } as unknown as TenantPrismaService,
        { get: () => ({ tenantId, isSuperAdmin: false }) } as never,
        {} as never,
      );
    }

    async function managerOf(tenantId: string) {
      const id = await person([[tenantId, 'Manager']]);
      const ability = await casl.createForUser(id, {
        tenantId,
        isSuperAdmin: false,
      });
      const actor = {
        userId: id,
        email: `${id}@roles.invalid`,
        tenantId,
        tenantSlug: 'x',
        isSuperAdmin: false,
      };
      return { actor, ability };
    }

    it('refuses password and deactivation of a person who also works in another sucursal', async () => {
      const a = await newTenant();
      const b = await newTenant();
      const target = await person([
        [a.id, 'Cashier'],
        [b.id, 'Cashier'],
      ]);
      const { actor, ability } = await managerOf(a.id);
      const service = serviceFor(a.id);
      await expect(
        service.update(
          target,
          { name: 'Persona', password: 'Nueva1234!' },
          actor,
          ability,
        ),
      ).rejects.toMatchObject({
        status: 403,
        message: 'ACCOUNT_MANAGED_ELSEWHERE',
      });
      await expect(
        service.deactivate(target, actor, ability),
      ).rejects.toMatchObject({ message: 'ACCOUNT_MANAGED_ELSEWHERE' });
      const row = await db.user.findUniqueOrThrow({ where: { id: target } });
      expect(row.isActive).toBe(true);
      expect(row.hashedRefreshToken).toBe('refresh');
      await expect(
        bcrypt.compare('Current123!', row.hashedPassword),
      ).resolves.toBe(true);
    });

    it('refuses a target whose role holds permissions the Manager lacks (INSUFFICIENT_RANK)', async () => {
      const a = await newTenant();
      const boss = await db.role.create({
        data: { tenantId: a.id, name: `Dueño-${randomUUID()}` },
      });
      const roleUpdate = await db.permission.findUniqueOrThrow({
        where: { subject_action: { subject: 'Role', action: 'update' } },
      });
      await db.rolePermission.create({
        data: { roleId: boss.id, permissionId: roleUpdate.id },
      });
      const target = await person([[a.id, boss.name]]);
      const { actor, ability } = await managerOf(a.id);
      await expect(
        serviceFor(a.id).update(
          target,
          { name: 'Persona', password: 'Nueva1234!' },
          actor,
          ability,
        ),
      ).rejects.toMatchObject({ status: 403, message: 'INSUFFICIENT_RANK' });
    });

    it('STRICT — refuses a same-branch peer Manager; allows a Cashier of the same sucursal', async () => {
      const a = await newTenant();
      const peer = await person([[a.id, 'Manager']]);
      const cashier = await person([[a.id, 'Cashier']]);
      const { actor, ability } = await managerOf(a.id);
      const service = serviceFor(a.id);
      await expect(
        service.update(
          peer,
          { name: 'Persona', password: 'Nueva1234!' },
          actor,
          ability,
        ),
      ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
      await service.deactivate(cashier, actor, ability);
      const peerRow = await db.user.findUniqueOrThrow({ where: { id: peer } });
      expect(peerRow.hashedRefreshToken).toBe('refresh');
      const cashierRow = await db.user.findUniqueOrThrow({
        where: { id: cashier },
      });
      expect(cashierRow.isActive).toBe(false);
    });
  });
});
