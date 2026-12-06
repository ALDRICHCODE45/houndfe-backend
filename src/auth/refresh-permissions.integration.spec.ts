/**
 * SMOKE-02 — PostgreSQL integration: POST /auth/refresh (AuthService
 * .refreshTokens) returns the caller's CURRENT tenant permissions, computed
 * fresh from the DB, so a grant / revocation made after login reaches the
 * session without a re-login.
 *
 * Every test owns its tenant, role and user; permission catalogue rows are
 * upserted and only deleted when this spec created them.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { CaslAbilityFactory } from './authorization/casl-ability.factory';
import { AuthService } from './auth.service';
import { PrismaUserRepository } from './infrastructure/prisma-user.repository';
import type { LoginOtpService } from './login-otp.service';
import type { AuthenticatedUser } from './interfaces/jwt-payload.interface';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('SMOKE-02 refresh returns current permissions (PostgreSQL)', () => {
  let db: PrismaClient;
  let auth: AuthService;
  const ownedUsers: string[] = [];
  const ownedTenants: string[] = [];
  const createdPermissions: string[] = [];

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[smoke-02]');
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
    auth = new AuthService(
      new PrismaUserRepository(prisma),
      new JwtService(),
      config,
      new CaslAbilityFactory(prisma),
      prisma,
      {} as LoginOtpService,
    );
  });

  afterAll(async () => {
    // Tenant cascade removes roles, role_permissions and memberships.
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

  async function seed() {
    const tenantId = randomUUID();
    ownedTenants.push(tenantId);
    await db.tenant.create({
      data: { id: tenantId, name: 'Smoke 02', slug: `smoke-02-${tenantId}` },
    });
    const role = await db.role.create({
      data: { tenantId, name: 'Cajero' },
    });
    await db.rolePermission.create({
      data: {
        roleId: role.id,
        permissionId: await permission('read', 'Product'),
      },
    });
    const userId = randomUUID();
    ownedUsers.push(userId);
    const email = `${userId}@smoke-02.invalid`;
    await db.user.create({
      data: {
        id: userId,
        name: 'Ana',
        email,
        hashedPassword: await bcrypt.hash('Current123!', 4),
      },
    });
    await db.tenantMembership.create({
      data: { userId, tenantId, roleId: role.id },
    });
    const principal: AuthenticatedUser = {
      userId,
      email,
      tenantId,
      tenantSlug: `smoke-02-${tenantId}`,
      isSuperAdmin: false,
    };
    // A live session opened BEFORE the grant.
    const session = await auth.reissueSession(principal);
    return { tenantId, roleId: role.id, userId, session };
  }

  it('a grant made after login appears on refresh; a revocation disappears', async () => {
    const { roleId, userId, session } = await seed();

    const before = await auth.refreshTokens(session.refreshToken);
    expect(before.permissionCodes).toEqual(['read:Product']);
    expect(before.user.id).toBe(userId);

    const costId = await permission('read', 'ProductCost');
    await db.rolePermission.create({
      data: { roleId, permissionId: costId },
    });

    const granted = await auth.refreshTokens(before.refreshToken);
    expect(granted.permissionCodes).toEqual([
      'read:Product',
      'read:ProductCost',
    ]);
    expect(granted.permissions).toContainEqual({
      action: 'read',
      subject: 'ProductCost',
    });

    await db.rolePermission.deleteMany({
      where: { roleId, permissionId: costId },
    });

    const revoked = await auth.refreshTokens(granted.refreshToken);
    expect(revoked.permissionCodes).toEqual(['read:Product']);
  });

  it('membership removed: refresh still rotates (pre-existing behaviour) but returns no permissions', async () => {
    const { tenantId, userId, session } = await seed();
    await db.tenantMembership.deleteMany({ where: { userId, tenantId } });

    const refreshed = await auth.refreshTokens(session.refreshToken);
    expect(typeof refreshed.accessToken).toBe('string');
    expect(refreshed.permissions).toEqual([]);
    expect(refreshed.permissionCodes).toEqual([]);
  });
});
