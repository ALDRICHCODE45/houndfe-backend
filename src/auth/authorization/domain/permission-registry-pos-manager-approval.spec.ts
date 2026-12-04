/**
 * pos-manager-approval / T1 (S1, S3, S5) — CASL registry rows of the manager
 * approved manual price.
 *
 *   read:PosSettings        GET  /tenants/:tenantId/pos-settings
 *   update:PosSettings      PUT  /tenants/:tenantId/pos-settings
 *   validate:PriceOverride  approve a manual price / line discount beyond the
 *                           sucursal threshold with the user's own PIN, and
 *                           set that PIN (PUT /pos-settings/approval-pin)
 *
 * Existing verbs only (S5): `validate` is the registry's approve/reject verb
 * (DeliveryZone precedent), so no new `AppActions` member reaches the
 * frontend mirror. Seed: Manager gets the three rows, Cashier none, Super
 * Admin through the registry loop. Existing databases:
 * scripts/ops/grant-pos-manager-approval-permissions.cjs.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AppActions, AppSubjects } from './permission';
import { PERMISSION_REGISTRY } from './permission';

describe('PERMISSION_REGISTRY — POS manager approval (pos-manager-approval T1)', () => {
  const rowsOf = (subject: string) =>
    PERMISSION_REGISTRY.filter((p) => p.subject === subject);

  it("registers 'PosSettings' and 'PriceOverride' as application subjects", () => {
    const subjects: AppSubjects[] = ['PosSettings', 'PriceOverride'];
    expect(subjects).toEqual(['PosSettings', 'PriceOverride']);
  });

  it('registers exactly read and update on PosSettings', () => {
    expect(rowsOf('PosSettings').map((row) => row.action)).toEqual([
      'read',
      'update',
    ]);
  });

  it('registers exactly validate on PriceOverride (existing verb, no new action)', () => {
    expect(rowsOf('PriceOverride').map((row) => row.action)).toEqual([
      'validate',
    ]);
    const verb: AppActions = 'validate';
    expect(verb).toBe('validate');
  });

  it('describes every new permission', () => {
    for (const row of [...rowsOf('PosSettings'), ...rowsOf('PriceOverride')]) {
      expect(row.description.trim().length).toBeGreaterThan(0);
    }
  });

  it('has no duplicate subject/action pair in the whole registry', () => {
    const keys = PERMISSION_REGISTRY.map((p) => `${p.action}:${p.subject}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('prisma/seed.ts — POS manager approval role defaults', () => {
  const seedText = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'seed.ts'),
    'utf8',
  );
  const block = (name: string): string => {
    const start = seedText.indexOf(`const ${name}: SeedPermissionKey[] = [`);
    expect(start).toBeGreaterThanOrEqual(0);
    return seedText.slice(start, seedText.indexOf('];', start));
  };

  it('grants the three rows to the Manager role', () => {
    const manager = block('managerPermissionKeys');
    expect(manager).toContain("permissionKey('PosSettings', 'read')");
    expect(manager).toContain("permissionKey('PosSettings', 'update')");
    expect(manager).toContain("permissionKey('PriceOverride', 'validate')");
  });

  it('grants none of them to the Cashier role', () => {
    const cashier = block('cashierPermissionKeys');
    expect(cashier).not.toContain("'PosSettings'");
    expect(cashier).not.toContain("'PriceOverride'");
  });
});

describe('scripts/ops/grant-pos-manager-approval-permissions.cjs', () => {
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
        slug: string;
        missingRoles: string[];
        roles: Array<{
          role: string;
          add: Array<{ subject: string; action: string }>;
          alreadyHeld: Array<{ subject: string; action: string }>;
        }>;
      }>;
    };
  };

  const permissions = [
    { id: 'p-read', subject: 'PosSettings', action: 'read' },
    { id: 'p-update', subject: 'PosSettings', action: 'update' },
    { id: 'p-validate', subject: 'PriceOverride', action: 'validate' },
    // pos-manager-approval / T2 — the same script also grants this row
    // (pinned in permission-registry-sale-promotion.spec.ts).
    { id: 'p-promo', subject: 'SalePromotion', action: 'delete' },
  ];

  it('grants the Manager the same rows as the seed, nobody else', () => {
    expect(ops.ROLE_GRANTS).toEqual({
      Manager: [
        { subject: 'PosSettings', action: 'read' },
        { subject: 'PosSettings', action: 'update' },
        { subject: 'PriceOverride', action: 'validate' },
        { subject: 'SalePromotion', action: 'delete' },
      ],
    });
  });

  it('plans only the missing rows and reports a tenant without Manager', () => {
    const plan = ops.planGrants({
      permissions,
      tenants: [
        {
          id: 't1',
          slug: 'centro',
          roles: [{ id: 'r1', name: 'Manager', permissionIds: ['p-read'] }],
        },
        { id: 't2', slug: 'norte', roles: [] },
      ],
    });
    expect(plan.totalToAdd).toBe(3);
    expect(plan.tenants[0].roles[0].add.map((r) => r.action)).toEqual([
      'update',
      'validate',
      'delete',
    ]);
    expect(plan.tenants[0].roles[0].alreadyHeld.map((r) => r.action)).toEqual([
      'read',
    ]);
    expect(plan.tenants[1].missingRoles).toEqual(['Manager']);
  });

  it('fails closed when a permission row is not seeded yet', () => {
    expect(() =>
      ops.planGrants({ permissions: permissions.slice(0, 2), tenants: [] }),
    ).toThrow(/validate:PriceOverride|PriceOverride:validate/);
  });
});
