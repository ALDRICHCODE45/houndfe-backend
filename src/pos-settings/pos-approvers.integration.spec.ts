/**
 * pos-manager-approval / T6 (S8) — PostgreSQL + HTTP integration of
 * `GET /pos-settings/approvers`.
 *
 * Real `TenantContextGuard`, `PermissionsGuard` and `CaslAbilityFactory`
 * over real roles / memberships; only `JwtAuthGuard` is stubbed (it reads the
 * caller from the `x-test-user` header). The listed set is cross-checked
 * against `ManagerApprovalService.verify`'s approver rule.
 *
 * Every test owns fresh tenants and users (no truncation of shared rows).
 */
import { randomUUID } from 'node:crypto';
import type {
  CanActivate,
  ExecutionContext,
  INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { ClsModule } from 'nestjs-cls';
import request from 'supertest';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { HashedPin } from '../auth/domain/value-objects/hashed-pin.value-object';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { DomainExceptionFilter } from '../shared/filters/domain-exception.filter';
import { PrismaService } from '../shared/prisma/prisma.service';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import {
  APPROVAL_PIN_CLOCK,
  ApprovalPinService,
} from './application/approval-pin.service';
import { ApproverDirectoryService } from './application/approver-directory.service';
import { ManagerApprovalService } from './application/manager-approval.service';
import { PosSettingsService } from './application/pos-settings.service';
import { ApproversController } from './presentation/approvers.controller';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

class HeaderUserGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      user?: AuthenticatedUser;
    }>();
    const raw = req.headers['x-test-user'];
    if (!raw) return false;
    req.user = JSON.parse(raw) as AuthenticatedUser;
    return true;
  }
}

type SupertestApp = Parameters<typeof request>[0];

const NOW = new Date('2026-12-04T12:00:00.000Z');

describeDb('GET /pos-settings/approvers (PostgreSQL + HTTP)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  let approvals: ManagerApprovalService;
  const ownedTenants: string[] = [];
  const ownedUsers: string[] = [];
  const ownedPermissions: string[] = [];
  const server = () => app.getHttpServer() as SupertestApp;

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[pos-approvers]');
    db = new PrismaClient();
    const prisma = db as unknown as PrismaService;
    const moduleRef = await Test.createTestingModule({
      imports: [
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
      ],
      controllers: [ApproversController],
      providers: [
        ApproverDirectoryService,
        CaslAbilityFactory,
        { provide: PrismaService, useValue: prisma },
        { provide: APPROVAL_PIN_CLOCK, useValue: () => NOW },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(HeaderUserGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new DomainExceptionFilter());
    await app.init();

    approvals = new ManagerApprovalService(
      prisma,
      new CaslAbilityFactory(prisma),
      new ApprovalPinService(prisma, () => NOW),
      new PosSettingsService(prisma),
    );
  });

  afterAll(async () => {
    await app?.close();
    await db.tenant.deleteMany({ where: { id: { in: ownedTenants } } });
    await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
    await db.permission.deleteMany({ where: { id: { in: ownedPermissions } } });
    await db.$disconnect();
  });

  async function tenant() {
    const id = randomUUID();
    ownedTenants.push(id);
    await db.tenant.create({ data: { id, name: 'POS approvers', slug: id } });
    return id;
  }

  async function user(name: string, opts: { isActive?: boolean } = {}) {
    const id = randomUUID();
    ownedUsers.push(id);
    await db.user.create({
      data: {
        id,
        name,
        email: `${id}@pos-approvers.invalid`,
        hashedPassword: 'unused',
        isActive: opts.isActive ?? true,
      },
    });
    return id;
  }

  async function permission(subject: string, action: string) {
    const existing = await db.permission.findUnique({
      where: { subject_action: { subject, action } },
    });
    if (existing) return existing.id;
    const created = await db.permission.create({ data: { subject, action } });
    ownedPermissions.push(created.id);
    return created.id;
  }

  async function member(
    tenantId: string,
    userId: string,
    grants: Array<[string, string]>,
  ) {
    const role = await db.role.create({
      data: { tenantId, name: `role-${randomUUID()}` },
    });
    for (const [action, subject] of grants) {
      await db.rolePermission.create({
        data: {
          roleId: role.id,
          permissionId: await permission(subject, action),
        },
      });
    }
    await db.tenantMembership.create({
      data: { tenantId, userId, roleId: role.id },
    });
  }

  async function pin(userId: string, lockedUntil: Date | null = null) {
    await db.userApprovalPin.create({
      data: {
        userId,
        pinHash: (await HashedPin.fromPlain('4321')).value,
        failedAttempts: lockedUntil ? 5 : 2,
        lockedUntil,
      },
    });
  }

  const as = (userId: string, tenantId: string | null, isSuperAdmin = false) =>
    JSON.stringify({
      userId,
      email: `${userId}@pos-approvers.invalid`,
      tenantId,
      tenantSlug: tenantId,
      isSuperAdmin,
    } satisfies AuthenticatedUser);

  it("lists exactly the tenant's active approvers (permission or manage:all), sorted by name, without PIN data", async () => {
    const t1 = await tenant();
    const t2 = await tenant();
    const cashier = await user('Carla Cajera');
    const manager = await user('Mario Gerente');
    const admin = await user('Ana Admin');
    const lockedMgr = await user('Beto Bloqueado');
    const noPerm = await user('Diego SinPermiso');
    const inactive = await user('Iván Inactivo', { isActive: false });
    const foreign = await user('Fede Foráneo');
    const pastLock = await user('Pía Pasado');

    await member(t1, cashier, [['update', 'Sale']]);
    await member(t1, manager, [['validate', 'PriceOverride']]);
    await member(t1, admin, [['manage', 'all']]);
    await member(t1, lockedMgr, [['validate', 'PriceOverride']]);
    await member(t1, noPerm, [
      ['update', 'Sale'],
      ['read', 'PosSettings'],
    ]);
    await member(t1, inactive, [['validate', 'PriceOverride']]);
    await member(t2, foreign, [['validate', 'PriceOverride']]);
    // Approver in t2 only must not leak into t1 even with a t1 membership
    // that lacks the permission.
    await member(t1, foreign, [['read', 'Sale']]);
    await member(t1, pastLock, [['validate', 'PriceOverride']]);

    const future = new Date(NOW.getTime() + 10 * 60_000);
    await pin(manager);
    await pin(lockedMgr, future);
    await pin(inactive);
    await pin(foreign);
    await pin(pastLock, new Date(NOW.getTime() - 60_000));

    const res = await request(server())
      .get('/pos-settings/approvers')
      .set('x-test-user', as(cashier, t1))
      .expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual([
      { id: admin, name: 'Ana Admin', hasPin: false, lockedUntil: null },
      {
        id: lockedMgr,
        name: 'Beto Bloqueado',
        hasPin: true,
        lockedUntil: future.toISOString(),
      },
      { id: manager, name: 'Mario Gerente', hasPin: true, lockedUntil: null },
      { id: pastLock, name: 'Pía Pasado', hasPin: true, lockedUntil: null },
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(
      /pinHash|failedAttempts|pinSetAt/,
    );

    // The list equals who verify accepts: every non-listed t1 member is
    // APPROVAL_NOT_ALLOWED; every listed one passes the approver check (it
    // then reaches the PIN step, not APPROVAL_NOT_ALLOWED).
    const listed = new Set(
      (res.body as Array<{ id: string }>).map((a) => a.id),
    );
    for (const id of [
      cashier,
      manager,
      admin,
      lockedMgr,
      noPerm,
      inactive,
      foreign,
      pastLock,
    ]) {
      const outcome = await approvals
        .verify({ tenantId: t1, approverUserId: id, pin: '0000' })
        .then(
          () => 'ok',
          (e: { code?: string }) => e.code,
        );
      if (listed.has(id)) expect(outcome).not.toBe('APPROVAL_NOT_ALLOWED');
      else expect(outcome).toBe('APPROVAL_NOT_ALLOWED');
    }

    // The other branch sees its own approver only.
    const otherCashier = await user('Otra Cajera');
    await member(t2, otherCashier, [['update', 'Sale']]);
    const t2Res = await request(server())
      .get('/pos-settings/approvers')
      .set('x-test-user', as(otherCashier, t2))
      .expect(200);
    expect(t2Res.body).toEqual([
      { id: foreign, name: 'Fede Foráneo', hasPin: true, lockedUntil: null },
    ]);
  });

  it('403 for a caller without update:Sale (even an approver)', async () => {
    const t1 = await tenant();
    const reader = await user('Rita Lectora');
    const approverOnly = await user('Gina Gerente');
    await member(t1, reader, [['read', 'Sale']]);
    await member(t1, approverOnly, [['validate', 'PriceOverride']]);

    for (const caller of [reader, approverOnly]) {
      await request(server())
        .get('/pos-settings/approvers')
        .set('x-test-user', as(caller, t1))
        .expect(403);
    }
  });

  it('401 without a tenant context for a non-super-admin; [] for a super admin outside a branch', async () => {
    const someone = await user('Sin Sucursal');
    await request(server())
      .get('/pos-settings/approvers')
      .set('x-test-user', as(someone, null))
      .expect(401);

    const root = await user('Root');
    const res = await request(server())
      .get('/pos-settings/approvers')
      .set('x-test-user', as(root, null, true))
      .expect(200);
    expect(res.body).toEqual([]);
  });
});
