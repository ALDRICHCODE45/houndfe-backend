/**
 * linked-customers / T13b (S6, doc 76 §9.8) — net of the inter-branch store
 * credit account. Per directed pair X→Y: Σ USE − Σ REVERSAL − Σ SETTLEMENT;
 * a pair nets both directions (Centro using Norte's credit reduces what
 * Norte owes Centro); the side with a positive net is the debtor.
 */
import {
  directedNet,
  netBalances,
  netOwed,
  pairLockKey,
} from './inter-branch-balances';

describe('directedNet', () => {
  it('USE adds, REVERSAL and SETTLEMENT subtract', () => {
    expect(
      directedNet([
        { kind: 'USE', amountCents: 2000 },
        { kind: 'USE', amountCents: 500 },
        { kind: 'REVERSAL', amountCents: 500 },
        { kind: 'SETTLEMENT', amountCents: 1200 },
      ]),
    ).toBe(800);
  });
});

describe('netBalances / netOwed', () => {
  const sums = [
    { debtorTenantId: 'norte', creditorTenantId: 'centro', netCents: 20000 },
    { debtorTenantId: 'centro', creditorTenantId: 'norte', netCents: 3000 },
    { debtorTenantId: 'sur', creditorTenantId: 'centro', netCents: 0 },
    { debtorTenantId: 'este', creditorTenantId: 'sur', netCents: -700 },
  ];

  it('one row per pair with a positive net, oriented debtor → creditor; settled pairs omitted', () => {
    expect(netBalances(sums)).toEqual([
      { debtorTenantId: 'norte', creditorTenantId: 'centro', netCents: 17000 },
      // a reversal after a settlement: the creditor now owes the debtor
      { debtorTenantId: 'sur', creditorTenantId: 'este', netCents: 700 },
    ]);
  });

  it('netOwed is signed from the asked debtor (bigint sums accepted)', () => {
    expect(netOwed(sums, 'norte', 'centro')).toBe(17000);
    expect(netOwed(sums, 'centro', 'norte')).toBe(-17000);
    expect(
      netOwed(
        [{ debtorTenantId: 'a', creditorTenantId: 'b', netCents: BigInt(5) }],
        'a',
        'b',
      ),
    ).toBe(5);
    expect(netOwed([], 'a', 'b')).toBe(0);
  });
});

describe('pairLockKey', () => {
  it('is the same for both directions of a pair', () => {
    expect(pairLockKey('norte', 'centro')).toBe(pairLockKey('centro', 'norte'));
    expect(pairLockKey('a', 'b')).toBe('inter-branch-store-credit:a:b');
  });
});
