/**
 * D23 (AUTH-RRHH-15) — PostgreSQL integration of change / forgot / reset
 * password: real row lock, real refresh-token revocation (AuthService),
 * real rate buckets. The mailer is a capture mock (no email leaves).
 *
 * Every test owns its users; buckets it touched are deleted afterwards.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Reflector } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { SendMailInput } from '../notifications/email/mailer.port';
import { CaslAbilityFactory } from './authorization/casl-ability.factory';
import { AuthService } from './auth.service';
import { PrismaUserRepository } from './infrastructure/prisma-user.repository';
import {
  PrismaLoginOtpRepository,
  otpBucketKey,
} from './infrastructure/prisma-login-otp.repository';
import type { LoginOtpService } from './login-otp.service';
import { PasswordService } from './password.service';
import { LoginRateLimitGuard } from './guards/login-rate-limit.guard';
import type { AuthenticatedUser } from './interfaces/jwt-payload.interface';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeDb('D23 password change / recovery (PostgreSQL)', () => {
  let db: PrismaClient;
  let passwords: PasswordService;
  let auth: AuthService;
  let rateRepo: PrismaLoginOtpRepository;
  const send = jest
    .fn<Promise<void>, [SendMailInput]>()
    .mockResolvedValue(undefined);
  const ownedUsers: string[] = [];
  const ownedBuckets: string[] = [];

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[password]');
    db = new PrismaClient();
    const prisma = db as unknown as PrismaService;
    const env: Record<string, string> = {
      JWT_SECRET: 'p'.repeat(48),
      JWT_REFRESH_SECRET: 'r'.repeat(48),
      APP_WEB_URL: 'https://pos.example.test',
      NODE_ENV: 'test',
    };
    const config = {
      getOrThrow: (k: string) => env[k],
      get: (k: string, fallback?: unknown) => env[k] ?? fallback,
    } as unknown as ConfigService;
    rateRepo = new PrismaLoginOtpRepository(prisma);
    passwords = new PasswordService(prisma, rateRepo, { send }, config);
    auth = new AuthService(
      new PrismaUserRepository(prisma),
      new JwtService(),
      config,
      new CaslAbilityFactory(prisma),
      prisma,
      {} as LoginOtpService,
    );
  });

  beforeEach(() => send.mockClear());

  afterAll(async () => {
    const keys = [
      ...ownedBuckets,
      ...ownedUsers.map((id) => otpBucketKey('password-change', id)),
    ];
    await db.authRateBucket.deleteMany({ where: { key: { in: keys } } });
    await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
    await db.$disconnect();
  });

  async function user(password = 'Current123!', isActive = true) {
    const id = randomUUID();
    ownedUsers.push(id);
    const email = `${id}@password.invalid`;
    await db.user.create({
      data: {
        id,
        name: 'Ana',
        email,
        isActive,
        hashedPassword: await bcrypt.hash(password, 4),
      },
    });
    const principal: AuthenticatedUser = {
      userId: id,
      email,
      tenantId: null,
      tenantSlug: null,
      isSuperAdmin: false,
    };
    return { id, email, principal };
  }

  /** The email is dispatched in the background; poll the capture mock. */
  async function mailTo(email: string, waitMs = 3000) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const call = send.mock.calls.find(
        ([mail]) => (mail as { to: string[] }).to[0] === email,
      );
      if (call) return call[0] as { to: string[]; html: string };
      if (Date.now() > deadline) return null;
      await sleep(20);
    }
  }

  async function mailedToken(email: string): Promise<string> {
    await passwords.requestReset(email);
    const mail = await mailTo(email);
    if (!mail) throw new Error('no reset email');
    const html = mail.html;
    const match = /reset-password\?token=([A-Za-z0-9_.-]+)/.exec(html);
    if (!match) throw new Error('no token');
    return match[1];
  }

  async function passwordMatches(id: string, plain: string) {
    const row = await db.user.findUniqueOrThrow({ where: { id } });
    return bcrypt.compare(plain, row.hashedPassword);
  }

  it('reset: sets the password, revokes refresh tokens and is single-use', async () => {
    const { id, email, principal } = await user();
    const session = await auth.reissueSession(principal);
    const rotated = await auth.refreshTokens(session.refreshToken);
    expect(typeof rotated.refreshToken).toBe('string');
    const live = await auth.reissueSession(principal);

    const token = await mailedToken(email);
    await expect(mailTo(email)).resolves.toMatchObject({
      to: [email],
      sensitive: true,
    });
    await passwords.resetPassword(token, 'Nueva1234!');

    await expect(passwordMatches(id, 'Nueva1234!')).resolves.toBe(true);
    await expect(auth.refreshTokens(live.refreshToken)).rejects.toBeDefined();
    await expect(
      passwords.resetPassword(token, 'Otra12345!'),
    ).rejects.toMatchObject({
      response: { code: 'PASSWORD_RESET_TOKEN_INVALID' },
    });
    await expect(passwordMatches(id, 'Nueva1234!')).resolves.toBe(true);
  });

  it('reset: two concurrent uses of one token — exactly one wins', async () => {
    const { id, email } = await user();
    const token = await mailedToken(email);
    const results = await Promise.allSettled([
      passwords.resetPassword(token, 'Primera123!'),
      passwords.resetPassword(token, 'Segunda123!'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const won = (await passwordMatches(id, 'Primera123!'))
      ? 'Primera123!'
      : 'Segunda123!';
    await expect(passwordMatches(id, won)).resolves.toBe(true);
  });

  it('forgot: unknown and inactive addresses send nothing', async () => {
    const inactive = await user('Current123!', false);
    const unknown = `${randomUUID()}@password.invalid`;
    await passwords.requestReset(unknown);
    await passwords.requestReset(inactive.email);
    await expect(mailTo(unknown, 500)).resolves.toBeNull();
    await expect(mailTo(inactive.email, 0)).resolves.toBeNull();
  });

  it('change: wrong current is rejected; success revokes old refresh and reissues', async () => {
    const { id, principal } = await user();
    const before = await auth.reissueSession(principal);
    await expect(
      passwords.changePassword(id, 'Wrong1234!', 'Nueva1234!'),
    ).rejects.toMatchObject({
      response: { code: 'CURRENT_PASSWORD_INVALID' },
    });
    await expect(passwordMatches(id, 'Current123!')).resolves.toBe(true);

    await passwords.changePassword(id, 'Current123!', 'Nueva1234!');
    const row = await db.user.findUniqueOrThrow({ where: { id } });
    expect(row.hashedRefreshToken).toBeNull();
    await expect(auth.refreshTokens(before.refreshToken)).rejects.toBeDefined();
    const after = await auth.reissueSession(principal);
    await expect(auth.refreshTokens(after.refreshToken)).resolves.toBeDefined();
  });

  it('forgot rate limit: the 6th request for one email in 15 min is 429', async () => {
    const email = `${randomUUID()}@rate.invalid`;
    ownedBuckets.push(otpBucketKey('password-forgot-email', email));
    // A per-test source so the shared source bucket is untouched.
    const source = `test-${randomUUID()}`;
    ownedBuckets.push(otpBucketKey('source-password', source));
    const guard = new LoginRateLimitGuard(rateRepo, {
      getAllAndOverride: () => 'password-forgot',
    } as unknown as Reflector);
    const context = {
      getHandler: () => function handler() {},
      getClass: () => class Controller {},
      switchToHttp: () => ({
        getRequest: () => ({
          socket: { remoteAddress: source },
          body: { email: email.toUpperCase() },
        }),
        getResponse: () => ({ setHeader: jest.fn() }),
      }),
    } as unknown as ExecutionContext;
    for (let i = 0; i < 5; i += 1) {
      await expect(guard.canActivate(context)).resolves.toBe(true);
    }
    await expect(guard.canActivate(context)).rejects.toMatchObject({
      response: { statusCode: 429 },
    });
  });
});
