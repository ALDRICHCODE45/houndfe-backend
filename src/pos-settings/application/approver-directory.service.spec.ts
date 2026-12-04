/**
 * pos-manager-approval / T6 (S8) — approver list for the POS approval prompt.
 *
 * Lists the ACTIVE members of the caller's tenant who would pass
 * `ManagerApprovalService.verify`'s approver check: membership in the tenant
 * + `validate:PriceOverride` evaluated by the real `CaslAbilityFactory` rule
 * construction (any role composition; `manage:all` implies it), with
 * `isSuperAdmin: false` exactly like verify (a platform super admin is not an
 * approver by that flag alone). One membership query, no per-user queries.
 * Never exposes the PIN hash, the failure counter or pinSetAt.
 */
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { ApproverDirectoryService } from './approver-directory.service';

type Grant = [action: string, subject: string];
interface Row {
  userId: string;
  name: string;
  pin?: { lockedUntil: Date | null };
  grants: Grant[];
}

const NOW = new Date('2026-12-04T12:00:00.000Z');

function harness(rows: Row[]) {
  const findMany = jest.fn().mockResolvedValue(
    rows.map((r) => ({
      userId: r.userId,
      user: {
        id: r.userId,
        name: r.name,
        approvalPin: r.pin ? { lockedUntil: r.pin.lockedUntil } : null,
      },
      role: {
        permissions: r.grants.map(([action, subject]) => ({
          permission: { action, subject },
        })),
      },
    })),
  );
  const prisma = { tenantMembership: { findMany } } as unknown as PrismaService;
  const service = new ApproverDirectoryService(prisma, () => NOW);
  return { service, findMany };
}

describe('ApproverDirectoryService (S8)', () => {
  it('runs ONE tenant-scoped query over active users, selecting no PIN secrets', async () => {
    const h = harness([]);
    await expect(h.service.list('t1')).resolves.toEqual([]);
    expect(h.findMany).toHaveBeenCalledTimes(1);
    const arg = (h.findMany.mock.calls as unknown[][])[0][0] as {
      where: unknown;
      select: { user: { select: { approvalPin: { select: object } } } };
    };
    expect(arg.where).toEqual({ tenantId: 't1', user: { isActive: true } });
    expect(arg.select.user.select.approvalPin.select).toEqual({
      lockedUntil: true,
    });
    expect(JSON.stringify(arg)).not.toMatch(/pinHash|failedAttempts|pinSetAt/);
  });

  it('returns only members who pass the approver check, sorted by name', async () => {
    const h = harness([
      { userId: 'u-zoe', name: 'Zoe', grants: [['validate', 'PriceOverride']] },
      { userId: 'u-cash', name: 'Cajero', grants: [['update', 'Sale']] },
      {
        userId: 'u-ana',
        name: 'Ana',
        pin: { lockedUntil: null },
        grants: [['validate', 'PriceOverride']],
      },
      { userId: 'u-boss', name: 'Bruno', grants: [['manage', 'all']] },
    ]);
    await expect(h.service.list('t1')).resolves.toEqual([
      { id: 'u-ana', name: 'Ana', hasPin: true, lockedUntil: null },
      { id: 'u-boss', name: 'Bruno', hasPin: false, lockedUntil: null },
      { id: 'u-zoe', name: 'Zoe', hasPin: false, lockedUntil: null },
    ]);
  });

  it('merges the permissions of several memberships (roles) of one user, without duplicating them', async () => {
    const h = harness([
      { userId: 'u1', name: 'Mixta', grants: [['update', 'Sale']] },
      { userId: 'u1', name: 'Mixta', grants: [['validate', 'PriceOverride']] },
      { userId: 'u2', name: 'Solo', grants: [['update', 'Sale']] },
      { userId: 'u2', name: 'Solo', grants: [['read', 'Sale']] },
    ]);
    await expect(h.service.list('t1')).resolves.toEqual([
      { id: 'u1', name: 'Mixta', hasPin: false, lockedUntil: null },
    ]);
  });

  it('shows lockedUntil only while the lock is in the future', async () => {
    const future = new Date(NOW.getTime() + 60_000);
    const past = new Date(NOW.getTime() - 60_000);
    const h = harness([
      {
        userId: 'a',
        name: 'A',
        pin: { lockedUntil: future },
        grants: [['validate', 'PriceOverride']],
      },
      {
        userId: 'b',
        name: 'B',
        pin: { lockedUntil: past },
        grants: [['validate', 'PriceOverride']],
      },
      {
        userId: 'c',
        name: 'C',
        pin: { lockedUntil: NOW },
        grants: [['validate', 'PriceOverride']],
      },
    ]);
    await expect(h.service.list('t1')).resolves.toEqual([
      { id: 'a', name: 'A', hasPin: true, lockedUntil: future.toISOString() },
      { id: 'b', name: 'B', hasPin: true, lockedUntil: null },
      { id: 'c', name: 'C', hasPin: true, lockedUntil: null },
    ]);
  });

  it('returns exactly { id, name, hasPin, lockedUntil } per approver', async () => {
    const h = harness([
      {
        userId: 'a',
        name: 'A',
        pin: { lockedUntil: null },
        grants: [['validate', 'PriceOverride']],
      },
    ]);
    const [approver] = await h.service.list('t1');
    expect(Object.keys(approver).sort()).toEqual([
      'hasPin',
      'id',
      'lockedUntil',
      'name',
    ]);
  });

  it('returns [] without a tenant context (super admin outside a branch) and runs no query', async () => {
    const h = harness([]);
    await expect(h.service.list(null)).resolves.toEqual([]);
    expect(h.findMany).not.toHaveBeenCalled();
  });
});
