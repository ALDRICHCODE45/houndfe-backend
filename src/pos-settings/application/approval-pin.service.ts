/**
 * pos-manager-approval / T1 (S3) — personal manager approval PIN.
 *
 * Scope: per USER (`user_approval_pins.userId`), not per membership. A person
 * has one PIN wherever they hold `validate:PriceOverride`, and the failure
 * streak / lock is shared across sucursales (a brute force cannot be spread
 * over several tenants).
 *
 * Security notes:
 *   - Stored as a bcrypt hash (`HashedPin`, cost 10); verified with
 *     `bcrypt.compare` (constant-time hash comparison).
 *   - Setting / changing the PIN requires the user's CURRENT password
 *     (`HashedPassword.compare`); an unknown/inactive user and a wrong
 *     password fail identically (`CURRENT_PASSWORD_INVALID`).
 *   - 5 consecutive wrong PINs lock the PIN for 15 minutes. The failure is
 *     persisted with ONE atomic UPDATE on the base client (never inside the
 *     caller's sale transaction, so the rejected request cannot roll it back;
 *     concurrent wrong PINs cannot lose increments or lift an active lock).
 *   - The PIN, its hash and the counter never leave this service: callers see
 *     `{ hasPin, lockedUntil, updatedAt }` or an error code. Nothing here logs.
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { HashedPassword } from '../../auth/domain/value-objects/hashed-password.value-object';
import { HashedPin } from '../../auth/domain/value-objects/hashed-pin.value-object';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  APPROVAL_PIN_MAX_FAILED_ATTEMPTS,
  isLocked,
  lockUntilFrom,
} from '../domain/approval-pin-policy';
import {
  ApprovalPinInvalidError,
  ApprovalPinLockedError,
  ApprovalPinNotSetError,
  CurrentPasswordInvalidError,
} from '../domain/manager-approval.errors';

export const APPROVAL_PIN_CLOCK = Symbol('APPROVAL_PIN_CLOCK');

export interface ApprovalPinStatus {
  hasPin: boolean;
  /** ISO timestamp while the PIN is locked, otherwise null. */
  lockedUntil: string | null;
  updatedAt: string | null;
}

@Injectable()
export class ApprovalPinService {
  private readonly now: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(APPROVAL_PIN_CLOCK) clock?: () => Date,
  ) {
    this.now = clock ?? (() => new Date());
  }

  async status(userId: string): Promise<ApprovalPinStatus> {
    const row = await this.prisma.userApprovalPin.findUnique({
      where: { userId },
    });
    if (!row) return { hasPin: false, lockedUntil: null, updatedAt: null };
    return {
      hasPin: true,
      lockedUntil: isLocked(row.lockedUntil, this.now())
        ? row.lockedUntil!.toISOString()
        : null,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async setPin(
    userId: string,
    currentPassword: string,
    pin: string,
  ): Promise<ApprovalPinStatus> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { hashedPassword: true, isActive: true },
    });
    const passwordOk =
      user !== null &&
      user.isActive &&
      (await HashedPassword.fromPersistence(user.hashedPassword).compare(
        currentPassword,
      ));
    if (!passwordOk) throw new CurrentPasswordInvalidError();

    const pinHash = (await HashedPin.fromPlain(pin)).value;
    const row = await this.prisma.userApprovalPin.upsert({
      where: { userId },
      create: { userId, pinHash, failedAttempts: 0, lockedUntil: null },
      update: { pinHash, failedAttempts: 0, lockedUntil: null },
    });
    return {
      hasPin: true,
      lockedUntil: null,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /**
   * Resolves when `pin` is the user's PIN; otherwise throws
   * APPROVAL_PIN_NOT_SET / APPROVAL_PIN_LOCKED {unlockAt} /
   * APPROVAL_PIN_INVALID {remainingAttempts}.
   */
  async verify(userId: string, pin: string): Promise<void> {
    const row = await this.prisma.userApprovalPin.findUnique({
      where: { userId },
    });
    if (!row) throw new ApprovalPinNotSetError();
    const now = this.now();
    if (isLocked(row.lockedUntil, now)) {
      throw new ApprovalPinLockedError(row.lockedUntil!);
    }

    if (await HashedPin.fromPersistence(row.pinHash).compare(pin)) {
      if (row.failedAttempts > 0 || row.lockedUntil !== null) {
        await this.prisma.userApprovalPin.updateMany({
          where: { userId },
          data: { failedAttempts: 0, lockedUntil: null },
        });
      }
      return;
    }

    const after = await this.recordFailure(userId, now);
    if (after && isLocked(after.lockedUntil, now)) {
      throw new ApprovalPinLockedError(after.lockedUntil!);
    }
    throw new ApprovalPinInvalidError(
      Math.max(
        0,
        APPROVAL_PIN_MAX_FAILED_ATTEMPTS - (after?.failedAttempts ?? 0),
      ),
    );
  }

  /**
   * One atomic UPDATE (every SET expression reads the OLD row):
   *   - an active lock (set by a concurrent request) is kept as is;
   *   - otherwise the streak grows by one, and reaching the limit locks the
   *     PIN until now + 15 min and restarts the streak at 0.
   */
  private async recordFailure(
    userId: string,
    now: Date,
  ): Promise<{ failedAttempts: number; lockedUntil: Date | null } | null> {
    // `timestamp(3)` columns hold UTC (Prisma convention): pin the parameters
    // to UTC so the comparison never depends on the session TimeZone.
    const nowUtc = Prisma.sql`(${now}::timestamptz AT TIME ZONE 'UTC')`;
    const lockUntilUtc = Prisma.sql`(${lockUntilFrom(now)}::timestamptz AT TIME ZONE 'UTC')`;
    const rows = await this.prisma.$queryRaw<
      Array<{ failedAttempts: number; lockedUntil: Date | null }>
    >(Prisma.sql`
      UPDATE "user_approval_pins"
      SET
        "failedAttempts" = CASE
          WHEN "lockedUntil" > ${nowUtc} THEN "failedAttempts"
          WHEN "failedAttempts" + 1 >= ${APPROVAL_PIN_MAX_FAILED_ATTEMPTS} THEN 0
          ELSE "failedAttempts" + 1
        END,
        "lockedUntil" = CASE
          WHEN "lockedUntil" > ${nowUtc} THEN "lockedUntil"
          WHEN "failedAttempts" + 1 >= ${APPROVAL_PIN_MAX_FAILED_ATTEMPTS} THEN ${lockUntilUtc}
          ELSE NULL
        END,
        "updatedAt" = ${nowUtc}
      WHERE "userId" = ${userId}
      RETURNING "failedAttempts", "lockedUntil"
    `);
    return rows[0] ?? null;
  }
}
