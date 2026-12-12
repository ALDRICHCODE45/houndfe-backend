/**
 * linked-customers / T13a (S6, doc 76 §9.7) — the pure rules of the
 * `sourceTenantId` of a `store_credit` tender:
 *
 *   - absent, or the session's own sucursal → the tender is EXACTLY the
 *     pre-T13a one (the key is dropped, so hashes and rows are unchanged);
 *   - only on `store_credit` (400 STORE_CREDIT_SOURCE_INVALID otherwise);
 *   - several parts from different sucursales are fine, the same other
 *     sucursal twice is 400 STORE_CREDIT_SOURCE_DUPLICATE (decision: refuse,
 *     do not merge — one USE row per payment row, and the FE sends one part
 *     per sucursal anyway);
 *   - cancellation (doc 74 §7-§8 "lo pagado con saldo vuelve"): a deduction
 *     larger than the money part is taken from the own-sucursal store credit
 *     first, then from the other sucursales' parts in (tenant, customer,
 *     payment) order — so a deduction never touches the inter-branch account
 *     while the own part can absorb it.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { sortPaymentsForHash } from '../sales.service';
import {
  crossSourceTenantIds,
  normalizeStoreCreditSources,
  splitStoreCreditRestore,
} from './store-credit-sources';

const SESSION = 't-norte';

describe('normalizeStoreCreditSources', () => {
  it('no sourceTenantId → the same entries (no key added)', () => {
    const payments = [
      { method: 'store_credit', amountCents: 100 },
      { method: 'cash', amountCents: 50 },
    ];
    const out = normalizeStoreCreditSources(payments, SESSION);
    expect(out).toEqual(payments);
    expect(out.every((p) => !('sourceTenantId' in p))).toBe(true);
  });

  it('sourceTenantId = the session sucursal → dropped: hash identical to the legacy tender', () => {
    const legacy = [{ method: 'store_credit' as const, amountCents: 100 }];
    const own = normalizeStoreCreditSources(
      [
        {
          method: 'store_credit' as const,
          amountCents: 100,
          sourceTenantId: SESSION,
        },
      ],
      SESSION,
    );
    expect(own).toEqual(legacy);
    expect('sourceTenantId' in own[0]).toBe(false);
    expect(JSON.stringify(sortPaymentsForHash(own))).toBe(
      JSON.stringify(sortPaymentsForHash(legacy)),
    );
  });

  it('another sucursal → kept, and it changes the hash (no replay across sources)', () => {
    const cross = normalizeStoreCreditSources(
      [
        {
          method: 'store_credit' as const,
          amountCents: 100,
          sourceTenantId: 't-centro',
        },
      ],
      SESSION,
    );
    expect(cross[0].sourceTenantId).toBe('t-centro');
    expect(JSON.stringify(sortPaymentsForHash(cross))).not.toBe(
      JSON.stringify(
        sortPaymentsForHash([{ method: 'store_credit', amountCents: 100 }]),
      ),
    );
  });

  it('several sucursales are fine; the same other sucursal twice → 400 STORE_CREDIT_SOURCE_DUPLICATE', () => {
    expect(
      crossSourceTenantIds(
        normalizeStoreCreditSources(
          [
            { method: 'store_credit', amountCents: 1, sourceTenantId: 't-sur' },
            {
              method: 'store_credit',
              amountCents: 1,
              sourceTenantId: 't-centro',
            },
            { method: 'store_credit', amountCents: 1 },
            { method: 'store_credit', amountCents: 1, sourceTenantId: SESSION },
          ],
          SESSION,
        ),
      ),
    ).toEqual(['t-centro', 't-sur']);
    let error: unknown;
    try {
      normalizeStoreCreditSources(
        [
          {
            method: 'store_credit',
            amountCents: 1,
            sourceTenantId: 't-centro',
          },
          {
            method: 'store_credit',
            amountCents: 2,
            sourceTenantId: 't-centro',
          },
        ],
        SESSION,
      );
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect(error).toMatchObject({ code: 'STORE_CREDIT_SOURCE_DUPLICATE' });
  });

  it('sourceTenantId on any other tender → 400 STORE_CREDIT_SOURCE_INVALID (even the own sucursal)', () => {
    for (const sourceTenantId of ['t-centro', SESSION]) {
      expect(() =>
        normalizeStoreCreditSources(
          [{ method: 'cash', amountCents: 1, sourceTenantId }],
          SESSION,
        ),
      ).toThrow(
        expect.objectContaining({
          code: 'STORE_CREDIT_SOURCE_INVALID',
        }) as Error,
      );
    }
  });
});

describe('splitStoreCreditRestore (cancellation)', () => {
  const own = (id: string, amountCents: number) => ({
    paymentId: id,
    amountCents,
    source: null,
  });
  const cross = (id: string, tenantId: string, amountCents: number) => ({
    paymentId: id,
    amountCents,
    source: { tenantId, customerId: `c-${tenantId}` },
  });

  it('no deduction reaching store credit → every part returns in full', () => {
    const parts = [own('p1', 300), cross('p2', 't-centro', 200)];
    expect(splitStoreCreditRestore(parts, 500)).toEqual([
      { part: parts[0], restoreCents: 300 },
      { part: parts[1], restoreCents: 200 },
    ]);
  });

  it('the excess comes out of the own part first, then other sucursales in (tenant, customer, payment) order', () => {
    const parts = [
      cross('p3', 't-sur', 200),
      own('p1', 100),
      cross('p2', 't-centro', 200),
    ];
    // total 500, restore 250 → 250 cut: own 100, centro 150, sur 0
    expect(splitStoreCreditRestore(parts, 250)).toEqual([
      { part: parts[0], restoreCents: 200 },
      { part: parts[1], restoreCents: 0 },
      { part: parts[2], restoreCents: 50 },
    ]);
  });

  it('nothing to restore → all zero; never negative, never above the part', () => {
    const parts = [own('p1', 100), cross('p2', 't-centro', 200)];
    expect(
      splitStoreCreditRestore(parts, 0).map((s) => s.restoreCents),
    ).toEqual([0, 0]);
    expect(
      splitStoreCreditRestore(parts, 999).map((s) => s.restoreCents),
    ).toEqual([100, 200]);
  });
});
