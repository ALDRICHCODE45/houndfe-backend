/**
 * pos-manager-approval / T1 (S1, S3) — PostgreSQL integration of the POS
 * settings, the personal approval PIN (persisted lockout) and the approver
 * check (real CaslAbilityFactory over real roles / memberships).
 *
 * Every test owns a fresh tenant and users (no truncation of shared rows).
 */
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { HashedPin } from '../auth/domain/value-objects/hashed-pin.value-object';
import {
  ApprovalPinService,
  approvalPinPasswordBucketKey,
} from './application/approval-pin.service';
import { ManagerApprovalService } from './application/manager-approval.service';
import { PosSettingsService } from './application/pos-settings.service';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('POS manager approval settings + PIN (PostgreSQL)', () => {
  let db: PrismaClient;
  let settings: PosSettingsService;
  const ownedTenants: string[] = [];
  const ownedUsers: string[] = [];
  const ownedPermissions: string[] = [];
  let clockNow = new Date('2026-12-04T12:00:00.000Z');
  let pins: ApprovalPinService;
  let approvals: ManagerApprovalService;

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[pos-settings]');
    db = new PrismaClient();
    const prisma = db as unknown as PrismaService;
    settings = new PosSettingsService(prisma);
    pins = new ApprovalPinService(prisma, () => clockNow);
    approvals = new ManagerApprovalService(
      prisma,
      new CaslAbilityFactory(prisma),
      pins,
      settings,
    );
  });

  afterAll(async () => {
    await db.authRateBucket.deleteMany({
      where: { key: { in: ownedUsers.map(approvalPinPasswordBucketKey) } },
    });
    await db.tenant.deleteMany({ where: { id: { in: ownedTenants } } });
    await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
    await db.permission.deleteMany({ where: { id: { in: ownedPermissions } } });
    await db.$disconnect();
  });

  async function tenant() {
    const id = randomUUID();
    ownedTenants.push(id);
    await db.tenant.create({ data: { id, name: 'POS approval', slug: id } });
    return id;
  }

  async function user(password = 'current-pass') {
    const id = randomUUID();
    ownedUsers.push(id);
    await db.user.create({
      data: {
        id,
        name: 'Gerente',
        email: `${id}@pos-approval.invalid`,
        hashedPassword: await bcrypt.hash(password, 4),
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

  // ───────────────────────────────── S1 ─────────────────────────────────

  it('S1 — defaults to null, stores 1–99 and null, per tenant', async () => {
    const t1 = await tenant();
    const t2 = await tenant();
    const actor = await user();
    await expect(settings.get(t1)).resolves.toEqual({
      manualPriceManagerApprovalPercent: null,
      // reserved-stock / T1 — historic behaviour by default.
      stockDeductionMode: 'AT_SALE',
      reservedStockPolicy: 'BLOCK',
      // customer-credit / T1 (S1) — nothing changes until configured.
      defaultCreditDays: 15,
      defaultCreditLimitCents: null,
      creditOverLimitPolicy: 'WARN',
      creditOverduePolicy: 'OFF',
      // customer-credit / T2 (S8) — customer reminders OFF by default.
      creditRemindersEnabled: false,
      creditReminderOffsetsDays: [-3, 0, 7],
      // bot-sale-cancel / T2 — defaults.
      botCancelMode: 'INSTANT',
      botCancelApprovalThresholdCents: null,
      botCancelApprovalReminderHours: 24,
      refundDeductionPolicy: { type: 'NONE', percent: null },
      // move-sale / T4 (L23) — 30 days after the cut by default.
      saleMoveClosedTillCorrectionMaxDays: 30,
      updatedAt: null,
    });
    await settings.put(t1, actor, { manualPriceManagerApprovalPercent: 15 });
    await expect(settings.thresholdPercent(t1)).resolves.toBe(15);
    await expect(settings.thresholdPercent(t2)).resolves.toBe(null);
    await settings.put(t1, actor, { manualPriceManagerApprovalPercent: null });
    await expect(settings.get(t1)).resolves.toMatchObject({
      manualPriceManagerApprovalPercent: null,
    });
    const row = await db.tenantPosSettings.findUnique({
      where: { tenantId: t1 },
    });
    expect(row?.updatedById).toBe(actor);
  });

  it('S1 — the database CHECK refuses an out-of-range threshold', async () => {
    const t1 = await tenant();
    await expect(
      db.tenantPosSettings.create({
        data: { tenantId: t1, manualPriceManagerApprovalPercent: 100 },
      }),
    ).rejects.toBeInstanceOf(Prisma.PrismaClientUnknownRequestError);
  });

  it('move-sale L23 — saleMoveClosedTillCorrectionMaxDays: default 30, stored per tenant, null = no limit, omitted keeps it, CHECK 0..3650', async () => {
    const t1 = await tenant();
    const t2 = await tenant();
    const actor = await user();
    await settings.put(t1, actor, {
      manualPriceManagerApprovalPercent: null,
      saleMoveClosedTillCorrectionMaxDays: 7,
    });
    await expect(settings.get(t1)).resolves.toMatchObject({
      saleMoveClosedTillCorrectionMaxDays: 7,
    });
    await expect(settings.get(t2)).resolves.toMatchObject({
      saleMoveClosedTillCorrectionMaxDays: 30,
    });
    // Omitted = unchanged.
    await settings.put(t1, actor, { manualPriceManagerApprovalPercent: 10 });
    await expect(settings.get(t1)).resolves.toMatchObject({
      saleMoveClosedTillCorrectionMaxDays: 7,
    });
    await settings.put(t1, actor, {
      manualPriceManagerApprovalPercent: null,
      saleMoveClosedTillCorrectionMaxDays: null,
    });
    await expect(settings.get(t1)).resolves.toMatchObject({
      saleMoveClosedTillCorrectionMaxDays: null,
    });
    // A first row created by another PUT keeps the default.
    await settings.put(t2, actor, { manualPriceManagerApprovalPercent: 5 });
    await expect(settings.get(t2)).resolves.toMatchObject({
      saleMoveClosedTillCorrectionMaxDays: 30,
    });
    await expect(
      db.tenantPosSettings.update({
        where: { tenantId: t1 },
        data: { saleMoveClosedTillCorrectionMaxDays: 3651 },
      }),
    ).rejects.toBeInstanceOf(Prisma.PrismaClientUnknownRequestError);
  });

  // ───────────────────────────────── S3 ─────────────────────────────────

  it('S3 — sets a bcrypt PIN with the current password and verifies it', async () => {
    const mgr = await user();
    await expect(pins.setPin(mgr, 'wrong-pass', '1234')).rejects.toMatchObject({
      code: 'CURRENT_PASSWORD_INVALID',
    });
    await expect(pins.status(mgr)).resolves.toMatchObject({ hasPin: false });
    await pins.setPin(mgr, 'current-pass', '1234');
    const row = await db.userApprovalPin.findUniqueOrThrow({
      where: { userId: mgr },
    });
    expect(row.pinHash).not.toContain('1234');
    await expect(bcrypt.compare('1234', row.pinHash)).resolves.toBe(true);
    await expect(pins.verify(mgr, '1234')).resolves.toBeUndefined();
    await expect(pins.status(mgr)).resolves.toMatchObject({
      hasPin: true,
      lockedUntil: null,
    });
  });

  it('S3 — 5 consecutive wrong PINs lock it for 15 minutes (persisted), then a timed unlock', async () => {
    clockNow = new Date('2026-12-04T12:00:00.000Z');
    const mgr = await user();
    await pins.setPin(mgr, 'current-pass', '2468');
    for (const remaining of [4, 3, 2, 1]) {
      await expect(pins.verify(mgr, '1111')).rejects.toMatchObject({
        code: 'APPROVAL_PIN_INVALID',
        details: { remainingAttempts: remaining },
      });
    }
    const unlockAt = new Date(clockNow.getTime() + 15 * 60_000);
    await expect(pins.verify(mgr, '1111')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_LOCKED',
      details: { unlockAt: unlockAt.toISOString() },
    });
    const locked = await db.userApprovalPin.findUniqueOrThrow({
      where: { userId: mgr },
    });
    expect(locked.lockedUntil?.toISOString()).toBe(unlockAt.toISOString());
    expect(locked.failedAttempts).toBe(5);

    // Even the right PIN is refused while locked.
    clockNow = new Date(clockNow.getTime() + 14 * 60_000);
    await expect(pins.verify(mgr, '2468')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_LOCKED',
    });

    // After 15 minutes the PIN works again and the lock is cleared.
    clockNow = new Date(unlockAt.getTime() + 1000);
    await expect(pins.verify(mgr, '2468')).resolves.toBeUndefined();
    const unlocked = await db.userApprovalPin.findUniqueOrThrow({
      where: { userId: mgr },
    });
    expect(unlocked.lockedUntil).toBeNull();
    expect(unlocked.failedAttempts).toBe(0);
  });

  it('S3 — a right PIN resets the streak; setting a new PIN clears a lock', async () => {
    clockNow = new Date('2026-12-04T13:00:00.000Z');
    const mgr = await user();
    await pins.setPin(mgr, 'current-pass', '1357');
    await pins.verify(mgr, '0000').catch(() => undefined);
    await pins.verify(mgr, '0000').catch(() => undefined);
    await pins.verify(mgr, '1357');
    await expect(pins.verify(mgr, '0000')).rejects.toMatchObject({
      details: { remainingAttempts: 4 },
    });
    for (let i = 0; i < 4; i += 1) {
      await pins.verify(mgr, '0000').catch(() => undefined);
    }
    await expect(pins.status(mgr)).resolves.toMatchObject({
      lockedUntil: expect.any(String) as string,
    });
    await pins.setPin(mgr, 'current-pass', '97531');
    await expect(pins.verify(mgr, '97531')).resolves.toBeUndefined();
  });

  it('S3 — concurrent wrong PINs cannot lose increments or lift the lock', async () => {
    clockNow = new Date('2026-12-04T14:00:00.000Z');
    const mgr = await user();
    await pins.setPin(mgr, 'current-pass', '8642');
    const results = await Promise.allSettled(
      Array.from({ length: 7 }, () => pins.verify(mgr, '1111')),
    );
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    const row = await db.userApprovalPin.findUniqueOrThrow({
      where: { userId: mgr },
    });
    expect(row.lockedUntil?.toISOString()).toBe(
      new Date(clockNow.getTime() + 15 * 60_000).toISOString(),
    );
    await expect(pins.verify(mgr, '8642')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_LOCKED',
    });
  });

  it('S3 — a concurrent burst after 4 failures evaluates at most one attempt; the lock holds and the right PIN cannot pass it', async () => {
    clockNow = new Date('2026-12-04T14:30:00.000Z');
    const mgr = await user();
    await pins.setPin(mgr, 'current-pass', '5791');
    for (let i = 0; i < 4; i += 1) {
      await pins.verify(mgr, '0000').catch(() => undefined);
    }
    const compare = jest.spyOn(HashedPin.prototype, 'compare');
    try {
      const burst = Array.from({ length: 8 }, (_, i) =>
        i === 3 ? '5791' : '1111',
      );
      const results = await Promise.allSettled(
        burst.map((pin) => pins.verify(mgr, pin)),
      );
      // Only the 5th (last allowed) attempt may reach the hash comparison.
      expect(compare.mock.calls.length).toBeLessThanOrEqual(1);
      const locked = results.filter(
        (r) =>
          r.status === 'rejected' &&
          (r.reason as { code?: string }).code === 'APPROVAL_PIN_LOCKED',
      );
      expect(locked.length).toBeGreaterThanOrEqual(7);
    } finally {
      compare.mockRestore();
    }
    const row = await db.userApprovalPin.findUniqueOrThrow({
      where: { userId: mgr },
    });
    expect(row.lockedUntil?.toISOString()).toBe(
      new Date(clockNow.getTime() + 15 * 60_000).toISOString(),
    );
    await expect(pins.verify(mgr, '5791')).rejects.toMatchObject({
      code: 'APPROVAL_PIN_LOCKED',
    });
  });

  it('S3 — pinSetAt changes only when the PIN is set (failures, resets and locks keep it)', async () => {
    clockNow = new Date('2026-12-04T16:00:00.000Z');
    const mgr = await user();
    const first = await pins.setPin(mgr, 'current-pass', '2580');
    expect(first.pinSetAt).toBe(clockNow.toISOString());
    const setAt = first.pinSetAt;

    clockNow = new Date('2026-12-04T16:05:00.000Z');
    await pins.verify(mgr, '0000').catch(() => undefined);
    await pins.verify(mgr, '2580');
    for (let i = 0; i < 5; i += 1) {
      await pins.verify(mgr, '0000').catch(() => undefined);
    }
    const status = await pins.status(mgr);
    expect(status.lockedUntil).not.toBeNull();
    expect(status.pinSetAt).toBe(setAt);
    expect(status).not.toHaveProperty('updatedAt');

    clockNow = new Date('2026-12-04T16:10:00.000Z');
    const again = await pins.setPin(mgr, 'current-pass', '0852');
    expect(again.pinSetAt).toBe(clockNow.toISOString());
  });

  it('S3 — wrong current passwords on setPin are throttled per user (429 APPROVAL_PIN_PASSWORD_RATE_LIMITED)', async () => {
    const mgr = await user();
    for (let i = 0; i < 5; i += 1) {
      await expect(
        pins.setPin(mgr, 'wrong-pass', '1234'),
      ).rejects.toMatchObject({ code: 'CURRENT_PASSWORD_INVALID' });
    }
    // Even the right password is refused while the budget is exhausted.
    const error = (await pins
      .setPin(mgr, 'current-pass', '1234')
      .catch((e: unknown) => e)) as {
      getStatus(): number;
      getResponse(): unknown;
    };
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({
      code: 'APPROVAL_PIN_PASSWORD_RATE_LIMITED',
    });
    await expect(pins.status(mgr)).resolves.toMatchObject({ hasPin: false });

    // Right passwords do not consume the budget.
    const other = await user();
    for (let i = 0; i < 7; i += 1) {
      await pins.setPin(other, 'current-pass', '1234');
    }
  });

  // ───────────────────────── approver check (S2/S3) ─────────────────────────

  it('S2/S3 — only an active member holding validate:PriceOverride may approve', async () => {
    clockNow = new Date('2026-12-04T15:00:00.000Z');
    const t1 = await tenant();
    const t2 = await tenant();
    const manager = await user();
    const cashier = await user();
    const outsider = await user();
    await member(t1, manager, [['validate', 'PriceOverride']]);
    await member(t1, cashier, [['update', 'Sale']]);
    await member(t2, outsider, [['validate', 'PriceOverride']]);
    for (const id of [manager, cashier, outsider]) {
      await pins.setPin(id, 'current-pass', '4321');
    }

    await expect(
      approvals.verify({ tenantId: t1, approverUserId: manager, pin: '4321' }),
    ).resolves.toBeUndefined();
    await expect(
      approvals.verify({ tenantId: t1, approverUserId: cashier, pin: '4321' }),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_ALLOWED' });
    await expect(
      approvals.verify({ tenantId: t1, approverUserId: outsider, pin: '4321' }),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_ALLOWED' });
    await expect(
      approvals.verify({
        tenantId: t1,
        approverUserId: randomUUID(),
        pin: '1',
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_ALLOWED' });

    // A non-approver's PIN counter is never touched.
    await approvals
      .verify({ tenantId: t1, approverUserId: cashier, pin: '0000' })
      .catch(() => undefined);
    const cashierPin = await db.userApprovalPin.findUniqueOrThrow({
      where: { userId: cashier },
    });
    expect(cashierPin.failedAttempts).toBe(0);

    // An inactive manager can no longer approve.
    await db.user.update({ where: { id: manager }, data: { isActive: false } });
    await expect(
      approvals.verify({ tenantId: t1, approverUserId: manager, pin: '4321' }),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_ALLOWED' });
  });
});
