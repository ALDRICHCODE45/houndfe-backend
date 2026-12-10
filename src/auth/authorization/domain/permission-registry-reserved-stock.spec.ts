/**
 * reserved-stock / T2 (S6) — `approve:ReservedStockOverride`: approve, with a
 * personal PIN, a counter sale that takes units held by deferred sales (branch
 * policy ALLOW_WITH_PIN). Additive row, new `approve` verb, NO default grant
 * (neither the factory roles nor the seed): the owner assigns it explicitly.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_TENANT_ROLES } from './default-roles';
import type { AppActions, AppSubjects } from './permission';
import { PERMISSION_REGISTRY } from './permission';

describe('PERMISSION_REGISTRY — ReservedStockOverride (reserved-stock T2)', () => {
  const rows = PERMISSION_REGISTRY.filter(
    (p) => p.subject === 'ReservedStockOverride',
  );

  it('registers exactly approve on ReservedStockOverride, described', () => {
    const subject: AppSubjects = 'ReservedStockOverride';
    const action: AppActions = 'approve';
    expect(rows.map((row) => [row.subject, row.action])).toEqual([
      [subject, action],
    ]);
    expect(rows[0].description.length).toBeGreaterThan(10);
  });

  it('the approve verb: the PIN approvals (customer-credit adds CreditLimitOverride) and bot-sale-cancel SaleCancellation', () => {
    expect(
      PERMISSION_REGISTRY.filter((p) => p.action === 'approve').map(
        (p) => p.subject,
      ),
    ).toEqual([
      'ReservedStockOverride',
      'CreditLimitOverride',
      'SaleCancellation',
    ]);
  });

  it('is granted by no factory role', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      expect(
        role.grants.some((grant) => grant.subject === 'ReservedStockOverride'),
      ).toBe(false);
    }
  });

  it('is granted by no seed role', () => {
    const seedText = fs.readFileSync(
      path.join(process.cwd(), 'prisma', 'seed.ts'),
      'utf8',
    );
    expect(seedText).not.toContain('ReservedStockOverride');
  });
});
