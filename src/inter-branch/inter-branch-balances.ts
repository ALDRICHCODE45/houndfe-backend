/**
 * linked-customers / T13b (S6, doc 76 §9.8) — the arithmetic of the
 * inter-branch store credit account. Pure.
 *
 * Direction (T14): a sucursal's store credit balance is its debt to the
 * customer, so when Norte's sale uses the customer's Centro balance, Centro
 * owes Norte (USE rows: debtor = the source sucursal, creditor = the sale's).
 *
 * Per directed pair X→Y (X = debtor of the rows): Σ USE − Σ REVERSAL −
 * Σ SETTLEMENT. A pair of sucursales nets BOTH directions (Norte's sale using
 * Centro's credit is offset by Centro's sale using Norte's credit), so what a
 * pair owes is net(X→Y) − net(Y→X); the side with a positive net is the
 * debtor. It can flip: a cancellation after a settlement gives the credit
 * back to the customer in the source (debtor) sucursal, so the selling
 * sucursal then owes it.
 */
export type InterBranchKind = 'USE' | 'REVERSAL' | 'SETTLEMENT';

/** Σ of one directed pair as summed by the store (bigint from SUM). */
export interface DirectedSum {
  debtorTenantId: string;
  creditorTenantId: string;
  netCents: number | bigint;
}

export interface NetBalance {
  debtorTenantId: string;
  creditorTenantId: string;
  netCents: number;
}

/** USE adds, REVERSAL and SETTLEMENT subtract. */
export function directedNet(
  rows: ReadonlyArray<{ kind: InterBranchKind; amountCents: number }>,
): number {
  return rows.reduce(
    (sum, row) =>
      row.kind === 'USE' ? sum + row.amountCents : sum - row.amountCents,
    0,
  );
}

/** What `debtor` owes `creditor` (negative: the other way round). */
export function netOwed(
  sums: readonly DirectedSum[],
  debtorTenantId: string,
  creditorTenantId: string,
): number {
  let net = 0;
  for (const s of sums) {
    if (
      s.debtorTenantId === debtorTenantId &&
      s.creditorTenantId === creditorTenantId
    ) {
      net += Number(s.netCents);
    } else if (
      s.debtorTenantId === creditorTenantId &&
      s.creditorTenantId === debtorTenantId
    ) {
      net -= Number(s.netCents);
    }
  }
  return net;
}

/**
 * One row per pair that owes something (net > 0), oriented debtor →
 * creditor; settled pairs (net 0) are omitted. Largest first, then ids.
 */
export function netBalances(sums: readonly DirectedSum[]): NetBalance[] {
  const pairs = new Map<string, [string, string]>();
  for (const s of sums) {
    const [a, b] = [s.debtorTenantId, s.creditorTenantId].sort();
    pairs.set(`${a}\u0000${b}`, [a, b]);
  }
  const out: NetBalance[] = [];
  for (const [a, b] of pairs.values()) {
    const net = netOwed(sums, a, b);
    if (net > 0) {
      out.push({ debtorTenantId: a, creditorTenantId: b, netCents: net });
    } else if (net < 0) {
      out.push({ debtorTenantId: b, creditorTenantId: a, netCents: -net });
    }
  }
  return out.sort(
    (x, y) =>
      y.netCents - x.netCents ||
      x.debtorTenantId.localeCompare(y.debtorTenantId) ||
      x.creditorTenantId.localeCompare(y.creditorTenantId),
  );
}

/**
 * The transaction advisory key of a pair, the same for both directions
 * (sorted ids): settlements of a pair serialize on it whichever side they
 * name as the debtor.
 */
export function pairLockKey(tenantA: string, tenantB: string): string {
  const [a, b] = [tenantA, tenantB].sort();
  return `inter-branch-store-credit:${a}:${b}`;
}
