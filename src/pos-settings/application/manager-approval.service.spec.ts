/**
 * pos-manager-approval / T1 (S2, S3) — the approval port used by sales.
 *
 * An approver must (1) be an active user with a membership in the sale's
 * tenant and (2) hold `validate:PriceOverride` there (CASL, any role
 * composition; manage:all implies it) — otherwise APPROVAL_NOT_ALLOWED,
 * checked BEFORE the PIN so a non-approver's PIN counter is never touched.
 * Self-approval is the same rule: the actor may approve their own change
 * only when they hold the permission (and still type their PIN).
 */
import type { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import type { ApprovalPinService } from './approval-pin.service';
import type { PosSettingsService } from './pos-settings.service';
import { ManagerApprovalService } from './manager-approval.service';

function harness(opts: { member: boolean; canApprove: boolean }) {
  const findFirst = jest
    .fn()
    .mockResolvedValue(opts.member ? { id: 'm1' } : null);
  const prisma = {
    tenantMembership: { findFirst },
  } as unknown as PrismaService;
  const can = jest.fn().mockReturnValue(opts.canApprove);
  const createForUser = jest.fn().mockResolvedValue({ can });
  const casl = { createForUser } as unknown as CaslAbilityFactory;
  const pins = {
    verify: jest.fn().mockResolvedValue(undefined),
  };
  const settings = { thresholdPercent: jest.fn().mockResolvedValue(20) };
  const service = new ManagerApprovalService(
    prisma,
    casl,
    pins as unknown as ApprovalPinService,
    settings as unknown as PosSettingsService,
  );
  return { service, findFirst, createForUser, can, pins, settings };
}

describe('ManagerApprovalService (S2/S3)', () => {
  it('reads the tenant threshold', async () => {
    const h = harness({ member: true, canApprove: true });
    await expect(h.service.thresholdPercent('t1')).resolves.toBe(20);
    expect(h.settings.thresholdPercent).toHaveBeenCalledWith('t1');
  });

  it('verifies the PIN of an active member holding validate:PriceOverride', async () => {
    const h = harness({ member: true, canApprove: true });
    await expect(
      h.service.verify({ tenantId: 't1', approverUserId: 'mgr', pin: '1234' }),
    ).resolves.toBeUndefined();
    expect((h.findFirst.mock.calls as unknown[][])[0][0]).toEqual({
      where: { userId: 'mgr', tenantId: 't1', user: { isActive: true } },
      select: { id: true },
    });
    expect(h.createForUser).toHaveBeenCalledWith('mgr', {
      tenantId: 't1',
      isSuperAdmin: false,
    });
    expect(h.can).toHaveBeenCalledWith('validate', 'PriceOverride');
    expect(h.pins.verify).toHaveBeenCalledWith('mgr', '1234');
  });

  it('APPROVAL_NOT_ALLOWED for a non-member (or inactive user), PIN untouched', async () => {
    const h = harness({ member: false, canApprove: true });
    await expect(
      h.service.verify({ tenantId: 't1', approverUserId: 'x', pin: '1234' }),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_ALLOWED' });
    expect(h.pins.verify).not.toHaveBeenCalled();
  });

  it('APPROVAL_NOT_ALLOWED for a member without the permission, PIN untouched', async () => {
    const h = harness({ member: true, canApprove: false });
    await expect(
      h.service.verify({ tenantId: 't1', approverUserId: 'c', pin: '1234' }),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_ALLOWED' });
    expect(h.pins.verify).not.toHaveBeenCalled();
  });

  it('propagates the PIN errors (invalid / locked / not set)', async () => {
    const h = harness({ member: true, canApprove: true });
    const error = Object.assign(new Error('APPROVAL_PIN_INVALID'), {
      code: 'APPROVAL_PIN_INVALID',
    });
    h.pins.verify.mockRejectedValue(error);
    await expect(
      h.service.verify({ tenantId: 't1', approverUserId: 'mgr', pin: '0000' }),
    ).rejects.toBe(error);
  });
});
