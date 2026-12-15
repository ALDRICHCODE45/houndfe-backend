/**
 * move-user-customer / T6 (doc 80 §3.4; S7) — PostgreSQL: a session whose
 * JWT branch lost the membership through a staff move (keepOrigin=false, the
 * latest move touching that branch, not re-added) answers 403
 * MEMBERSHIP_MOVED in the permissions guard, POST /auth/refresh and GET
 * /auth/me. A plain membership DELETE keeps today's behaviour; a normal
 * member, keepOrigin=true and a person moved back are untouched; switching
 * to the new branch works.
 *
 * Follow-ups (L6): `movedTo` follows the move chain to the branch where the
 * person is a member now (null when none) and carries her `roleNames`; a
 * refresh with `targetTenantId` recovers a session whose access token
 * already expired; one HTTP test through the real guard chain
 * (JwtAuthGuard → TenantContextGuard → PermissionsGuard → filters).
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import type { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ClsModule } from 'nestjs-cls';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { DomainExceptionFilter } from '../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../shared/listing/app-validation.pipe';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { StaffMoveService } from '../staff-moves/application/staff-move.service';
import { StaffMovesController } from '../staff-moves/presentation/staff-moves.controller';
import { JwtStrategy } from './infrastructure/strategies/jwt.strategy';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { PrismaService } from '../shared/prisma/prisma.service';
import { InsufficientPermissionsError } from '../shared/domain/domain-error';
import { CaslAbilityFactory } from './authorization/casl-ability.factory';
import { PERMISSIONS_KEY } from './authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from './authorization/guards/permissions.guard';
import { MembershipMoves } from './authorization/membership-moved';
import { verifyRefreshToken } from './refresh-token-hash';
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
  let config: ConfigService;
  let jwt: JwtService;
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
    config = {
      getOrThrow: (k: string) => env[k],
      get: (k: string, fallback?: unknown) => env[k] ?? fallback,
    } as unknown as ConfigService;
    jwt = new JwtService();
    const abilities = new CaslAbilityFactory(prisma);
    auth = new AuthService(
      new PrismaUserRepository(prisma),
      jwt,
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
        movedTo: { tenantId: norte, name: 'Norte', roleNames: ['Cajero'] },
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
      await verifyRefreshToken(
        s.session.refreshToken,
        user.hashedRefreshToken!,
      ),
    ).toBe(true);
  });

  it('GET /auth/me/permissions answers 403 MEMBERSHIP_MOVED after a move out (same body as /auth/me)', async () => {
    const s = await seed();
    await moved(s);
    await expect(auth.getUserPermissions(s.principal)).rejects.toEqual(
      movedTo(s.norte.id),
    );
  });

  it('GET /auth/me/permissions: a normal member, a plain DELETE and a global super admin keep today behaviour (regression)', async () => {
    const s = await seed();
    await expect(auth.getUserPermissions(s.principal)).resolves.toEqual({
      permissions: [{ action: 'read', subject: 'Product' }],
      permissionCodes: ['read:Product'],
    });
    await expect(
      auth.getUserPermissions({
        ...s.principal,
        tenantId: null,
        tenantSlug: null,
        isSuperAdmin: true,
      }),
    ).resolves.toEqual({
      permissions: [{ action: 'manage', subject: 'all' }],
      permissionCodes: ['manage:all'],
    });
    await db.tenantMembership.deleteMany({
      where: { userId: s.ana, tenantId: s.centro.id },
    });
    await expect(auth.getUserPermissions(s.principal)).resolves.toEqual({
      permissions: [],
      permissionCodes: [],
    });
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
  // ── L6 follow-ups ───────────────────────────────────────────────────────

  /** A later move of Ana from `from` to `to` (keepOrigin=false). */
  async function movedOn(
    s: Awaited<ReturnType<typeof seed>>,
    from: string,
    to: { id: string; roleId: string },
    at: Date,
  ) {
    await db.tenantMembership.create({
      data: { userId: s.ana, tenantId: to.id, roleId: to.roleId },
    });
    await db.tenantMembership.deleteMany({
      where: { userId: s.ana, tenantId: from },
    });
    await db.staffMove.create({
      data: {
        userId: s.ana,
        fromTenantId: from,
        toTenantId: to.id,
        keepOrigin: false,
        fromRoleNames: ['Cajero'],
        toRoleNames: ['Cajero'],
        reason: 'Otra vez',
        resolutionsJson: {},
        movedById: s.luis,
        movedAt: at,
        idempotencyKey: randomUUID(),
      },
    });
  }

  it('movedTo follows the chain Centro → Norte → Sur to the branch where she is now, with her role names there', async () => {
    const s = await seed();
    const sur = await branch('Sur');
    const first = await moved(s, { at: new Date(Date.now() - 120_000) });
    await movedOn(s, s.norte.id, sur, new Date(Date.now() - 60_000));
    // A second role in Sur: role names sorted, each once.
    const vendedor = await db.role.create({
      data: { tenantId: sur.id, name: 'Auxiliar' },
    });
    await db.tenantMembership.create({
      data: { userId: s.ana, tenantId: sur.id, roleId: vendedor.id },
    });
    const expected = expect.objectContaining({
      status: 403,
      response: expect.objectContaining({
        code: 'MEMBERSHIP_MOVED',
        message: 'Te movieron a Sur.',
        movedTo: {
          tenantId: sur.id,
          name: 'Sur',
          roleNames: ['Auxiliar', 'Cajero'],
        },
        // The move that took her out of the session's branch.
        movedAt: first.movedAt.toISOString(),
        movedBy: { name: 'Luis Gómez' },
      }),
    });
    await expect(guardFor(s.principal)).rejects.toEqual(expected);
    await expect(auth.refreshTokens(s.session.refreshToken)).rejects.toEqual(
      expected,
    );
    await expect(auth.getProfile(s.ana, s.centro.id)).rejects.toEqual(expected);
  });

  it('movedTo is null when no current membership is reachable along the chain', async () => {
    const s = await seed();
    await moved(s);
    // Removed from Norte with a plain DELETE (no move out of Norte).
    await db.tenantMembership.deleteMany({
      where: { userId: s.ana, tenantId: s.norte.id },
    });
    await expect(guardFor(s.principal)).rejects.toEqual(
      expect.objectContaining({
        status: 403,
        response: expect.objectContaining({
          code: 'MEMBERSHIP_MOVED',
          message: 'Te movieron de esta sucursal.',
          movedTo: null,
          movedBy: { name: 'Luis Gómez' },
        }),
      }),
    );
  });

  it('refresh with targetTenantId recovers an expired session: 403 MEMBERSHIP_MOVED, then tokens for the destination, then a guarded request works', async () => {
    const s = await seed();
    const sur = await branch('Sur');
    await moved(s);
    // Only the refresh token is left (the access token expired).
    await expect(auth.refreshTokens(s.session.refreshToken)).rejects.toEqual(
      movedTo(s.norte.id),
    );
    // Not a member of Sur: 403 TENANT_ACCESS_DENIED, nothing rotated.
    await expect(
      auth.refreshTokens(s.session.refreshToken, sur.id),
    ).rejects.toMatchObject({
      status: 403,
      message: 'TENANT_ACCESS_DENIED',
    });
    const before = await db.user.findUniqueOrThrow({ where: { id: s.ana } });
    expect(
      await verifyRefreshToken(
        s.session.refreshToken,
        before.hashedRefreshToken!,
      ),
    ).toBe(true);

    const tokens = await auth.refreshTokens(s.session.refreshToken, s.norte.id);
    // The switch-tenant 200 body.
    expect(Object.keys(tokens).sort()).toEqual(['accessToken', 'refreshToken']);
    const claims = await jwt.verifyAsync<{ tenantId: string; sub: string }>(
      tokens.accessToken,
      { secret: config.getOrThrow<string>('JWT_SECRET') },
    );
    expect(claims).toEqual(
      expect.objectContaining({ sub: s.ana, tenantId: s.norte.id }),
    );
    // The refresh hash rotated to the new token.
    const after = await db.user.findUniqueOrThrow({ where: { id: s.ana } });
    expect(
      await verifyRefreshToken(tokens.refreshToken, after.hashedRefreshToken!),
    ).toBe(true);
    await expect(
      guardFor({ ...s.principal, tenantId: s.norte.id }),
    ).resolves.toBe(true);
    // And the new refresh token refreshes normally in Norte.
    const again = await auth.refreshTokens(tokens.refreshToken);
    expect(again.permissionCodes).toEqual(['read:Product']);
  });

  it('refresh with targetTenantId: an inactive destination is TENANT_ACCESS_DENIED; on the normal path it is ignored', async () => {
    const s = await seed();
    // Normal path (still a member of Centro): ignored, tokens for Centro.
    const normal = await auth.refreshTokens(s.session.refreshToken, s.norte.id);
    expect(normal).toEqual(
      expect.objectContaining({ permissionCodes: ['read:Product'] }),
    );
    const claims = await jwt.verifyAsync<{ tenantId: string }>(
      normal.accessToken,
      { secret: config.getOrThrow<string>('JWT_SECRET') },
    );
    expect(claims.tenantId).toBe(s.centro.id);

    await moved(s);
    await db.tenant.update({
      where: { id: s.norte.id },
      data: { isActive: false },
    });
    await expect(
      auth.refreshTokens(normal.refreshToken, s.norte.id),
    ).rejects.toMatchObject({ status: 403, message: 'TENANT_ACCESS_DENIED' });
  });

  describe('HTTP through the real guard chain', () => {
    let app: INestApplication;

    beforeAll(async () => {
      const prisma = db as unknown as PrismaService;
      const moduleRef = await Test.createTestingModule({
        imports: [
          ClsModule.forRoot({ global: true, middleware: { mount: true } }),
          PassportModule,
        ],
        controllers: [StaffMovesController],
        providers: [
          { provide: StaffMoveService, useValue: {} },
          { provide: ConfigService, useValue: config },
          { provide: PrismaService, useValue: prisma },
          JwtStrategy,
          CaslAbilityFactory,
          MembershipMoves,
          TenantContextGuard,
        ],
      }).compile();
      app = moduleRef.createNestApplication();
      app.useGlobalPipes(createAppValidationPipe());
      app.useGlobalFilters(
        new DomainExceptionFilter(),
        new PrismaExceptionFilter(),
      );
      await app.init();
    });

    afterAll(async () => {
      await app?.close();
    });

    it('a guarded route answers the 403 MEMBERSHIP_MOVED body', async () => {
      const s = await seed();
      const row = await moved(s);
      const res = await request(
        app.getHttpServer() as Parameters<typeof request>[0],
      )
        .get(`/users/${s.luis}/move/eligibility`)
        .set('Authorization', `Bearer ${s.session.accessToken}`)
        .expect(403);
      expect(res.body).toEqual({
        statusCode: 403,
        error: 'MEMBERSHIP_MOVED',
        code: 'MEMBERSHIP_MOVED',
        message: 'Te movieron a Norte.',
        movedTo: { tenantId: s.norte.id, name: 'Norte', roleNames: ['Cajero'] },
        movedAt: row.movedAt.toISOString(),
        movedBy: { name: 'Luis Gómez' },
      });
    });

    it('a plain member without the permission still gets INSUFFICIENT_PERMISSIONS (regression)', async () => {
      const s = await seed();
      const res = await request(
        app.getHttpServer() as Parameters<typeof request>[0],
      )
        .get(`/users/${s.luis}/move/eligibility`)
        .set('Authorization', `Bearer ${s.session.accessToken}`)
        .expect(403);
      expect(res.body.error).toBe('INSUFFICIENT_PERMISSIONS');
    });
  });
});
