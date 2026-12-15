/**
 * move-user-customer / T6 (doc 80 §3.4; S7) — PostgreSQL: a session whose
 * JWT branch lost the membership through a staff move (keepOrigin=false, the
 * latest move touching that branch, not re-added) answers 403
 * MEMBERSHIP_MOVED in the permissions guard, POST /auth/refresh and GET
 * /auth/me. A plain membership DELETE keeps today's behaviour; a normal
 * member, keepOrigin=true and a person moved back are untouched; switching
 * to the new branch works.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';
import type { ExecutionContext } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Reflector } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { InsufficientPermissionsError } from '../shared/domain/domain-error';
import { CaslAbilityFactory } from './authorization/casl-ability.factory';
import { PERMISSIONS_KEY } from './authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from './authorization/guards/permissions.guard';
import { MembershipMoves } from './authorization/membership-moved';
import { AuthService } from './auth.service';
import { PrismaUserRepository } from './infrastructure/prisma-user.repository';
import type { LoginOtpService } from './login-otp.service';
import type { AuthenticatedUser } from './interfaces/jwt-payload.interface';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('MEMBERSHIP_MOVED (PostgreSQL)', () => {
  let db: PrismaClient;
  let auth: AuthService;
  let guard: PermissionsGuard;
  const ownedUsers: string[] = [];
  const ownedTenants: string[] = [];
  const createdPermissions: string[] = [];

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[membership-moved]');
    db = new PrismaClient();
    const prisma = db as unknown as PrismaService;
    const env: Record<string, string> = {
      JWT_SECRET: 's'.repeat(48),
      JWT_REFRESH_SECRET: 'r'.repeat(48),
      NODE_ENV: 'test',
    };
    const config = {
      getOrThrow: (k: string) => env[k],
      get: (k: string, fallback?: unknown) => env[k] ?? fallback,
    } as unknown as ConfigService;
    const abilities = new CaslAbilityFactory(prisma);
    auth = new AuthService(
      new PrismaUserRepository(prisma),
      new JwtService(),
      config,
      abilities,
      prisma,
      {} as LoginOtpService,
    );
    const reflector = {
      getAllAndOverride: (key: string) =>
        key === PERMISSIONS_KEY ? [['read', 'Product']] : undefined,
    } as unknown as Reflector;
    guard = new PermissionsGuard(
      reflector,
      abilities,
      new MembershipMoves(prisma),
    );
  });

  afterAll(async () => {
    await db.tenant.deleteMany({ where: { id: { in: ownedTenants } } });
    await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
    await db.permission.deleteMany({
      where: { id: { in: createdPermissions } },
    });
    await db.$disconnect();
  });

  async function permission(action: string, subject: string) {
    const existing = await db.permission.findUnique({
      where: { subject_action: { subject, action } },
    });
    if (existing) return existing.id;
    const created = await db.permission.create({ data: { action, subject } });
    createdPermissions.push(created.id);
    return created.id;
  }

  async function branch(name: string) {
    const id = randomUUID();
    ownedTenants.push(id);
    await db.tenant.create({
      data: { id, name, slug: `moved-${id}` },
    });
    const role = await db.role.create({
      data: { tenantId: id, name: 'Cajero' },
    });
    await db.rolePermission.create({
      data: {
        roleId: role.id,
        permissionId: await permission('read', 'Product'),
      },
    });
    return { id, roleId: role.id };
  }

  async function person(name: string) {
    const id = randomUUID();
    ownedUsers.push(id);
    await db.user.create({
      data: {
        id,
        name,
        email: `${id}@moved.invalid`,
        hashedPassword: await bcrypt.hash('Current123!', 4),
      },
    });
    return id;
  }

  /** Ana in Centro with a live session there; Luis (the mover). */
  async function seed() {
    const centro = await branch('Centro');
    const norte = await branch('Norte');
    const ana = await person('Ana');
    const luis = await person('Luis Gómez');
    await db.tenantMembership.create({
      data: { userId: ana, tenantId: centro.id, roleId: centro.roleId },
    });
    const principal: AuthenticatedUser = {
      userId: ana,
      email: `${ana}@moved.invalid`,
      tenantId: centro.id,
      tenantSlug: `moved-${centro.id}`,
      isSuperAdmin: false,
    };
    const session = await auth.reissueSession(principal);
    return { centro, norte, ana, luis, principal, session };
  }

  /** What a committed staff move leaves behind (§3.3 writes 1, 2 and 5). */
  async function moved(
    s: Awaited<ReturnType<typeof seed>>,
    opts: { keepOrigin?: boolean; at?: Date } = {},
  ) {
    await db.tenantMembership.create({
      data: { userId: s.ana, tenantId: s.norte.id, roleId: s.norte.roleId },
    });
    if (!opts.keepOrigin)
      await db.tenantMembership.deleteMany({
        where: { userId: s.ana, tenantId: s.centro.id },
      });
    return db.staffMove.create({
      data: {
        userId: s.ana,
        fromTenantId: s.centro.id,
        toTenantId: s.norte.id,
        keepOrigin: opts.keepOrigin ?? false,
        fromRoleNames: ['Cajero'],
        toRoleNames: ['Cajero'],
        reason: 'Alta en la sucursal equivocada',
        resolutionsJson: {},
        movedById: s.luis,
        movedAt: opts.at ?? new Date(),
        idempotencyKey: randomUUID(),
      },
    });
  }

  const guardFor = (user: AuthenticatedUser) =>
    guard.canActivate({
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => ({ user, params: {} }) }),
    } as unknown as ExecutionContext);

  const movedTo = (norte: string) =>
    expect.objectContaining({
      status: 403,
      response: expect.objectContaining({
        code: 'MEMBERSHIP_MOVED',
        message: 'Te movieron a Norte.',
        movedTo: { tenantId: norte, name: 'Norte' },
        movedAt: expect.any(String),
        movedBy: { name: 'Luis Gómez' },
      }),
    });

  it('guard, refresh and /auth/me answer 403 MEMBERSHIP_MOVED after a move out', async () => {
    const s = await seed();
    await moved(s);
    await expect(guardFor(s.principal)).rejects.toEqual(movedTo(s.norte.id));
    await expect(auth.refreshTokens(s.session.refreshToken)).rejects.toEqual(
      movedTo(s.norte.id),
    );
    await expect(auth.getProfile(s.ana, s.centro.id)).rejects.toEqual(
      movedTo(s.norte.id),
    );
    // The refresh token was not rotated by the refused refresh.
    const user = await db.user.findUniqueOrThrow({ where: { id: s.ana } });
    expect(
      await bcrypt.compare(s.session.refreshToken, user.hashedRefreshToken!),
    ).toBe(true);
  });

  it('switch-tenant to the new branch works after the move (regression)', async () => {
    const s = await seed();
    await moved(s);
    const tokens = await auth.switchTenant(s.principal, {
      tenantId: s.norte.id,
    });
    expect(typeof tokens.accessToken).toBe('string');
    await expect(
      guardFor({ ...s.principal, tenantId: s.norte.id }),
    ).resolves.toBe(true);
    const refreshed = await auth.refreshTokens(tokens.refreshToken);
    expect(refreshed.permissionCodes).toEqual(['read:Product']);
  });

  it('a plain membership DELETE keeps today behaviour (INSUFFICIENT_PERMISSIONS, refresh rotates, me without tenant)', async () => {
    const s = await seed();
    await db.tenantMembership.deleteMany({
      where: { userId: s.ana, tenantId: s.centro.id },
    });
    await expect(guardFor(s.principal)).rejects.toBeInstanceOf(
      InsufficientPermissionsError,
    );
    const refreshed = await auth.refreshTokens(s.session.refreshToken);
    expect(refreshed.permissions).toEqual([]);
    const me = await auth.getProfile(s.ana, s.centro.id);
    expect(me.tenant).toBeNull();
  });

  it('keepOrigin=true: still a member, nothing changes', async () => {
    const s = await seed();
    await moved(s, { keepOrigin: true });
    await expect(guardFor(s.principal)).resolves.toBe(true);
    const refreshed = await auth.refreshTokens(s.session.refreshToken);
    expect(refreshed.permissionCodes).toEqual(['read:Product']);
    expect((await auth.getProfile(s.ana, s.centro.id)).tenant?.id).toBe(
      s.centro.id,
    );
  });

  it('moved back later (the latest move came INTO the branch) and then removed: no MEMBERSHIP_MOVED', async () => {
    const s = await seed();
    await moved(s, { at: new Date(Date.now() - 60_000) });
    await db.staffMove.create({
      data: {
        userId: s.ana,
        fromTenantId: s.norte.id,
        toTenantId: s.centro.id,
        keepOrigin: true,
        fromRoleNames: ['Cajero'],
        toRoleNames: ['Cajero'],
        reason: 'De vuelta',
        resolutionsJson: {},
        movedById: s.luis,
        idempotencyKey: randomUUID(),
      },
    });
    // Then removed with a plain DELETE (no membership in Centro).
    await expect(guardFor(s.principal)).rejects.toBeInstanceOf(
      InsufficientPermissionsError,
    );
  });

  it('a normal member: guard passes and refresh rotates (regression)', async () => {
    const s = await seed();
    await expect(guardFor(s.principal)).resolves.toBe(true);
    const refreshed = await auth.refreshTokens(s.session.refreshToken);
    expect(refreshed.permissionCodes).toEqual(['read:Product']);
    expect((await auth.getProfile(s.ana, s.centro.id)).tenant?.id).toBe(
      s.centro.id,
    );
  });
});
