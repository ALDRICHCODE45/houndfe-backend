/**
 * pos-manager-approval / T1 (S3) — personal manager PIN.
 *
 * Per USER (not per membership): one PIN for the person wherever they hold
 * `validate:PriceOverride`; the failure counter and lock live on the same
 * row (`user_approval_pins`), so N consecutive wrong PINs lock the PIN in
 * every sucursal for 15 minutes. Setting a PIN requires the current
 * password. The hash, the PIN and the counter state never leave the service
 * except as `{ hasPin, lockedUntil, updatedAt }`.
 */
import * as bcrypt from 'bcrypt';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { ApprovalPinService } from './approval-pin.service';
import {
  APPROVAL_PIN_LOCK_MINUTES,
  APPROVAL_PIN_MAX_FAILED_ATTEMPTS,
} from '../domain/approval-pin-policy';

const NOW = new Date('2026-12-04T12:00:00.000Z');

function harness(opts: {
  pinRow?: {
    pinHash: string;
    failedAttempts: number;
    lockedUntil: Date | null;
    updatedAt?: Date;
  } | null;
  user?: { hashedPassword: string; isActive: boolean } | null;
  failureResult?: { failedAttempts: number; lockedUntil: Date | null };
}) {
  const userApprovalPin = {
    findUnique: jest.fn().mockResolvedValue(opts.pinRow ?? null),
    upsert: jest.fn().mockResolvedValue({
      pinHash: 'h',
      failedAttempts: 0,
      lockedUntil: null,
      updatedAt: NOW,
    }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const user = {
    findUnique: jest.fn().mockResolvedValue(opts.user ?? null),
  };
  const $queryRaw = jest
    .fn()
    .mockResolvedValue(opts.failureResult ? [opts.failureResult] : []);
  const prisma = {
    userApprovalPin,
    user,
    $queryRaw,
  } as unknown as PrismaService;
  const service = new ApprovalPinService(prisma, () => NOW);
  return { service, userApprovalPin, user, $queryRaw };
}

const hashOf = (plain: string) => bcrypt.hash(plain, 4);

describe('ApprovalPinService.setPin (S3)', () => {
  it('stores a bcrypt hash, resets the counter and returns only the status', async () => {
    const h = harness({
      user: { hashedPassword: await hashOf('current-pass'), isActive: true },
    });
    const result = await h.service.setPin('u1', 'current-pass', '123456');
    expect(result).toEqual({
      hasPin: true,
      lockedUntil: null,
      updatedAt: NOW.toISOString(),
    });
    const args = (h.userApprovalPin.upsert.mock.calls as unknown[][])[0][0] as {
      where: { userId: string };
      create: { userId: string; pinHash: string; failedAttempts: number };
      update: { pinHash: string; failedAttempts: number; lockedUntil: null };
    };
    expect(args.where).toEqual({ userId: 'u1' });
    expect(args.create.pinHash).not.toContain('123456');
    await expect(bcrypt.compare('123456', args.create.pinHash)).resolves.toBe(
      true,
    );
    expect(args.update).toMatchObject({ failedAttempts: 0, lockedUntil: null });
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
});

describe('ApprovalPinService.status (S3)', () => {
  it('reports no PIN', async () => {
    const h = harness({ pinRow: null });
    await expect(h.service.status('u1')).resolves.toEqual({
      hasPin: false,
      lockedUntil: null,
      updatedAt: null,
    });
  });

  it('reports an active lock, never the hash or the counter', async () => {
    const lockedUntil = new Date(NOW.getTime() + 60_000);
    const h = harness({
      pinRow: { pinHash: 'x', failedAttempts: 0, lockedUntil, updatedAt: NOW },
    });
    await expect(h.service.status('u1')).resolves.toEqual({
      hasPin: true,
      lockedUntil: lockedUntil.toISOString(),
      updatedAt: NOW.toISOString(),
    });
  });

  it('hides an expired lock', async () => {
    const h = harness({
      pinRow: {
        pinHash: 'x',
        failedAttempts: 0,
        lockedUntil: new Date(NOW.getTime() - 1),
        updatedAt: NOW,
      },
    });
    await expect(h.service.status('u1')).resolves.toMatchObject({
      lockedUntil: null,
    });
  });
});

describe('ApprovalPinService.verify (S3)', () => {
  it('accepts the right PIN and clears a previous failure streak', async () => {
    const h = harness({
      pinRow: {
        pinHash: await hashOf('2468'),
        failedAttempts: 3,
        lockedUntil: null,
      },
    });
    await expect(h.service.verify('u1', '2468')).resolves.toBeUndefined();
    expect(h.userApprovalPin.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      data: { failedAttempts: 0, lockedUntil: null },
    });
    expect(h.$queryRaw).not.toHaveBeenCalled();
  });

  it('accepts the right PIN without a write when there is no streak', async () => {
    const h = harness({
      pinRow: {
        pinHash: await hashOf('2468'),
        failedAttempts: 0,
        lockedUntil: null,
      },
    });
    await h.service.verify('u1', '2468');
    expect(h.userApprovalPin.updateMany).not.toHaveBeenCalled();
  });

  it('APPROVAL_PIN_NOT_SET when the approver has no PIN', async () => {
    const h = harness({ pinRow: null });
    await expect(h.service.verify('u1', '2468')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_NOT_SET',
    });
  });

  it('APPROVAL_PIN_LOCKED (with unlockAt) while locked, without comparing', async () => {
    const lockedUntil = new Date(NOW.getTime() + 5 * 60_000);
    const h = harness({
      pinRow: { pinHash: await hashOf('2468'), failedAttempts: 0, lockedUntil },
    });
    await expect(h.service.verify('u1', '2468')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_LOCKED',
      details: { unlockAt: lockedUntil.toISOString() },
    });
    expect(h.$queryRaw).not.toHaveBeenCalled();
  });

  it('a wrong PIN persists the failure atomically and reports the remaining attempts', async () => {
    const h = harness({
      pinRow: {
        pinHash: await hashOf('2468'),
        failedAttempts: 1,
        lockedUntil: null,
      },
      failureResult: { failedAttempts: 2, lockedUntil: null },
    });
    await expect(h.service.verify('u1', '1357')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_INVALID',
      details: { remainingAttempts: APPROVAL_PIN_MAX_FAILED_ATTEMPTS - 2 },
    });
    expect(h.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('the failure that reaches the limit answers APPROVAL_PIN_LOCKED for 15 minutes', async () => {
    const unlockAt = new Date(
      NOW.getTime() + APPROVAL_PIN_LOCK_MINUTES * 60_000,
    );
    const h = harness({
      pinRow: {
        pinHash: await hashOf('2468'),
        failedAttempts: 4,
        lockedUntil: null,
      },
      failureResult: { failedAttempts: 0, lockedUntil: unlockAt },
    });
    await expect(h.service.verify('u1', '1357')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_LOCKED',
      details: { unlockAt: unlockAt.toISOString() },
    });
  });

  it('an expired lock is ignored (timed unlock)', async () => {
    const h = harness({
      pinRow: {
        pinHash: await hashOf('2468'),
        failedAttempts: 0,
        lockedUntil: new Date(NOW.getTime() - 1000),
      },
    });
    await expect(h.service.verify('u1', '2468')).resolves.toBeUndefined();
  });

  it('never puts the PIN in an error message or details', async () => {
    const h = harness({
      pinRow: {
        pinHash: await hashOf('2468'),
        failedAttempts: 0,
        lockedUntil: null,
      },
      failureResult: { failedAttempts: 1, lockedUntil: null },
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
