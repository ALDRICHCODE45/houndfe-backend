/**
 * Pins the default roles (ADMIN-SISTEMA-02, D1, D2, D5, VENTAS-12, ROLES-19)
 * to the registry, to prisma/seed.ts and to the wave-1 ops script, so the
 * three writers can never drift.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PERMISSION_REGISTRY } from './permission';
import {
  AUDIT_WAVE1_GRANTS,
  CASHIER_DEFAULT_GRANTS,
  DEFAULT_TENANT_ROLES,
  DRIVER_DEFAULT_GRANTS,
  MANAGER_DEFAULT_GRANTS,
  OBSOLETE_ROLE_GRANTS,
  SELLER_DEFAULT_GRANTS,
  grantKey,
  type RoleGrant,
} from './default-roles';

const keys = (grants: readonly RoleGrant[]) => grants.map(grantKey);
const registryKeys = new Set(PERMISSION_REGISTRY.map(grantKey));

const seedText = fs.readFileSync(
  path.join(process.cwd(), 'prisma', 'seed.ts'),
  'utf8',
);

function seedArray(name: string): string[] {
  const prefix = `const ${name}: SeedPermissionKey[] = [`;
  const start = seedText.indexOf(prefix);
  if (start < 0) throw new Error(`${name} not found in prisma/seed.ts`);
  const body = seedText.slice(
    start + prefix.length,
    seedText.indexOf('];', start),
  );
  return [...body.matchAll(/permissionKey\('(\w+)', '(\w+)'\)/g)].map(
    (m) => `${m[1]}:${m[2]}`,
  );
}

const script =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../../../scripts/ops/grant-audit-wave1-permissions.cjs') as {
    ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
    OBSOLETE_GRANTS: Array<{ subject: string; action: string }>;
    DEFAULT_ROLES: Array<{
      name: string;
      description: string;
      grants: Array<{ subject: string; action: string }>;
    }>;
  };

describe('default tenant roles', () => {
  it('only reference registered permissions, without duplicates', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      const list = keys(role.grants);
      expect(new Set(list).size).toBe(list.length);
      for (const key of list) expect(registryKeys).toContain(key);
    }
  });

  it('are Manager, Cashier, Vendedor and Repartidor', () => {
    expect(DEFAULT_TENANT_ROLES.map((r) => r.name)).toEqual([
      'Manager',
      'Cashier',
      'Vendedor',
      'Repartidor',
    ]);
  });

  it('D1 — Manager gets Resumen, Usuarios, abrir caja, guías y comprobantes', () => {
    const manager = keys(MANAGER_DEFAULT_GRANTS);
    expect(manager).toEqual(
      expect.arrayContaining([
        'Analytics:read',
        'User:create',
        'User:read',
        'User:update',
        'User:delete',
        'CashSession:create',
        'CashRegister:read',
        'Shipment:read',
        'Shipment:create',
        'ReceiptEvidence:read',
        'ReceiptEvidence:update',
      ]),
    );
  });

  it('D2 — Vendedor can sell (create + update Sale) but not cancel nor touch cash', () => {
    const seller = keys(SELLER_DEFAULT_GRANTS);
    expect(seller).toEqual(
      expect.arrayContaining(['Sale:create', 'Sale:update']),
    );
    expect(seller).not.toContain('Sale:delete');
    expect(seller.some((k) => k.startsWith('Cash'))).toBe(false);
    expect(seller.some((k) => k.startsWith('Inventory'))).toBe(false);
  });

  it('D5 / VENTAS-12 — Manager and Cashier can comment sales', () => {
    expect(keys(MANAGER_DEFAULT_GRANTS)).toContain('SaleComment:create');
    expect(keys(CASHIER_DEFAULT_GRANTS)).toContain('SaleComment:create');
  });

  it('Cashier never gets delete:Sale (it also cancels confirmed sales)', () => {
    expect(keys(CASHIER_DEFAULT_GRANTS)).not.toContain('Sale:delete');
  });

  it('ROLES-19 — no default role holds the dead Order subject', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      expect(keys(role.grants).some((k) => k.startsWith('Order:'))).toBe(false);
    }
    expect(
      keys(OBSOLETE_ROLE_GRANTS).every((k) => k.startsWith('Order:')),
    ).toBe(true);
  });

  it('never grants procurement orders, editorial or all-branch chatbot settings', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      for (const key of keys(role.grants)) {
        expect(key).not.toMatch(
          /^(ProcurementPurchaseOrder|ProcurementOrder|ProductEditorialDraft|ChatbotSettingsAllBranches|all):/,
        );
        expect(key).not.toBe('Customer:export');
      }
    }
  });

  it('wave-1 deltas are subsets of the defaults of the same role', () => {
    const byName = new Map(
      DEFAULT_TENANT_ROLES.map((r) => [r.name, new Set(keys(r.grants))]),
    );
    for (const [name, grants] of Object.entries(AUDIT_WAVE1_GRANTS)) {
      for (const key of keys(grants)) expect(byName.get(name)).toContain(key);
    }
  });
});

describe('prisma/seed.ts mirrors the default roles', () => {
  it.each([
    ['managerPermissionKeys', MANAGER_DEFAULT_GRANTS],
    ['cashierPermissionKeys', CASHIER_DEFAULT_GRANTS],
    ['sellerPermissionKeys', SELLER_DEFAULT_GRANTS],
    ['driverPermissionKeys', DRIVER_DEFAULT_GRANTS],
  ])('%s equals the definition', (array, grants) => {
    expect(seedArray(array).sort()).toEqual(keys(grants).sort());
  });

  it('creates every default role by name, as system roles', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      expect(seedText).toContain(`'${role.name}'`);
    }
    expect(seedText).not.toMatch(/name: 'Manager'[\s\S]{0,200}isSystem: false/);
  });
});

describe('scripts/ops/grant-audit-wave1-permissions.cjs mirrors the definitions', () => {
  const plain = (grants: readonly RoleGrant[]) =>
    grants.map(({ subject, action }) => ({ subject, action }));

  it('ROLE_GRANTS equals AUDIT_WAVE1_GRANTS', () => {
    expect(script.ROLE_GRANTS).toEqual(
      Object.fromEntries(
        Object.entries(AUDIT_WAVE1_GRANTS).map(([k, v]) => [k, plain(v)]),
      ),
    );
  });

  it('OBSOLETE_GRANTS equals OBSOLETE_ROLE_GRANTS', () => {
    expect(script.OBSOLETE_GRANTS).toEqual(plain(OBSOLETE_ROLE_GRANTS));
  });

  it('DEFAULT_ROLES equals DEFAULT_TENANT_ROLES (roleless sucursales)', () => {
    expect(script.DEFAULT_ROLES).toEqual(
      DEFAULT_TENANT_ROLES.map((r) => ({
        name: r.name,
        description: r.description,
        grants: plain(r.grants),
      })),
    );
  });
});
