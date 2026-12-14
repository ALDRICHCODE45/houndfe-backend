/**
 * linked-customers / T12 (S6, doc 76 §9.6) — the `credit.shared` block:
 * totals always (they decide whether the POS sells), the per-sucursal
 * breakdown only of sucursales the person may read, the rest summed into
 * «Otras sucursales». The existing block (this sucursal only) never changes,
 * and the listing read (`readCustomerCreditBlocks`) stays exactly as it was.
 */
import {
  OTHER_BRANCHES_NAME,
  sharedCreditBranches,
  toCreditBlock,
  toSharedCreditBlock,
  type EffectiveCredit,
} from './customer-credit';
import { readCustomerCreditBlocks } from './customer-credit.reader';

const credit = (over: Partial<EffectiveCredit> = {}): EffectiveCredit => ({
  enabled: true,
  limitCents: 200000,
  days: 15,
  note: null,
  source: 'BRANCH',
  ...over,
});

describe('toSharedCreditBlock', () => {
  const totals = { openDebtCents: 150000, overdueDebtCents: 20000 };

  it('availableCents = this sucursal limit − total debt (min 0)', () => {
    expect(toSharedCreditBlock(credit(), totals, [])).toEqual({
      openDebtCents: 150000,
      overdueDebtCents: 20000,
      availableCents: 50000,
      branches: [],
    });
    expect(
      toSharedCreditBlock(credit({ limitCents: 100000 }), totals, [])
        .availableCents,
    ).toBe(0);
  });

  it('no limit → null; credit disabled → 0 (same rules as the block)', () => {
    expect(
      toSharedCreditBlock(credit({ limitCents: null }), totals, [])
        .availableCents,
    ).toBeNull();
    expect(
      toSharedCreditBlock(credit({ enabled: false }), totals, [])
        .availableCents,
    ).toBe(0);
  });

  it('the existing block keeps this sucursal numbers only', () => {
    const block = toCreditBlock(credit(), {
      openDebtCents: 50000,
      overdueDebtCents: 0,
    });
    expect(block).toMatchObject({
      openDebtCents: 50000,
      availableCents: 150000,
    });
    expect(block).not.toHaveProperty('shared');
  });
});

describe('sharedCreditBranches (privacy)', () => {
  it('readable sucursales by name; the others summed into one «Otras sucursales» row with tenantId null', () => {
    expect(
      sharedCreditBranches([
        {
          tenantId: 't-sur',
          name: 'Sur',
          openDebtCents: 10,
          overdueDebtCents: 0,
          readable: false,
        },
        {
          tenantId: 't-centro',
          name: 'Centro',
          openDebtCents: 100000,
          overdueDebtCents: 20000,
          readable: true,
        },
        {
          tenantId: 't-este',
          name: 'Este',
          openDebtCents: 5,
          overdueDebtCents: 5,
          readable: false,
        },
        {
          tenantId: 't-alto',
          name: 'Alto',
          openDebtCents: 1,
          overdueDebtCents: 0,
          readable: true,
        },
      ]),
    ).toEqual([
      {
        tenantId: 't-alto',
        name: 'Alto',
        openDebtCents: 1,
        overdueDebtCents: 0,
      },
      {
        tenantId: 't-centro',
        name: 'Centro',
        openDebtCents: 100000,
        overdueDebtCents: 20000,
      },
      {
        tenantId: null,
        name: OTHER_BRANCHES_NAME,
        openDebtCents: 15,
        overdueDebtCents: 5,
      },
    ]);
    expect(OTHER_BRANCHES_NAME).toBe('Otras sucursales');
  });

  it('no «Otras sucursales» row when every sucursal is readable', () => {
    expect(
      sharedCreditBranches([
        {
          tenantId: 't-centro',
          name: 'Centro',
          openDebtCents: 1,
          overdueDebtCents: 0,
          readable: true,
        },
      ]),
    ).toEqual([
      {
        tenantId: 't-centro',
        name: 'Centro',
        openDebtCents: 1,
        overdueDebtCents: 0,
      },
    ]);
  });
});

describe('readCustomerCreditBlocks (listing / per-branch read) is unchanged', () => {
  it('one settings read + one debt statement, the eight legacy keys, never `shared`', async () => {
    const client = {
      tenantPosSettings: {
        findUnique: jest.fn(() => Promise.resolve(null)),
      },
      $queryRaw: jest.fn(() =>
        Promise.resolve([
          {
            id: 'c-1',
            creditEnabled: null,
            creditLimitCents: 1000,
            creditDays: null,
            creditNote: null,
            openDebtCents: 400n,
            overdueDebtCents: 0n,
          },
        ]),
      ),
    };
    const blocks = await readCustomerCreditBlocks(client as never, {
      tenantId: 't-norte',
      customerIds: ['c-1'],
      overdueBefore: new Date('2026-12-12T06:00:00.000Z'),
    });
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
    expect(client.tenantPosSettings.findUnique).toHaveBeenCalledTimes(1);
    expect(Object.keys(blocks.get('c-1')!).sort()).toEqual(
      [
        'availableCents',
        'days',
        'enabled',
        'limitCents',
        'note',
        'openDebtCents',
        'overdueDebtCents',
        'source',
      ].sort(),
    );
  });
});
