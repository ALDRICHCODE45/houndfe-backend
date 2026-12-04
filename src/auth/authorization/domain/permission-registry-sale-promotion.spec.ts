/**
 * pos-manager-approval / T2 (S4, S5) — CASL registry row for removing an
 * AUTOMATIC promotion from a POS draft (and re-applying it).
 *
 *   delete:SalePromotion  DELETE /sales/drafts/:id/promotions/:promotionId on
 *                         an automatic promotion (with a mandatory reason) and
 *                         POST /sales/drafts/:id/promotions/:promotionId/restore
 *
 * Existing verb only (S5): `delete` on a new subject, so no new `AppActions`
 * member reaches the frontend mirror. Seed: Manager gets it, Cashier does not,
 * Super Admin through the registry loop. Existing databases:
 * scripts/ops/grant-pos-manager-approval-permissions.cjs (extended).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AppActions, AppSubjects } from './permission';
import { PERMISSION_REGISTRY } from './permission';

describe('PERMISSION_REGISTRY — removing automatic promotions (pos-manager-approval T2)', () => {
  const rows = () =>
    PERMISSION_REGISTRY.filter((p) => p.subject === 'SalePromotion');

  it("registers 'SalePromotion' as an application subject", () => {
    const subject: AppSubjects = 'SalePromotion';
    expect(subject).toBe('SalePromotion');
  });

  it('registers exactly delete on SalePromotion (existing verb, no new action)', () => {
    expect(rows().map((row) => row.action)).toEqual(['delete']);
    const verb: AppActions = 'delete';
    expect(verb).toBe('delete');
    expect(rows()[0].description.trim().length).toBeGreaterThan(0);
  });

  it('has no duplicate subject/action pair in the whole registry', () => {
    const keys = PERMISSION_REGISTRY.map((p) => `${p.action}:${p.subject}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('prisma/seed.ts — SalePromotion role defaults', () => {
  const seedText = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'seed.ts'),
    'utf8',
  );
  const block = (name: string): string => {
    const start = seedText.indexOf(`const ${name}: SeedPermissionKey[] = [`);
    expect(start).toBeGreaterThanOrEqual(0);
    return seedText.slice(start, seedText.indexOf('];', start));
  };

  it('grants delete:SalePromotion to the Manager role', () => {
    expect(block('managerPermissionKeys')).toContain(
      "permissionKey('SalePromotion', 'delete')",
    );
  });

  it('does not grant it to the Cashier role', () => {
    expect(block('cashierPermissionKeys')).not.toContain("'SalePromotion'");
  });
});

describe('scripts/ops/grant-pos-manager-approval-permissions.cjs — T2 row', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ops = require(
    path.join(
      process.cwd(),
      'scripts',
      'ops',
      'grant-pos-manager-approval-permissions.cjs',
    ),
  ) as {
    ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
    planGrants: (input: unknown) => {
      totalToAdd: number;
      tenants: Array<{
        roles: Array<{
          add: Array<{ subject: string; action: string }>;
          alreadyHeld: Array<{ subject: string; action: string }>;
        }>;
      }>;
    };
  };

  const t1Rows = [
    { id: 'p-read', subject: 'PosSettings', action: 'read' },
    { id: 'p-update', subject: 'PosSettings', action: 'update' },
    { id: 'p-validate', subject: 'PriceOverride', action: 'validate' },
  ];

  it('grants the Manager delete:SalePromotion too', () => {
    expect(ops.ROLE_GRANTS.Manager).toContainEqual({
      subject: 'SalePromotion',
      action: 'delete',
    });
    expect(Object.keys(ops.ROLE_GRANTS)).toEqual(['Manager']);
  });

  it('on a database that already ran the T1 grant, plans only the T2 row', () => {
    const plan = ops.planGrants({
      permissions: [
        ...t1Rows,
        { id: 'p-promo', subject: 'SalePromotion', action: 'delete' },
      ],
      tenants: [
        {
          id: 't1',
          slug: 'centro',
          roles: [
            {
              id: 'r1',
              name: 'Manager',
              permissionIds: ['p-read', 'p-update', 'p-validate'],
            },
          ],
        },
      ],
    });
    expect(plan.totalToAdd).toBe(1);
    expect(plan.tenants[0].roles[0].add).toEqual([
      expect.objectContaining({ subject: 'SalePromotion', action: 'delete' }),
    ]);
  });

  it('fails closed while delete:SalePromotion is not seeded yet', () => {
    expect(() => ops.planGrants({ permissions: t1Rows, tenants: [] })).toThrow(
      /SalePromotion:delete/,
    );
  });
});
