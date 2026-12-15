/**
 * Refresh-token rotation really revokes older tokens — PostgreSQL integration.
 *
 * bcrypt only reads the first 72 bytes of its input; for an HS256 JWT those
 * are the fixed header plus the start of the payload (`{"sub":"<userId>…`),
 * identical for every token of the same user. Hashing the raw JWT therefore
 * made every older unexpired refresh token of the user match the current
 * hash. The stored hash is now `sha256$<bcrypt(sha256(token))>`; a legacy
 * hash (bcrypt of the raw token) is still accepted once so nobody has to
 * sign in again, and the rotation that follows stores the new format.
 *
 * Every test owns its tenant, role and user.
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
import { InvalidCredentialsError } from '../shared/domain/domain-error';
import { PrismaUserRepository } from './infrastructure/prisma-user.repository';
import type { LoginOtpService } from './login-otp.service';
import type { AuthenticatedUser } from './interfaces/jwt-payload.interface';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('refresh token rotation revokes older tokens (PostgreSQL)', () => {
  let db: PrismaClient;
  let auth: AuthService;
  const ownedUsers: string[] = [];
  const ownedTenants: string[] = [];
  // JWT `iat`/`exp` have 1-second resolution: two refreshes in the same
  // second sign byte-identical tokens. Each refresh advances a fake clock.
  let clockOffsetMs = 0;
  const realNow = Date.now.bind(Date);

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[refresh-rotation]');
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
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await db.tenant.deleteMany({ where: { id: { in: ownedTenants } } });
    await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
    await db.$disconnect();
  });

  function tick() {
    clockOffsetMs += 2_000;
  }

  async function seed() {
    const tenantId = randomUUID();
    ownedTenants.push(tenantId);
    await db.tenant.create({
      data: {
        id: tenantId,
        name: 'Refresh rotation',
        slug: `refresh-rotation-${tenantId}`,
      },
    });
    const role = await db.role.create({ data: { tenantId, name: 'Cajero' } });
    const userId = randomUUID();
    ownedUsers.push(userId);
    const email = `${userId}@refresh-rotation.invalid`;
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
      tenantSlug: `refresh-rotation-${tenantId}`,
      isSuperAdmin: false,
    };
    tick();
    const session = await auth.reissueSession(principal);
    return { userId, principal, session };
  }

  async function storedHash(userId: string) {
    const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
    return row.hashedRefreshToken;
  }

  it('A → B → C: the older tokens A and B are rejected; C still works', async () => {
    const { session } = await seed();
    const a = session.refreshToken;

    tick();
    const b = (await auth.refreshTokens(a)).refreshToken;
    tick();
    const c = (await auth.refreshTokens(b)).refreshToken;
    expect(new Set([a, b, c]).size).toBe(3);

    await expect(auth.refreshTokens(a)).rejects.toBeInstanceOf(
      InvalidCredentialsError,
    );
    await expect(auth.refreshTokens(b)).rejects.toBeInstanceOf(
      InvalidCredentialsError,
    );
    tick();
    await expect(auth.refreshTokens(c)).resolves.toMatchObject({
      refreshToken: expect.any(String),
    });
  });

  it('the hash is stored in the sha256$ format', async () => {
    const { userId } = await seed();
    expect(await storedHash(userId)).toMatch(/^sha256\$\$2[aby]\$/);
  });

  it('legacy hash (bcrypt of the raw token) is accepted once, rotated to the new format, then the legacy token is rejected', async () => {
    const { userId, session } = await seed();
    const legacyToken = session.refreshToken;
    await db.user.update({
      where: { id: userId },
      data: { hashedRefreshToken: await bcrypt.hash(legacyToken, 4) },
    });

    tick();
    const next = (await auth.refreshTokens(legacyToken)).refreshToken;
    expect(await storedHash(userId)).toMatch(/^sha256\$/);

    await expect(auth.refreshTokens(legacyToken)).rejects.toBeInstanceOf(
      InvalidCredentialsError,
    );
    tick();
    await expect(auth.refreshTokens(next)).resolves.toMatchObject({
      refreshToken: expect.any(String),
    });
  });

  it('logout still revokes the current refresh token', async () => {
    const { userId, session } = await seed();
    await auth.logout(userId);
    expect(await storedHash(userId)).toBeNull();
    await expect(
      auth.refreshTokens(session.refreshToken),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);
  });

  it('switch-tenant rotation revokes the token it was called with', async () => {
    const { principal, session } = await seed();
    tick();
    const switched = await auth.switchTenant(principal, {
      tenantId: principal.tenantId!,
    });
    expect(switched.refreshToken).not.toBe(session.refreshToken);
    await expect(
      auth.refreshTokens(session.refreshToken),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);
    tick();
    await expect(
      auth.refreshTokens(switched.refreshToken),
    ).resolves.toMatchObject({ refreshToken: expect.any(String) });
  });
});
