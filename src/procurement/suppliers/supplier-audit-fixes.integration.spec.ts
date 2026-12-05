import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { normalizeTestDatabaseUrl } from '../../../test/integration/setup/test-database-url';
import { SupplierCommands } from './supplier-commands';
import { SupplierCursor } from './supplier-cursor';
import { SupplierQueries } from './supplier-queries';

// Audit fixes (D28, D29, COMPRAS-20) against the guarded integration database.
// Random owned fixtures remain in place; no cleanup deletion.
const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('supplier audit fixes PostgreSQL boundary', () => {
  let db: PrismaClient;
  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[supplier-audit]');
    db = new PrismaClient();
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  async function fixture() {
    const tenantId = randomUUID();
    const otherTenantId = randomUUID();
    const actorId = randomUUID();
    const roleId = randomUUID();
    await db.$transaction(async (tx) => {
      for (const id of [tenantId, otherTenantId])
        await tx.tenant.create({
          data: { id, name: 'Owned supplier audit proof', slug: id },
        });
      await tx.user.create({
        data: {
          id: actorId,
          email: `${actorId}@supplier-audit.invalid`,
          name: 'Ana Compradora',
          hashedPassword: 'not-a-login-hash',
        },
      });
      await tx.role.create({
        data: { id: roleId, tenantId, name: `Owned supplier ${roleId}` },
      });
      for (const action of ['create', 'read', 'update', 'delete']) {
        const permission = await tx.permission.upsert({
          where: {
            subject_action: { subject: 'ProcurementSupplier', action },
          },
          create: { subject: 'ProcurementSupplier', action },
          update: {},
        });
        await tx.rolePermission.create({
          data: { roleId, permissionId: permission.id },
        });
      }
      await tx.tenantMembership.create({
        data: { tenantId, userId: actorId, roleId },
      });
    });
    const cls = new ClsService<TenantClsStore>(new AsyncLocalStorage());
    // SAFETY: TenantPrismaService consumes only the real PrismaClient API.
    const tenantDb = new TenantPrismaService(db as PrismaService, cls);
    const commands = new SupplierCommands(tenantDb, cls);
    const queries = new SupplierQueries(
      tenantDb,
      cls,
      new SupplierCursor(new ConfigService({ JWT_SECRET: 'offline-proof' })),
    );
    const run = <T>(work: () => T): T =>
      cls.runWith({ tenantId, userId: actorId, isSuperAdmin: false }, work);
    return { tenantId, otherTenantId, actorId, commands, queries, run };
  }

  it('D29: persists and returns contact name, phone and email; null clears them', async () => {
    const f = await fixture();
    const created = await f.run(() =>
      f.commands.create('c', {
        displayName: 'Distribuidora Norte',
        termsText: null,
        status: 'ACTIVE',
        contactName: 'Ana Pérez',
        phone: '55 1234 5678',
        email: 'ventas@norte.mx',
      }),
    );
    expect(created.body).toMatchObject({
      contactName: 'Ana Pérez',
      phone: '55 1234 5678',
      email: 'ventas@norte.mx',
    });
    const legacy = await f.run(() =>
      f.commands.create('legacy', {
        displayName: 'Sin contacto',
        termsText: null,
        status: 'ACTIVE',
      }),
    );
    expect(legacy.body).toMatchObject({
      contactName: null,
      phone: null,
      email: null,
    });
    const updated = await f.run(() =>
      f.commands.update(created.body.id, 'u', {
        expectedVersion: 1,
        changes: { email: null, phone: '+52 33 9876 5432' },
      }),
    );
    expect(updated.body).toMatchObject({
      contactName: 'Ana Pérez',
      phone: '+52 33 9876 5432',
      email: null,
      version: 2,
    });
    expect(await f.run(() => f.queries.detail(created.body.id))).toMatchObject({
      phone: '+52 33 9876 5432',
      email: null,
    });
  });

  it('COMPRAS-20: exposes the supplier history with actor and archive/reactivate events', async () => {
    const f = await fixture();
    const created = await f.run(() =>
      f.commands.create('c', {
        displayName: 'Audit Proveedor 3',
        termsText: null,
        status: 'ACTIVE',
      }),
    );
    const id = created.body.id;
    await f.run(() =>
      f.commands.update(id, 'rename', {
        expectedVersion: 1,
        changes: { displayName: 'Audit Proveedor 3 bis', termsText: '30 días' },
      }),
    );
    await f.run(() =>
      f.commands.update(id, 'archive', {
        expectedVersion: 2,
        changes: { status: 'ARCHIVED' },
      }),
    );
    await f.run(() =>
      f.commands.update(id, 'reactivate', {
        expectedVersion: 3,
        changes: { status: 'ACTIVE' },
      }),
    );
    const history = await f.run(() => f.queries.history(id));
    expect(history.supplierId).toBe(id);
    expect(
      history.items.map(({ version, event, changedFields, actor }) => ({
        version,
        event,
        changedFields,
        actor,
      })),
    ).toEqual([
      {
        version: 4,
        event: 'REACTIVATED',
        changedFields: ['status'],
        actor: { displayName: 'Ana Compradora' },
      },
      {
        version: 3,
        event: 'ARCHIVED',
        changedFields: ['status'],
        actor: { displayName: 'Ana Compradora' },
      },
      {
        version: 2,
        event: 'UPDATED',
        changedFields: ['displayName', 'termsText'],
        actor: { displayName: 'Ana Compradora' },
      },
      {
        version: 1,
        event: 'CREATED',
        changedFields: [],
        actor: { displayName: 'Ana Compradora' },
      },
    ]);
    for (const item of history.items)
      expect(Number.isNaN(Date.parse(item.occurredAt))).toBe(false);
    await expect(
      f.run(() => f.queries.history(randomUUID())),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('D28: warns about same-name suppliers (case/space-insensitive, tenant-scoped) but creation stays allowed', async () => {
    const f = await fixture();
    const first = await f.run(() =>
      f.commands.create('a', {
        displayName: 'Audit Proveedor 1',
        termsText: null,
        status: 'ACTIVE',
      }),
    );
    await db.procurementSupplier.create({
      data: {
        tenantId: f.otherTenantId,
        displayName: 'Audit Proveedor 1',
        status: 'ACTIVE',
      },
    });
    const check = await f.run(() =>
      f.queries.nameCheck({ displayName: '  audit   PROVEEDOR 1 ' }),
    );
    expect(check).toEqual({
      displayName: 'audit   PROVEEDOR 1',
      duplicates: [
        {
          id: first.body.id,
          displayName: 'Audit Proveedor 1',
          status: 'ACTIVE',
        },
      ],
    });
    expect(
      await f.run(() =>
        f.queries.nameCheck({
          displayName: 'Audit Proveedor 1',
          excludeId: first.body.id,
        }),
      ),
    ).toEqual({ displayName: 'Audit Proveedor 1', duplicates: [] });
    // Allowed, not blocked: the duplicate is created normally.
    const duplicate = await f.run(() =>
      f.commands.create('b', {
        displayName: 'Audit Proveedor 1',
        termsText: null,
        status: 'ACTIVE',
      }),
    );
    expect(duplicate.statusCode).toBe(201);
    const after = await f.run(() =>
      f.queries.nameCheck({ displayName: 'Audit Proveedor 1' }),
    );
    expect(after.duplicates.map((item) => item.id).sort()).toEqual(
      [first.body.id, duplicate.body.id].sort(),
    );
  });
});
