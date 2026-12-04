/**
 * pos-manager-approval / T1 (S3) — personal manager PIN.
 *
 * Per USER (not per membership): one PIN for the person wherever they hold
 * `validate:PriceOverride`; the failure counter and lock live on the same
 * row (`user_approval_pins`), so N consecutive wrong PINs lock the PIN in
 * every sucursal for 15 minutes. Setting a PIN requires the current
 * password (wrong passwords are throttled per user). The hash, the PIN and
 * the counter state never leave the service except as
 * `{ hasPin, lockedUntil, pinSetAt }`.
 *
 * Verify fix (L8): every attempt is CLAIMED atomically (counter + lock in
 * one UPDATE guarded by "not locked") BEFORE the bcrypt comparison, and a
 * right PIN resets the streak only while no lock is active.
 */
import { HttpException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { HashedPin } from '../../auth/domain/value-objects/hashed-pin.value-object';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import {
  APPROVAL_PIN_PASSWORD_MAX_FAILURES,
  ApprovalPinService,
} from './approval-pin.service';
import {
  APPROVAL_PIN_LOCK_MINUTES,
  APPROVAL_PIN_MAX_FAILED_ATTEMPTS,
} from '../domain/approval-pin-policy';

const NOW = new Date('2026-12-04T12:00:00.000Z');

type Claim = {
  pinHash: string;
  failedAttempts: number;
  lockedUntil: Date | null;
};

const sqlText = (query: unknown) => (query as Prisma.Sql).strings.join('?');

function harness(opts: {
  pinRow?: {
    lockedUntil: Date | null;
    pinSetAt?: Date;
  } | null;
  /** Row returned by the atomic claim; null = no claimable row. */
  claim?: Claim | null;
  user?: { hashedPassword: string; isActive: boolean } | null;
  /** Count returned by the current-password budget bucket. */
  passwordBucketCount?: number;
}) {
  const userApprovalPin = {
    findUnique: jest.fn().mockResolvedValue(
      opts.pinRow
        ? {
            pinHash: 'h',
            failedAttempts: 0,
            updatedAt: NOW,
            pinSetAt: NOW,
            ...opts.pinRow,
          }
        : null,
    ),
    upsert: jest.fn().mockResolvedValue({
      pinHash: 'h',
      failedAttempts: 0,
      lockedUntil: null,
      updatedAt: NOW,
      pinSetAt: NOW,
    }),
  };
  const user = {
    findUnique: jest.fn().mockResolvedValue(opts.user ?? null),
  };
  const $queryRaw = jest.fn((query: unknown) => {
    const text = sqlText(query);
    if (text.includes('auth_rate_buckets')) {
      return Promise.resolve([
        { count: opts.passwordBucketCount ?? 1, windowStart: NOW },
      ]);
    }
    return Promise.resolve(opts.claim ? [opts.claim] : []);
  });
  const $executeRaw = jest.fn().mockResolvedValue(1);
  const prisma = {
    userApprovalPin,
    user,
    $queryRaw,
    $executeRaw,
  } as unknown as PrismaService;
  const service = new ApprovalPinService(prisma, () => NOW);
  const claims = () =>
    $queryRaw.mock.calls.filter((c) =>
      sqlText(c[0]).includes('user_approval_pins'),
    );
  const executed = () =>
    ($executeRaw.mock.calls as unknown[][]).map((c) => sqlText(c[0]));
  return { service, userApprovalPin, user, $queryRaw, claims, executed };
}

const hashOf = (plain: string) => bcrypt.hash(plain, 4);

describe('ApprovalPinService.setPin (S3)', () => {
  it('stores a bcrypt hash, resets the counter, stamps pinSetAt and returns only the status', async () => {
    const h = harness({
      user: { hashedPassword: await hashOf('current-pass'), isActive: true },
    });
    const result = await h.service.setPin('u1', 'current-pass', '123456');
    expect(result).toEqual({
      hasPin: true,
      lockedUntil: null,
      pinSetAt: NOW.toISOString(),
    });
    const args = (h.userApprovalPin.upsert.mock.calls as unknown[][])[0][0] as {
      where: { userId: string };
      create: { userId: string; pinHash: string; pinSetAt: Date };
      update: {
        pinHash: string;
        failedAttempts: number;
        lockedUntil: null;
        pinSetAt: Date;
      };
    };
    expect(args.where).toEqual({ userId: 'u1' });
    expect(args.create.pinHash).not.toContain('123456');
    await expect(bcrypt.compare('123456', args.create.pinHash)).resolves.toBe(
      true,
    );
    expect(args.create.pinSetAt).toEqual(NOW);
    expect(args.update).toMatchObject({
      failedAttempts: 0,
      lockedUntil: null,
      pinSetAt: NOW,
    });
    expect(JSON.stringify(result)).not.toContain(args.create.pinHash);
  });

  it('refuses a wrong current password without touching the PIN', async () => {
    const h = harness({
      user: { hashedPassword: await hashOf('current-pass'), isActive: true },
    });
    await expect(
      h.service.setPin('u1', 'wrong-pass', '1234'),
    ).rejects.toMatchObject({ code: 'CURRENT_PASSWORD_INVALID' });
    expect(h.userApprovalPin.upsert).not.toHaveBeenCalled();
  });

  it('refuses an unknown or inactive user the same way', async () => {
    for (const user of [
      null,
      { hashedPassword: await hashOf('current-pass'), isActive: false },
    ]) {
      const h = harness({ user });
      await expect(
        h.service.setPin('u1', 'current-pass', '1234'),
      ).rejects.toMatchObject({ code: 'CURRENT_PASSWORD_INVALID' });
      expect(h.userApprovalPin.upsert).not.toHaveBeenCalled();
    }
  });

  it('refuses a malformed PIN', async () => {
    const h = harness({
      user: { hashedPassword: await hashOf('current-pass'), isActive: true },
    });
    await expect(
      h.service.setPin('u1', 'current-pass', '12'),
    ).rejects.toMatchObject({ code: 'APPROVAL_PIN_FORMAT_INVALID' });
  });

  it('throttles wrong current passwords per user: 429 APPROVAL_PIN_PASSWORD_RATE_LIMITED before comparing', async () => {
    const h = harness({
      user: { hashedPassword: await hashOf('current-pass'), isActive: true },
      passwordBucketCount: APPROVAL_PIN_PASSWORD_MAX_FAILURES + 1,
    });
    const error = (await h.service
      .setPin('u1', 'current-pass', '1234')
      .catch((e: unknown) => e)) as HttpException;
    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({
      code: 'APPROVAL_PIN_PASSWORD_RATE_LIMITED',
      retryAfter: expect.any(Number) as number,
    });
    expect(h.user.findUnique).not.toHaveBeenCalled();
    expect(h.userApprovalPin.upsert).not.toHaveBeenCalled();
  });

  it('a right current password refunds its claimed attempt (only wrong ones count)', async () => {
    const h = harness({
      user: { hashedPassword: await hashOf('current-pass'), isActive: true },
    });
    await h.service.setPin('u1', 'current-pass', '1234');
    expect(h.executed().some((sql) => sql.includes('auth_rate_buckets'))).toBe(
      true,
    );

    const wrong = harness({
      user: { hashedPassword: await hashOf('current-pass'), isActive: true },
    });
    await wrong.service.setPin('u1', 'nope-pass', '1234').catch(() => null);
    expect(
      wrong.executed().some((sql) => sql.includes('auth_rate_buckets')),
    ).toBe(false);
  });
});

describe('ApprovalPinService.status (S3)', () => {
  it('reports no PIN', async () => {
    const h = harness({ pinRow: null });
    await expect(h.service.status('u1')).resolves.toEqual({
      hasPin: false,
      lockedUntil: null,
      pinSetAt: null,
    });
  });

  it('reports an active lock and pinSetAt, never the hash, the counter or updatedAt', async () => {
    const lockedUntil = new Date(NOW.getTime() + 60_000);
    const pinSetAt = new Date('2026-12-01T09:00:00.000Z');
    const h = harness({ pinRow: { lockedUntil, pinSetAt } });
    await expect(h.service.status('u1')).resolves.toEqual({
      hasPin: true,
      lockedUntil: lockedUntil.toISOString(),
      pinSetAt: pinSetAt.toISOString(),
    });
  });

  it('hides an expired lock', async () => {
    const h = harness({
      pinRow: { lockedUntil: new Date(NOW.getTime() - 1) },
    });
    await expect(h.service.status('u1')).resolves.toMatchObject({
      lockedUntil: null,
    });
  });
});

describe('ApprovalPinService.verify (S3, atomic claim)', () => {
  it('claims the attempt BEFORE comparing, then a right PIN resets the streak only when no lock is active', async () => {
    const h = harness({
      claim: {
        pinHash: await hashOf('2468'),
        failedAttempts: 4,
        lockedUntil: null,
      },
    });
    await expect(h.service.verify('u1', '2468')).resolves.toBeUndefined();
    expect(h.claims()).toHaveLength(1);
    const claimSql = sqlText(h.claims()[0][0]);
    expect(claimSql).toContain('"failedAttempts" + 1');
    expect(claimSql).toMatch(/"lockedUntil" IS NULL OR "lockedUntil" <=/);
    expect(claimSql).toContain('RETURNING');
    const [reset] = h.executed();
    expect(reset).toContain('"failedAttempts" = 0');
    // Never lifts an active lock (set by a concurrent claim).
    expect(reset).toMatch(/"lockedUntil" IS NULL OR "lockedUntil" <=/);
  });

  it('APPROVAL_PIN_NOT_SET when the approver has no PIN', async () => {
    const h = harness({ claim: null, pinRow: null });
    await expect(h.service.verify('u1', '2468')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_NOT_SET',
    });
  });

  it('APPROVAL_PIN_LOCKED (with unlockAt) when nothing is claimable, without comparing', async () => {
    const lockedUntil = new Date(NOW.getTime() + 5 * 60_000);
    const compare = jest.spyOn(HashedPin.prototype, 'compare');
    try {
      const h = harness({ claim: null, pinRow: { lockedUntil } });
      await expect(h.service.verify('u1', '2468')).rejects.toMatchObject({
        code: 'APPROVAL_PIN_LOCKED',
        details: { unlockAt: lockedUntil.toISOString() },
      });
      expect(compare).not.toHaveBeenCalled();
      expect(h.executed()).toHaveLength(0);
    } finally {
      compare.mockRestore();
    }
  });

  it('a wrong PIN keeps the claimed failure and reports the remaining attempts from the claimed counter', async () => {
    const h = harness({
      claim: {
        pinHash: await hashOf('2468'),
        failedAttempts: 2,
        lockedUntil: null,
      },
    });
    await expect(h.service.verify('u1', '1357')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_INVALID',
      details: { remainingAttempts: APPROVAL_PIN_MAX_FAILED_ATTEMPTS - 2 },
    });
    expect(h.claims()).toHaveLength(1);
    expect(h.executed()).toHaveLength(0);
  });

  it('the wrong attempt whose claim reached the limit answers APPROVAL_PIN_LOCKED for 15 minutes', async () => {
    const unlockAt = new Date(
      NOW.getTime() + APPROVAL_PIN_LOCK_MINUTES * 60_000,
    );
    const h = harness({
      claim: {
        pinHash: await hashOf('2468'),
        failedAttempts: APPROVAL_PIN_MAX_FAILED_ATTEMPTS,
        lockedUntil: unlockAt,
      },
    });
    await expect(h.service.verify('u1', '1357')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_LOCKED',
      details: { unlockAt: unlockAt.toISOString() },
    });
  });

  it('never puts the PIN in an error message or details', async () => {
    const h = harness({
      claim: {
        pinHash: await hashOf('2468'),
        failedAttempts: 1,
        lockedUntil: null,
      },
    });
    const error = (await h.service
      .verify('u1', '975310')
      .catch((e: unknown) => e)) as { message: string; details: unknown };
    expect(error.message).not.toContain('975310');
    expect(JSON.stringify(error.details)).not.toContain('975310');
  });
});

describe('approval PIN policy (S3)', () => {
  it('locks after 5 consecutive failures for 15 minutes', () => {
    expect(APPROVAL_PIN_MAX_FAILED_ATTEMPTS).toBe(5);
    expect(APPROVAL_PIN_LOCK_MINUTES).toBe(15);
  });
});
