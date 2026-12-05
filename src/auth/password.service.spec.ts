import { BadRequestException, HttpException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import type {
  IMailer,
  SendMailInput,
} from '../notifications/email/mailer.port';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { PrismaLoginOtpRepository } from './infrastructure/prisma-login-otp.repository';
import { otpBucketKey } from './infrastructure/prisma-login-otp.repository';
import { PasswordService } from './password.service';
import {
  passwordResetKey,
  signPasswordResetToken,
} from './password-reset-token';

const SECRET = 's'.repeat(48);
const flush = () => new Promise((resolve) => setImmediate(resolve));

type Row = {
  id: string;
  email: string;
  hashedPassword: string;
  isActive: boolean;
  hashedRefreshToken: string | null;
};

async function setup(
  opts: { appWebUrl?: string; users?: Partial<Row>[] } = {},
) {
  const rows = new Map<string, Row>();
  for (const partial of opts.users ?? [{}]) {
    const row: Row = {
      id: 'user-1',
      email: 'ana@example.test',
      hashedPassword: await bcrypt.hash('Current123!', 4),
      isActive: true,
      hashedRefreshToken: 'refresh-hash',
      ...partial,
    };
    rows.set(row.id, row);
  }
  const findUnique = jest.fn(
    ({ where }: { where: { id?: string; email?: string } }) => {
      const found = [...rows.values()].find(
        (r) =>
          (where.id && r.id === where.id) ||
          (where.email && r.email === where.email),
      );
      return Promise.resolve(found ? { ...found } : null);
    },
  );
  const update = jest.fn(
    ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
      const row = rows.get(where.id);
      if (!row) throw new Error('missing');
      Object.assign(row, data);
      return Promise.resolve({ ...row });
    },
  );
  const otpUpdateMany = jest.fn().mockResolvedValue({ count: 0 });
  const queryRaw = jest.fn().mockResolvedValue([]);
  const tx = {
    $queryRaw: queryRaw,
    user: { findUnique, update },
    loginOtpChallenge: { updateMany: otpUpdateMany },
  };
  const prisma = {
    user: { findUnique },
    $transaction: jest.fn((work: (t: typeof tx) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as PrismaService;
  const send = jest
    .fn<Promise<void>, [SendMailInput]>()
    .mockResolvedValue(undefined);
  const mailer: IMailer = { send };
  const consumeRequestBudget = jest.fn().mockResolvedValue(0);
  const rateRepo = {
    consumeRequestBudget,
  } as unknown as PrismaLoginOtpRepository;
  const config = {
    getOrThrow: (k: string) => {
      if (k === 'JWT_SECRET') return SECRET;
      throw new Error(k);
    },
    get: (k: string) => (k === 'APP_WEB_URL' ? opts.appWebUrl : undefined),
  } as unknown as ConfigService;
  const service = new PasswordService(prisma, rateRepo, mailer, config);
  return {
    service,
    rows,
    send,
    update,
    otpUpdateMany,
    queryRaw,
    consumeRequestBudget,
  };
}

function tokenFrom(html: string): string {
  const match = /token=([A-Za-z0-9_.-]+)/.exec(html);
  if (!match) throw new Error('no token in email');
  return match[1];
}

describe('PasswordService — change password (D23a)', () => {
  it('updates the hash, revokes the refresh token and fails pending OTPs', async () => {
    const { service, rows, otpUpdateMany, queryRaw } = await setup();
    await service.changePassword('user-1', 'Current123!', 'Nueva1234!');
    const row = rows.get('user-1')!;
    await expect(
      bcrypt.compare('Nueva1234!', row.hashedPassword),
    ).resolves.toBe(true);
    expect(row.hashedRefreshToken).toBeNull();
    expect(otpUpdateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', state: { in: ['PENDING', 'ACTIVE'] } },
      data: { state: 'FAILED' },
    });
    // The user row is locked before the password is compared and replaced.
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('rejects a wrong current password with 400 CURRENT_PASSWORD_INVALID and keeps the hash', async () => {
    const { service, rows } = await setup();
    const before = rows.get('user-1')!.hashedPassword;
    await expect(
      service.changePassword('user-1', 'Wrong1234!', 'Nueva1234!'),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'CURRENT_PASSWORD_INVALID' },
    });
    expect(rows.get('user-1')!.hashedPassword).toBe(before);
    expect(rows.get('user-1')!.hashedRefreshToken).toBe('refresh-hash');
  });

  it('applies the creation policy (min 8) to the new password', async () => {
    const { service } = await setup();
    await expect(
      service.changePassword('user-1', 'Current123!', 'short'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('throttles current-password attempts per user (10 / 15 min)', async () => {
    const { service, consumeRequestBudget, rows } = await setup();
    consumeRequestBudget.mockResolvedValueOnce(600);
    const before = rows.get('user-1')!.hashedPassword;
    const error = await service
      .changePassword('user-1', 'Current123!', 'Nueva1234!')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
    expect(consumeRequestBudget).toHaveBeenCalledWith(
      otpBucketKey('password-change', 'user-1'),
      10,
    );
    expect(rows.get('user-1')!.hashedPassword).toBe(before);
  });

  it('rejects an inactive account', async () => {
    const { service } = await setup({ users: [{ isActive: false }] });
    await expect(
      service.changePassword('user-1', 'Current123!', 'Nueva1234!'),
    ).rejects.toMatchObject({ status: 401 });
  });
});

describe('PasswordService — forgot password (D23b, enumeration-safe)', () => {
  afterEach(() => jest.useRealTimers());

  it('emails a reset link built from APP_WEB_URL to an active user', async () => {
    const { service, send } = await setup({
      appWebUrl: 'https://pos.example.test/',
    });
    await expect(
      service.requestReset('  ANA@example.test '),
    ).resolves.toBeUndefined();
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    const mail = send.mock.calls[0][0];
    expect(mail.to).toEqual(['ana@example.test']);
    expect(mail.sensitive).toBe(true);
    expect(mail.subject).toMatch(/contraseña/i);
    expect(mail.html).toContain(
      'https://pos.example.test/reset-password?token=',
    );
    expect(mail.html).toContain('30 minutos');
  });

  it('resolves identically and sends nothing for unknown or inactive emails', async () => {
    const { service, send } = await setup({
      users: [{ id: 'user-2', email: 'off@example.test', isActive: false }],
    });
    await expect(
      service.requestReset('nobody@example.test'),
    ).resolves.toBeUndefined();
    await expect(
      service.requestReset('off@example.test'),
    ).resolves.toBeUndefined();
    await expect(service.requestReset('not-an-email')).resolves.toBeUndefined();
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not leak a mailer failure to the caller', async () => {
    const { service, send } = await setup();
    send.mockRejectedValueOnce(new Error('provider down'));
    await expect(
      service.requestReset('ana@example.test'),
    ).resolves.toBeUndefined();
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('PasswordService — reset password (D23b)', () => {
  afterEach(() => jest.useRealTimers());

  async function issued(opts?: Parameters<typeof setup>[0]) {
    const ctx = await setup(opts);
    await ctx.service.requestReset('ana@example.test');
    await flush();
    return { ...ctx, token: tokenFrom(ctx.send.mock.calls[0][0].html) };
  }

  it('sets the new password and revokes the refresh token', async () => {
    const { service, rows, token } = await issued();
    await service.resetPassword(token, 'Nueva1234!');
    const row = rows.get('user-1')!;
    await expect(
      bcrypt.compare('Nueva1234!', row.hashedPassword),
    ).resolves.toBe(true);
    expect(row.hashedRefreshToken).toBeNull();
  });

  it('is single-use: the same token fails after a successful reset', async () => {
    const { service, token } = await issued();
    await service.resetPassword(token, 'Nueva1234!');
    await expect(
      service.resetPassword(token, 'Otra12345!'),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'PASSWORD_RESET_TOKEN_INVALID' },
    });
  });

  it('is invalidated by a password change made by other means', async () => {
    const { service, token } = await issued();
    await service.changePassword('user-1', 'Current123!', 'Cambio123!');
    await expect(
      service.resetPassword(token, 'Nueva1234!'),
    ).rejects.toMatchObject({
      response: { code: 'PASSWORD_RESET_TOKEN_INVALID' },
    });
  });

  it('rejects an expired token (30 min)', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(new Date('2026-12-05T20:00:00.000Z'));
    const { service, token, rows } = await issued();
    const before = rows.get('user-1')!.hashedPassword;
    jest.setSystemTime(new Date('2026-12-05T20:30:00.000Z'));
    await expect(
      service.resetPassword(token, 'Nueva1234!'),
    ).rejects.toMatchObject({
      response: { code: 'PASSWORD_RESET_TOKEN_INVALID' },
    });
    expect(rows.get('user-1')!.hashedPassword).toBe(before);
  });

  it('rejects tampered and foreign-key tokens with the same code', async () => {
    const { service, token, rows } = await issued();
    const [body, mac] = token.split('.');
    const flipped = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1);
    await expect(
      service.resetPassword(`${body}.${flipped}`, 'Nueva1234!'),
    ).rejects.toMatchObject({
      response: { code: 'PASSWORD_RESET_TOKEN_INVALID' },
    });
    const foreign = signPasswordResetToken(
      passwordResetKey('o'.repeat(48)),
      rows.get('user-1')!,
      Date.now(),
    );
    await expect(
      service.resetPassword(foreign, 'Nueva1234!'),
    ).rejects.toMatchObject({
      response: { code: 'PASSWORD_RESET_TOKEN_INVALID' },
    });
  });

  it('rejects a token of a user deactivated after it was issued', async () => {
    const { service, token, rows } = await issued();
    rows.get('user-1')!.isActive = false;
    await expect(
      service.resetPassword(token, 'Nueva1234!'),
    ).rejects.toMatchObject({
      response: { code: 'PASSWORD_RESET_TOKEN_INVALID' },
    });
  });

  it('applies the creation policy (min 8) before consuming the token', async () => {
    const { service, token } = await issued();
    await expect(service.resetPassword(token, 'short')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      service.resetPassword(token, 'Nueva1234!'),
    ).resolves.toBeUndefined();
  });
});

describe('PasswordService — D-6 APP_WEB_URL', () => {
  afterEach(() => jest.restoreAllMocks());

  it('warns once at construction when APP_WEB_URL is unset (link stays relative)', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const { service, send } = await setup({ appWebUrl: undefined });
    const boot = warn.mock.calls.filter(([m]) =>
      String(m).includes('APP_WEB_URL'),
    );
    expect(boot).toHaveLength(1);
    await service.requestReset('ana@example.test');
    await service.requestReset('ana@example.test');
    await flush();
    expect(
      warn.mock.calls.filter(([m]) => String(m).includes('APP_WEB_URL')),
    ).toHaveLength(1);
    expect(send.mock.calls[0][0].html).toContain(
      'href="/reset-password?token=',
    );
  });

  it('does not warn when APP_WEB_URL is set', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    await setup({ appWebUrl: 'https://pos.example.test' });
    expect(
      warn.mock.calls.filter(([m]) => String(m).includes('APP_WEB_URL')),
    ).toHaveLength(0);
  });
});
