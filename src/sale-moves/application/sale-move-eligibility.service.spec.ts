import { NotFoundException } from '@nestjs/common';
import { SaleMoveEligibility } from './sale-move-eligibility.service';
import {
  NORTE,
  ORIGIN,
  SUR,
  USER,
  fakeAuthority,
  fakeReader,
  world,
  type FakeWorld,
} from './test-support/move-fakes';

const service = (w: FakeWorld) =>
  new SaleMoveEligibility(fakeReader(w), fakeAuthority(w));
const codes = (list: { code: string }[]) => list.map((b) => b.code);

describe('SaleMoveEligibility (doc 79 §2)', () => {
  it('lists the member branches with move:Sale (not the current one), each with its till verdict', async () => {
    const view = await service(world()).evaluate(USER, ORIGIN, 'sale-1');
    expect(view).toEqual({
      canMove: true,
      blockers: [],
      warnings: [],
      targets: [
        { tenantId: NORTE, name: 'Norte', canMoveHere: true, blockers: [] },
        {
          tenantId: SUR,
          name: 'Sur',
          canMoveHere: false,
          blockers: [
            {
              code: 'NO_OPEN_TILL_AT_TARGET',
              message: expect.stringContaining('caja abierta') as string,
            },
          ],
        },
      ],
    });
  });

  it('omits member branches without move:Sale and inactive ones', async () => {
    const view = await service(
      world({
        grants: {
          [ORIGIN]: [['move', 'Sale']],
          [NORTE]: [['read', 'Sale']],
          [SUR]: [['move', 'Sale']],
        },
        memberships: { [ORIGIN]: true, [NORTE]: true, [SUR]: false },
      }),
    ).evaluate(USER, ORIGIN, 'sale-1');
    expect(view.targets).toEqual([]);
    expect(view.canMove).toBe(false);
  });

  it('manage:Sale implies move:Sale (CASL), like every other Sale action', async () => {
    const view = await service(
      world({
        grants: {
          [ORIGIN]: [['manage', 'Sale']],
          [NORTE]: [['manage', 'Sale']],
        },
      }),
    ).evaluate(USER, ORIGIN, 'sale-1');
    expect(view.blockers).toEqual([]);
    expect(view.targets.map((t) => t.tenantId)).toEqual([NORTE]);
  });

  it('sale blockers come from the facts; NO_PERMISSION without move:Sale in the origin', async () => {
    const view = await service(
      world({
        facts: { refundCount: 1 },
        grants: { [ORIGIN]: [['read', 'Sale']], [NORTE]: [['move', 'Sale']] },
      }),
    ).evaluate(USER, ORIGIN, 'sale-1');
    expect(codes(view.blockers)).toEqual(['HAS_REFUNDS', 'NO_PERMISSION']);
    expect(view.canMove).toBe(false);
  });

  it('T3 — the money in a closed (or frozen) till warns POST_CLOSE_CORRECTION in words; it never blocks', async () => {
    const view = await service(
      world({
        originTill: {
          cashSessionId: 'cs-old',
          status: 'CLOSED',
          frozenAt: new Date(),
          registerName: 'Caja 2',
          anyClosed: true,
        },
      }),
    ).evaluate(USER, ORIGIN, 'sale-1');
    expect(view.canMove).toBe(true);
    expect(view.blockers).toEqual([]);
    expect(view.warnings).toEqual([
      {
        code: 'POST_CLOSE_CORRECTION',
        message: expect.stringContaining('corte') as string,
      },
    ]);
    const open = await service(
      world({
        originTill: {
          cashSessionId: 'cs',
          status: 'OPEN',
          frozenAt: null,
          registerName: 'Caja 1',
          anyClosed: false,
        },
      }),
    ).evaluate(USER, ORIGIN, 'sale-1');
    expect(open.warnings).toEqual([]);
  });

  // move-sale / T4 (L23) — the origin branch's age limit for correcting a
  // closed / frozen till (default 30 days; null = no limit).
  describe('closed till age limit (L23)', () => {
    const DAY = 86_400_000;
    const NOW = new Date('2026-12-14T18:00:00.000Z');
    const closedTill = (daysAgo: number) => ({
      cashSessionId: 'cs-old',
      status: 'CLOSED',
      frozenAt: new Date(NOW.getTime() - daysAgo * DAY - DAY),
      registerName: 'Caja 2',
      anyClosed: true,
      oldestClosedAt: new Date(NOW.getTime() - daysAgo * DAY),
    });

    it('a till closed 31 days ago blocks CLOSED_TILL_TOO_OLD (default 30)', async () => {
      const w = world({ originTill: closedTill(31) });
      const view = await service(w).evaluate(
        USER,
        ORIGIN,
        'sale-1',
        undefined,
        NOW,
      );
      expect(codes(view.blockers)).toEqual(['CLOSED_TILL_TOO_OLD']);
      expect(view.canMove).toBe(false);
    });

    it('within 30 days it is allowed (a POST_CLOSE_CORRECTION warning only)', async () => {
      const view = await service(
        world({ originTill: closedTill(29) }),
      ).evaluate(USER, ORIGIN, 'sale-1', undefined, NOW);
      expect(view.blockers).toEqual([]);
      expect(codes(view.warnings)).toEqual(['POST_CLOSE_CORRECTION']);
    });

    it('reads the limit of the ORIGIN branch: a longer one allows it, null = no limit', async () => {
      const w = world({
        originTill: closedTill(200),
        closedTillMaxDays: { [ORIGIN]: 365, [NORTE]: 1 },
      });
      const reader = fakeReader(w);
      const view = await new SaleMoveEligibility(
        reader,
        fakeAuthority(w),
      ).evaluate(USER, ORIGIN, 'sale-1', NORTE, NOW);
      expect(view.blockers).toEqual([]);
      expect(reader.calls).toContain(`closedTillMaxDays:${ORIGIN}`);
      expect(reader.calls).not.toContain(`closedTillMaxDays:${NORTE}`);
      const none = await service(
        world({
          originTill: closedTill(5000),
          closedTillMaxDays: { [ORIGIN]: null },
        }),
      ).evaluate(USER, ORIGIN, 'sale-1', undefined, NOW);
      expect(none.blockers).toEqual([]);
    });

    it('an OPEN till never reads the limit', async () => {
      const w = world({
        originTill: {
          cashSessionId: 'cs',
          status: 'OPEN',
          frozenAt: null,
          registerName: 'Caja 1',
          anyClosed: false,
          oldestClosedAt: null,
        },
      });
      const reader = fakeReader(w);
      await new SaleMoveEligibility(reader, fakeAuthority(w)).evaluate(
        USER,
        ORIGIN,
        'sale-1',
        undefined,
        NOW,
      );
      expect(reader.calls.some((c) => c.startsWith('closedTillMaxDays'))).toBe(
        false,
      );
    });
  });

  it('404 SALE_NOT_FOUND for a sale of another branch (tenant filter)', async () => {
    await expect(
      service(world()).evaluate(USER, NORTE, 'sale-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('with targetTenantId', () => {
    it('a clear target → canMove and its verdict', async () => {
      const view = await service(world()).evaluate(
        USER,
        ORIGIN,
        'sale-1',
        NORTE,
      );
      expect(view.canMove).toBe(true);
      expect(view.target).toEqual({
        tenantId: NORTE,
        name: 'Norte',
        canMoveHere: true,
        blockers: [],
      });
    });

    it('SAME_BRANCH', async () => {
      const view = await service(world()).evaluate(
        USER,
        ORIGIN,
        'sale-1',
        ORIGIN,
      );
      expect(codes(view.target!.blockers)).toEqual(['SAME_BRANCH']);
      expect(view.canMove).toBe(false);
    });

    it('NOT_A_MEMBER (unknown or foreign branch) never reveals a name', async () => {
      const view = await service(
        world({
          names: {
            [ORIGIN]: 'Centro',
            [NORTE]: 'Norte',
            [SUR]: 'Sur',
            oeste: 'Oeste',
          },
        }),
      ).evaluate(USER, ORIGIN, 'sale-1', 'oeste');
      expect(view.target).toEqual({
        tenantId: 'oeste',
        name: null,
        canMoveHere: false,
        blockers: [
          { code: 'NOT_A_MEMBER', message: 'No eres miembro de esa sucursal.' },
        ],
      });
    });

    it('TARGET_INACTIVE', async () => {
      const view = await service(
        world({
          memberships: { [ORIGIN]: true, [NORTE]: false },
        }),
      ).evaluate(USER, ORIGIN, 'sale-1', NORTE);
      expect(codes(view.target!.blockers)).toEqual(['TARGET_INACTIVE']);
    });

    it('NO_PERMISSION there', async () => {
      const view = await service(
        world({
          grants: { [ORIGIN]: [['move', 'Sale']], [NORTE]: [['read', 'Sale']] },
        }),
      ).evaluate(USER, ORIGIN, 'sale-1', NORTE);
      expect(codes(view.target!.blockers)).toEqual(['NO_PERMISSION']);
      expect(view.canMove).toBe(false);
    });

    it('NO_OPEN_TILL_AT_TARGET', async () => {
      const view = await service(world()).evaluate(USER, ORIGIN, 'sale-1', SUR);
      expect(codes(view.target!.blockers)).toEqual(['NO_OPEN_TILL_AT_TARGET']);
      expect(view.canMove).toBe(false);
    });

    it('a sale blocker wins over a clear target', async () => {
      const view = await service(
        world({ facts: { storeCreditPaymentCount: 1 } }),
      ).evaluate(USER, ORIGIN, 'sale-1', NORTE);
      expect(view.target!.canMoveHere).toBe(true);
      expect(view.canMove).toBe(false);
    });
  });
});
