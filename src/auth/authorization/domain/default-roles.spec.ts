/**
 * Pins the default roles (ADMIN-SISTEMA-02, D1, D2, D5, VENTAS-12, ROLES-19)
 * to the registry, to prisma/seed.ts and to the wave-1 ops script, so the
 * three writers can never drift.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PERMISSION_REGISTRY } from './permission';
import {
  AUDIT_R2_GRANTS,
  AUDIT_WAVE1_GRANTS,
  BARCODE_ASSIGNMENT_GRANTS,
  BRANCH_TRANSFER_GRANTS,
  CASHIER_DEFAULT_GRANTS,
  BOT_SALE_CANCEL_GRANTS,
  CUSTOMER_CREDIT_GRANTS,
  DEFAULT_TENANT_ROLES,
  LINKED_CUSTOMER_MONEY_GRANTS,
  MOVE_SALE_GRANTS,
  MOVE_USER_CUSTOMER_GRANTS,
  DRIVER_DEFAULT_GRANTS,
  MANAGER_DEFAULT_GRANTS,
  OBSOLETE_ROLE_GRANTS,
  PROCUREMENT_RECEIVING_GRANTS,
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

  it('D3 — only the Manager sees product cost and margins (read:ProductCost)', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      expect(keys(role.grants).includes('ProductCost:read')).toBe(
        role.name === 'Manager',
      );
    }
    expect(keys(AUDIT_WAVE1_GRANTS.Manager)).toContain('ProductCost:read');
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

  // audit-decisions-r2 — the wave-1 script creates the WAVE-1 defaults for a
  // roleless sucursal; grant-audit-r2-permissions.cjs then adds the r2 delta
  // grant-barcode-permissions.cjs the barcode-assignment delta and
  // grant-procurement-receiving-permissions.cjs the receiving delta (run
  // order: wave 1, r2, barcode, receiving, branch transfers, customer
  // credit). New sucursales get the current defaults from
  // TenantsService.create.
  it('DEFAULT_ROLES equals DEFAULT_TENANT_ROLES minus the r2, barcode, receiving, transfer and credit deltas (roleless sucursales)', () => {
    expect(script.DEFAULT_ROLES).toEqual(
      DEFAULT_TENANT_ROLES.map((r) => {
        const r2 = new Set([
          ...keys(AUDIT_R2_GRANTS[r.name] ?? []),
          ...keys(BARCODE_ASSIGNMENT_GRANTS[r.name] ?? []),
          ...keys(PROCUREMENT_RECEIVING_GRANTS[r.name] ?? []),
          ...keys(BRANCH_TRANSFER_GRANTS[r.name] ?? []),
          ...keys(CUSTOMER_CREDIT_GRANTS[r.name] ?? []),
          ...keys(BOT_SALE_CANCEL_GRANTS[r.name] ?? []),
          ...keys(LINKED_CUSTOMER_MONEY_GRANTS[r.name] ?? []),
          ...keys(MOVE_SALE_GRANTS[r.name] ?? []),
          ...keys(MOVE_USER_CUSTOMER_GRANTS[r.name] ?? []),
        ]);
        return {
          name: r.name,
          description: r.description,
          grants: plain(r.grants.filter((gr) => !r2.has(grantKey(gr)))),
        };
      }),
    );
  });
});

/**
 * D-3 — the ops delta must take an EXISTING database seeded before audit
 * wave 1 to exactly the new defaults. Frozen copy of prisma/seed.ts at
 * 503fd976 (managerPermissionKeys / cashierPermissionKeys); Vendedor and
 * Repartidor were never seeded there — their baseline is the dev-showcase
 * roles (scripts/dev-showcase/org.cjs SELLER_GRANTS / DRIVER_GRANTS).
 */
const OLD_SEED: Record<string, string[]> = {
  Manager: [
    ...['create', 'read', 'update', 'delete'].map((a) => `Product:${a}`),
    'ShippingSettings:read',
    'ShippingSettings:update',
    ...['create', 'read', 'update', 'delete'].map((a) => `Sale:${a}`),
    ...['create', 'read', 'update', 'delete'].map((a) => `Customer:${a}`),
    ...['create', 'read', 'update', 'delete'].map((a) => `Order:${a}`),
    'Role:read',
    ...['create', 'read', 'update', 'delete'].map((a) => `Brand:${a}`),
    ...['create', 'read', 'update', 'delete'].map((a) => `Category:${a}`),
    ...['create', 'read', 'update', 'delete'].map(
      (a) => `TenantMembership:${a}`,
    ),
    'File:create',
    'File:read',
    'File:delete',
    ...['create', 'read', 'update', 'delete'].map((a) => `Employee:${a}`),
    'EmployeeSalary:create',
    'EmployeeSalary:read',
    'EmployeeDocument:create',
    'EmployeeDocument:read',
    'EmployeeDocument:delete',
    ...['create', 'read', 'update', 'delete'].map(
      (a) => `EmployeeTimeOff:${a}`,
    ),
    'EmployeeTimeOffMedical:read',
    ...['create', 'read', 'update', 'delete'].map(
      (a) => `EmployeeEmergencyContact:${a}`,
    ),
    'GlobalPriceList:read',
    'SatKey:read',
    'HumanDecision:read',
    'HumanDecision:update',
    'DeliveryZone:read',
    'DeliveryZone:validate',
    'DeliveryZone:manage',
    'ChatbotRequest:read',
    'ChatbotRequest:update',
    'ChatbotRequestAssignment:update',
    'ChatbotConversation:read',
    'ChatbotEscalation:read',
    'CustomerPhone:read',
    'ChatbotSettings:read',
    'ChatbotSettings:update',
    'Backorder:read',
    'Backorder:update',
    'Shipment:read',
    'Shipment:create',
    'Shipment:delete',
    'Shipment:manage',
    'ShippingCharge:update',
    'PosSettings:read',
    'PosSettings:update',
    'PriceOverride:validate',
    'SalePromotion:delete',
  ],
  Cashier: [
    'Sale:create',
    'Sale:read',
    'Product:read',
    'Customer:read',
    'Brand:read',
    'Category:read',
    'GlobalPriceList:read',
    'HumanDecision:read',
    'ChatbotRequest:read',
    'ChatbotRequest:update',
    'ChatbotConversation:read',
    'Backorder:read',
    'Shipment:read',
    'Shipment:create',
  ],
  Vendedor: [
    'Product:read',
    'Category:read',
    'Brand:read',
    'Customer:read',
    'Sale:read',
    'GlobalPriceList:read',
  ],
  Repartidor: ['DeliveryRoute:read', 'DeliveryRoute:update'],
};

/**
 * R3-default-rank-superset-unpinned — strict rank (account-rank.ts) over
 * DEFAULT_TENANT_ROLES, by name: the factory Manager holds every grant of
 * the Repartidor, the Vendedor and the Cashier, and strictly more.
 */
describe('D-1 rank — Manager ⊋ every other factory role in DEFAULT_TENANT_ROLES', () => {
  const grantsOf = (name: string) => {
    const role = DEFAULT_TENANT_ROLES.find((r) => r.name === name);
    if (!role) throw new Error(`${name} is not a default role`);
    return new Set(keys(role.grants));
  };

  it.each(['Repartidor', 'Vendedor', 'Cashier'])('Manager ⊋ %s', (name) => {
    const manager = grantsOf('Manager');
    const other = grantsOf(name);
    expect([...other].filter((k) => !manager.has(k))).toEqual([]);
    expect(manager.size).toBeGreaterThan(other.size);
  });

  it('covers every non-Manager default role', () => {
    expect(
      DEFAULT_TENANT_ROLES.map((r) => r.name)
        .filter((n) => n !== 'Manager')
        .sort(),
    ).toEqual(['Cashier', 'Repartidor', 'Vendedor']);
  });
});

describe('D-3 — (old seed − obsolete) + wave-1 delta + r2 delta + barcode delta + receiving delta + transfer delta + credit delta = new defaults', () => {
  const obsolete = new Set(keys(OBSOLETE_ROLE_GRANTS));
  it.each(DEFAULT_TENANT_ROLES.map((r) => [r.name, r] as const))(
    '%s',
    (name, role) => {
      const result = new Set([
        ...OLD_SEED[name].filter((k) => !obsolete.has(k)),
        ...keys(AUDIT_WAVE1_GRANTS[name] ?? []),
        ...keys(AUDIT_R2_GRANTS[name] ?? []),
        ...keys(BARCODE_ASSIGNMENT_GRANTS[name] ?? []),
        ...keys(PROCUREMENT_RECEIVING_GRANTS[name] ?? []),
        ...keys(BRANCH_TRANSFER_GRANTS[name] ?? []),
        ...keys(CUSTOMER_CREDIT_GRANTS[name] ?? []),
        ...keys(BOT_SALE_CANCEL_GRANTS[name] ?? []),
        ...keys(LINKED_CUSTOMER_MONEY_GRANTS[name] ?? []),
        ...keys(MOVE_SALE_GRANTS[name] ?? []),
        ...keys(MOVE_USER_CUSTOMER_GRANTS[name] ?? []),
      ]);
      expect([...result].sort()).toEqual(keys(role.grants).sort());
    },
  );

  it('D1 «abrir caja» minimum is in the Manager defaults', () => {
    expect(keys(MANAGER_DEFAULT_GRANTS)).toEqual(
      expect.arrayContaining([
        'CashRegister:read',
        'CashSession:create',
        'CashSession:read',
        'CashCount:create',
      ]),
    );
  });

  it('D-1 rank — the Manager holds every permission of the other default roles (so D1 «Usuarios» can manage them)', () => {
    const manager = new Set(keys(MANAGER_DEFAULT_GRANTS));
    for (const role of DEFAULT_TENANT_ROLES) {
      for (const key of keys(role.grants)) expect(manager).toContain(key);
      // Strict rank: the Manager must hold MORE than every role it manages.
      if (role.name !== 'Manager') {
        expect(manager.size).toBeGreaterThan(new Set(keys(role.grants)).size);
      }
    }
  });
});

/**
 * audit-decisions-r2 / T1 (S3, S4) — the factory Repartidor starts its own
 * routes and sees customer phones; the Manager keeps the D-1 rank (it holds
 * every permission of the roles it manages, so it gets start:DeliveryRoute
 * too). Existing databases: scripts/ops/grant-audit-r2-permissions.cjs.
 */
describe('audit-decisions-r2 — Repartidor grants', () => {
  const r2Script =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../../../scripts/ops/grant-audit-r2-permissions.cjs') as {
      ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
    };

  it('S3 — the factory Repartidor gets start:DeliveryRoute', () => {
    expect(keys(DRIVER_DEFAULT_GRANTS)).toContain('DeliveryRoute:start');
  });

  it('S4 — the factory Repartidor gets read:CustomerPhone', () => {
    expect(keys(DRIVER_DEFAULT_GRANTS)).toContain('CustomerPhone:read');
  });

  it('S1 — the factory Vendedor gets read:SaleComment (keeps seeing comments now that it gates them)', () => {
    expect(keys(SELLER_DEFAULT_GRANTS)).toContain('SaleComment:read');
    // Rank rule: Manager and Cashier already hold it.
    expect(keys(MANAGER_DEFAULT_GRANTS)).toContain('SaleComment:read');
    expect(keys(CASHIER_DEFAULT_GRANTS)).toContain('SaleComment:read');
  });

  it('S3 — the Repartidor still cannot manage routes (no create/delete)', () => {
    expect(keys(DRIVER_DEFAULT_GRANTS)).not.toContain('DeliveryRoute:create');
    expect(keys(DRIVER_DEFAULT_GRANTS)).not.toContain('DeliveryRoute:delete');
  });

  it('L12 — the factory Manager gets read/update:TenantCatalogSettings (removable from Roles); no other default role does', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      const held = keys(role.grants);
      for (const key of [
        'TenantCatalogSettings:read',
        'TenantCatalogSettings:update',
      ]) {
        expect(held.includes(key)).toBe(role.name === 'Manager');
      }
    }
  });

  it('the r2 delta is exactly Manager start + catalog settings + driver cash, Repartidor start, phone and hand over, Cashier receive, Vendedor read:SaleComment', () => {
    expect(
      Object.fromEntries(
        Object.entries(AUDIT_R2_GRANTS).map(([k, v]) => [k, keys(v)]),
      ),
    ).toEqual({
      Manager: [
        'DeliveryRoute:start',
        'TenantCatalogSettings:read',
        'TenantCatalogSettings:update',
        'DriverCashHandover:create',
        'DriverCashHandover:update',
        'DriverCashCustody:read',
      ],
      Repartidor: [
        'DeliveryRoute:start',
        'CustomerPhone:read',
        'DriverCashHandover:create',
      ],
      Cashier: ['DriverCashHandover:update'],
      Vendedor: ['SaleComment:read'],
    });
  });

  it('S9 — driver cash: Repartidor hands over (and reads its balance), Cashier receives, Manager holds all (rank)', () => {
    expect(keys(DRIVER_DEFAULT_GRANTS)).toContain('DriverCashHandover:create');
    expect(keys(DRIVER_DEFAULT_GRANTS)).not.toContain(
      'DriverCashHandover:update',
    );
    expect(keys(DRIVER_DEFAULT_GRANTS)).not.toContain('DriverCashCustody:read');
    expect(keys(CASHIER_DEFAULT_GRANTS)).toContain('DriverCashHandover:update');
    expect(keys(CASHIER_DEFAULT_GRANTS)).not.toContain(
      'DriverCashCustody:read',
    );
    expect(keys(MANAGER_DEFAULT_GRANTS)).toEqual(
      expect.arrayContaining([
        'DriverCashHandover:create',
        'DriverCashHandover:update',
        'DriverCashCustody:read',
      ]),
    );
    expect(
      keys(SELLER_DEFAULT_GRANTS).some((k) => k.startsWith('DriverCash')),
    ).toBe(false);
  });

  it('the r2 ops script mirrors AUDIT_R2_GRANTS', () => {
    expect(r2Script.ROLE_GRANTS).toEqual(
      Object.fromEntries(
        Object.entries(AUDIT_R2_GRANTS).map(([k, v]) => [
          k,
          v.map(({ subject, action }) => ({ subject, action })),
        ]),
      ),
    );
  });
});

/**
 * barcode-assignment / T1 (S1) — «update:ProductBarcode «Asignar códigos de
 * barras». Gerente de fábrica: lo trae. Cajero de fábrica: proponé vos (el
 * dueño quiere flexibilidad).» Decision: Manager AND Cashier. The Manager
 * keeps the D-1 rank. Existing databases:
 * scripts/ops/grant-barcode-permissions.cjs.
 */
describe('barcode-assignment — update:ProductBarcode grants', () => {
  const barcodeScript =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../../../scripts/ops/grant-barcode-permissions.cjs') as {
      ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
    };

  it('S1 — the factory Manager and the factory Cashier hold it; Vendedor and Repartidor do not', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      expect(keys(role.grants).includes('ProductBarcode:update')).toBe(
        role.name === 'Manager' || role.name === 'Cashier',
      );
    }
  });

  it('S1 — the Cashier still cannot edit the product (no update:Product)', () => {
    expect(keys(CASHIER_DEFAULT_GRANTS)).not.toContain('Product:update');
    expect(keys(CASHIER_DEFAULT_GRANTS)).not.toContain('Product:manage');
  });

  it('the barcode delta is exactly Manager + Cashier update:ProductBarcode', () => {
    expect(
      Object.fromEntries(
        Object.entries(BARCODE_ASSIGNMENT_GRANTS).map(([k, v]) => [k, keys(v)]),
      ),
    ).toEqual({
      Manager: ['ProductBarcode:update'],
      Cashier: ['ProductBarcode:update'],
    });
  });

  it('the barcode ops script mirrors BARCODE_ASSIGNMENT_GRANTS', () => {
    expect(barcodeScript.ROLE_GRANTS).toEqual(
      Object.fromEntries(
        Object.entries(BARCODE_ASSIGNMENT_GRANTS).map(([k, v]) => [
          k,
          v.map(({ subject, action }) => ({ subject, action })),
        ]),
      ),
    );
  });
});

/**
 * po-receiving grants — owner: «¿A quién se los preparo en el script de
 * despliegue? — Solo Manager (todos los de recepción)». The seven receiving
 * permissions go to the factory Manager only (it stays the top role: no rank
 * propagation). Existing databases:
 * scripts/ops/grant-procurement-receiving-permissions.cjs.
 */
describe('po-receiving — procurement receiving grants', () => {
  const receivingScript =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../../../scripts/ops/grant-procurement-receiving-permissions.cjs') as {
      ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
      FACTORY_PRE_RECEIVING_ROLES: Array<{
        name: string;
        grants: Array<{ subject: string; action: string }>;
      }>;
    };
  const RECEIVING_KEYS = [
    'ProcurementGoodsReceipt:read',
    'ProcurementGoodsReceipt:create',
    'ProcurementGoodsReceipt:update',
    'ProcurementGoodsReceiptReversal:create',
    'ProcurementOrderClosure:create',
    'ProcurementReceivingSettings:read',
    'ProcurementReceivingSettings:update',
  ];

  it('the receiving delta is exactly the seven receiving permissions, Manager only', () => {
    expect(
      Object.fromEntries(
        Object.entries(PROCUREMENT_RECEIVING_GRANTS).map(([k, v]) => [
          k,
          keys(v),
        ]),
      ),
    ).toEqual({ Manager: RECEIVING_KEYS });
  });

  it('they are every registered receiving permission', () => {
    expect(
      PERMISSION_REGISTRY.filter((p) =>
        [
          'ProcurementGoodsReceipt',
          'ProcurementGoodsReceiptReversal',
          'ProcurementOrderClosure',
          'ProcurementReceivingSettings',
        ].includes(String(p.subject)),
      )
        .map(grantKey)
        .sort(),
    ).toEqual([...RECEIVING_KEYS].sort());
  });

  it('only the factory Manager holds them; Cashier, Vendedor and Repartidor do not', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      const held = keys(role.grants);
      for (const key of RECEIVING_KEYS) {
        expect(held.includes(key)).toBe(role.name === 'Manager');
      }
    }
  });

  it('the receiving ops script mirrors PROCUREMENT_RECEIVING_GRANTS', () => {
    expect(receivingScript.ROLE_GRANTS).toEqual(
      Object.fromEntries(
        Object.entries(PROCUREMENT_RECEIVING_GRANTS).map(([k, v]) => [
          k,
          v.map(({ subject, action }) => ({ subject, action })),
        ]),
      ),
    );
  });

  it('the script pre-receiving baseline = DEFAULT_TENANT_ROLES minus the receiving and later transfer / credit deltas (run order wave 1, r2, barcode, receiving, transfers, credit)', () => {
    const toSorted = (list: string[]) => [...new Set(list)].sort();
    expect(
      receivingScript.FACTORY_PRE_RECEIVING_ROLES.map((r) => ({
        name: r.name,
        grants: toSorted(r.grants.map((gr) => `${gr.subject}:${gr.action}`)),
      })),
    ).toEqual(
      DEFAULT_TENANT_ROLES.map((r) => {
        const delta = new Set([
          ...keys(PROCUREMENT_RECEIVING_GRANTS[r.name] ?? []),
          ...keys(BRANCH_TRANSFER_GRANTS[r.name] ?? []),
          ...keys(CUSTOMER_CREDIT_GRANTS[r.name] ?? []),
          ...keys(BOT_SALE_CANCEL_GRANTS[r.name] ?? []),
          ...keys(LINKED_CUSTOMER_MONEY_GRANTS[r.name] ?? []),
          ...keys(MOVE_SALE_GRANTS[r.name] ?? []),
          ...keys(MOVE_USER_CUSTOMER_GRANTS[r.name] ?? []),
        ]);
        return {
          name: r.name,
          grants: toSorted(keys(r.grants).filter((k) => !delta.has(k))),
        };
      }),
    );
  });
});
/**
 * branch-transfers / T1 (S11) — the transfer permissions go to the factory
 * Manager only (it stays the top role: no rank propagation). Existing
 * databases: scripts/ops/grant-branch-transfer-permissions.cjs, run after the
 * receiving script.
 */
describe('branch-transfers — transfer grants', () => {
  const transferScript =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../../../scripts/ops/grant-branch-transfer-permissions.cjs') as {
      ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
      FACTORY_PRE_TRANSFER_ROLES: Array<{
        name: string;
        grants: Array<{ subject: string; action: string }>;
      }>;
    };
  const TRANSFER_KEYS = [
    'BranchTransfer:read',
    'BranchTransfer:create',
    'BranchTransfer:send',
    'BranchTransfer:receive',
    'BranchTransfer:cancel',
    'BranchTransfer:resolve',
    'BranchTransferSettings:read',
    'BranchTransferSettings:update',
  ];

  it('the transfer delta is exactly the eight transfer permissions, Manager only', () => {
    expect(
      Object.fromEntries(
        Object.entries(BRANCH_TRANSFER_GRANTS).map(([k, v]) => [k, keys(v)]),
      ),
    ).toEqual({ Manager: TRANSFER_KEYS });
  });

  it('they are every registered transfer permission', () => {
    expect(
      PERMISSION_REGISTRY.filter((p) =>
        ['BranchTransfer', 'BranchTransferSettings'].includes(
          String(p.subject),
        ),
      )
        .map(grantKey)
        .sort(),
    ).toEqual([...TRANSFER_KEYS].sort());
  });

  it('only the factory Manager holds them; Cashier, Vendedor and Repartidor do not', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      const held = keys(role.grants);
      for (const key of TRANSFER_KEYS)
        expect(held.includes(key)).toBe(role.name === 'Manager');
    }
  });

  it('prisma/seed.ts gives the Manager every transfer permission', () => {
    const manager = seedArray('managerPermissionKeys');
    for (const key of TRANSFER_KEYS) expect(manager).toContain(key);
  });

  it('the transfer ops script mirrors BRANCH_TRANSFER_GRANTS', () => {
    expect(transferScript.ROLE_GRANTS).toEqual(
      Object.fromEntries(
        Object.entries(BRANCH_TRANSFER_GRANTS).map(([k, v]) => [
          k,
          v.map(({ subject, action }) => ({ subject, action })),
        ]),
      ),
    );
  });

  it('the script pre-transfer baseline = DEFAULT_TENANT_ROLES minus the transfer and later credit deltas (run order wave 1, r2, barcode, receiving, transfers, credit)', () => {
    const toSorted = (list: string[]) => [...new Set(list)].sort();
    expect(
      transferScript.FACTORY_PRE_TRANSFER_ROLES.map((r) => ({
        name: r.name,
        grants: toSorted(r.grants.map((gr) => `${gr.subject}:${gr.action}`)),
      })),
    ).toEqual(
      DEFAULT_TENANT_ROLES.map((r) => {
        const delta = new Set([
          ...keys(BRANCH_TRANSFER_GRANTS[r.name] ?? []),
          ...keys(CUSTOMER_CREDIT_GRANTS[r.name] ?? []),
          ...keys(BOT_SALE_CANCEL_GRANTS[r.name] ?? []),
          ...keys(LINKED_CUSTOMER_MONEY_GRANTS[r.name] ?? []),
          ...keys(MOVE_SALE_GRANTS[r.name] ?? []),
          ...keys(MOVE_USER_CUSTOMER_GRANTS[r.name] ?? []),
        ]);
        return {
          name: r.name,
          grants: toSorted(keys(r.grants).filter((k) => !delta.has(k))),
        };
      }),
    );
  });
});
/**
 * customer-credit / T1 (S9) — read/update:CustomerCredit and
 * approve:CreditLimitOverride go to the factory Manager only (it stays the top
 * role: no rank propagation). Existing databases:
 * scripts/ops/grant-customer-credit-permissions.cjs, run after the transfer
 * script.
 */
describe('customer-credit — credit grants', () => {
  const creditScript =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../../../scripts/ops/grant-customer-credit-permissions.cjs') as {
      ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
      FACTORY_PRE_CREDIT_ROLES: Array<{
        name: string;
        grants: Array<{ subject: string; action: string }>;
      }>;
    };
  const CREDIT_KEYS = [
    'CustomerCredit:read',
    'CustomerCredit:update',
    'CreditLimitOverride:approve',
  ];

  it('the credit delta is exactly the three credit permissions, Manager only', () => {
    expect(
      Object.fromEntries(
        Object.entries(CUSTOMER_CREDIT_GRANTS).map(([k, v]) => [k, keys(v)]),
      ),
    ).toEqual({ Manager: CREDIT_KEYS });
  });

  it('they are every registered credit permission', () => {
    expect(
      PERMISSION_REGISTRY.filter((p) =>
        ['CustomerCredit', 'CreditLimitOverride'].includes(String(p.subject)),
      )
        .map(grantKey)
        .sort(),
    ).toEqual([...CREDIT_KEYS].sort());
  });

  it('only the factory Manager holds them; Cashier, Vendedor and Repartidor do not', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      const held = keys(role.grants);
      for (const key of CREDIT_KEYS)
        expect(held.includes(key)).toBe(role.name === 'Manager');
    }
  });

  it('prisma/seed.ts gives the Manager every credit permission', () => {
    const manager = seedArray('managerPermissionKeys');
    for (const key of CREDIT_KEYS) expect(manager).toContain(key);
  });

  it('the credit ops script mirrors CUSTOMER_CREDIT_GRANTS', () => {
    expect(creditScript.ROLE_GRANTS).toEqual(
      Object.fromEntries(
        Object.entries(CUSTOMER_CREDIT_GRANTS).map(([k, v]) => [
          k,
          v.map(({ subject, action }) => ({ subject, action })),
        ]),
      ),
    );
  });

  it('the script pre-credit baseline = DEFAULT_TENANT_ROLES minus the credit delta (run order wave 1, r2, barcode, receiving, transfers, credit)', () => {
    const toSorted = (list: string[]) => [...new Set(list)].sort();
    expect(
      creditScript.FACTORY_PRE_CREDIT_ROLES.map((r) => ({
        name: r.name,
        grants: toSorted(r.grants.map((gr) => `${gr.subject}:${gr.action}`)),
      })),
    ).toEqual(
      DEFAULT_TENANT_ROLES.map((r) => {
        const delta = new Set([
          ...keys(CUSTOMER_CREDIT_GRANTS[r.name] ?? []),
          ...keys(BOT_SALE_CANCEL_GRANTS[r.name] ?? []),
          ...keys(LINKED_CUSTOMER_MONEY_GRANTS[r.name] ?? []),
          ...keys(MOVE_SALE_GRANTS[r.name] ?? []),
          ...keys(MOVE_USER_CUSTOMER_GRANTS[r.name] ?? []),
        ]);
        return {
          name: r.name,
          grants: toSorted(keys(r.grants).filter((k) => !delta.has(k))),
        };
      }),
    );
  });
});

/**
 * bot-sale-cancel / T2 (S9, S12, owner L6) — update:RefundDeduction and
 * approve:SaleCancellation go to the factory Manager only (it stays the top
 * role: no rank propagation). Existing databases:
 * scripts/ops/grant-sale-cancel-permissions.cjs, run after the credit script.
 */
describe('bot-sale-cancel — refund deduction and cancellation approval grants', () => {
  const saleCancelScript =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../../../scripts/ops/grant-sale-cancel-permissions.cjs') as {
      ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
      FACTORY_PRE_SALE_CANCEL_ROLES: Array<{
        name: string;
        grants: Array<{ subject: string; action: string }>;
      }>;
    };
  const NEW_KEYS = [
    'RefundDeduction:update',
    'SaleCancellation:approve',
    // T3 (doc 74 §10, owner L6).
    'SaleRefund:read',
    'SaleRefund:update',
    'RefundBankDetails:read',
    // T4 (doc 74 §10, owner L5).
    'CustomerStoreCredit:read',
    'CustomerStoreCredit:update',
  ];

  it('the delta is exactly the seven permissions, Manager only', () => {
    expect(
      Object.fromEntries(
        Object.entries(BOT_SALE_CANCEL_GRANTS).map(([k, v]) => [k, keys(v)]),
      ),
    ).toEqual({ Manager: NEW_KEYS });
  });

  it('they are every registered RefundDeduction / SaleCancellation / SaleRefund / RefundBankDetails / CustomerStoreCredit permission', () => {
    expect(
      PERMISSION_REGISTRY.filter((p) =>
        [
          'RefundDeduction',
          'SaleCancellation',
          'SaleRefund',
          'RefundBankDetails',
          'CustomerStoreCredit',
        ].includes(String(p.subject)),
      )
        .map(grantKey)
        .sort(),
    ).toEqual([...NEW_KEYS].sort());
  });

  it('only the factory Manager holds them', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      const held = keys(role.grants);
      for (const key of NEW_KEYS)
        expect(held.includes(key)).toBe(role.name === 'Manager');
    }
  });

  it('prisma/seed.ts gives the Manager all of them', () => {
    const manager = seedArray('managerPermissionKeys');
    for (const key of NEW_KEYS) expect(manager).toContain(key);
  });

  it('the ops script mirrors BOT_SALE_CANCEL_GRANTS', () => {
    expect(saleCancelScript.ROLE_GRANTS).toEqual(
      Object.fromEntries(
        Object.entries(BOT_SALE_CANCEL_GRANTS).map(([k, v]) => [
          k,
          v.map(({ subject, action }) => ({ subject, action })),
        ]),
      ),
    );
  });

  it('the script pre-sale-cancel baseline = DEFAULT_TENANT_ROLES minus this delta', () => {
    const toSorted = (list: string[]) => [...new Set(list)].sort();
    expect(
      saleCancelScript.FACTORY_PRE_SALE_CANCEL_ROLES.map((r) => ({
        name: r.name,
        grants: toSorted(r.grants.map((gr) => `${gr.subject}:${gr.action}`)),
      })),
    ).toEqual(
      DEFAULT_TENANT_ROLES.map((r) => {
        const delta = new Set([
          ...keys(BOT_SALE_CANCEL_GRANTS[r.name] ?? []),
          ...keys(LINKED_CUSTOMER_MONEY_GRANTS[r.name] ?? []),
          ...keys(MOVE_SALE_GRANTS[r.name] ?? []),
          ...keys(MOVE_USER_CUSTOMER_GRANTS[r.name] ?? []),
        ]);
        return {
          name: r.name,
          grants: toSorted(keys(r.grants).filter((k) => !delta.has(k))),
        };
      }),
    );
  });
});

/**
 * linked-customers / T12 (S6, doc 76 §8, §9.4, §9.8) — the phase 5 money
 * keys: update:LinkedCustomerMoneySettings (the business setting, §9.4),
 * read:InterBranchBalance and create:InterBranchSettlement (phase 5b, §9.8;
 * registered now, no route yet). The factory Manager is the top factory role
 * (no owner/admin role exists), so it gets the three, like the comparable
 * money keys (update:CustomerStoreCredit, update:CustomerCredit); nobody
 * else. Existing databases:
 * scripts/ops/grant-linked-customer-money-permissions.cjs, run after the
 * sale-cancel script.
 */
describe('linked-customers — shared money grants', () => {
  const moneyScript =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../../../scripts/ops/grant-linked-customer-money-permissions.cjs') as {
      ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
      FACTORY_PRE_LINKED_MONEY_ROLES: Array<{
        name: string;
        grants: Array<{ subject: string; action: string }>;
      }>;
    };
  const NEW_KEYS = [
    'LinkedCustomerMoneySettings:update',
    'InterBranchBalance:read',
    'InterBranchSettlement:create',
  ];

  it('the delta is exactly the three keys, Manager only', () => {
    expect(
      Object.fromEntries(
        Object.entries(LINKED_CUSTOMER_MONEY_GRANTS).map(([k, v]) => [
          k,
          keys(v),
        ]),
      ),
    ).toEqual({ Manager: NEW_KEYS });
  });

  it('they are every registered LinkedCustomerMoneySettings / InterBranchBalance / InterBranchSettlement permission', () => {
    expect(
      PERMISSION_REGISTRY.filter((p) =>
        [
          'LinkedCustomerMoneySettings',
          'InterBranchBalance',
          'InterBranchSettlement',
        ].includes(String(p.subject)),
      )
        .map(grantKey)
        .sort(),
    ).toEqual([...NEW_KEYS].sort());
  });

  it('only the factory Manager holds them', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      const held = keys(role.grants);
      for (const key of NEW_KEYS)
        expect(held.includes(key)).toBe(role.name === 'Manager');
    }
  });

  it('prisma/seed.ts gives the Manager all of them', () => {
    const manager = seedArray('managerPermissionKeys');
    for (const key of NEW_KEYS) expect(manager).toContain(key);
  });

  it('the ops script mirrors LINKED_CUSTOMER_MONEY_GRANTS', () => {
    expect(moneyScript.ROLE_GRANTS).toEqual(
      Object.fromEntries(
        Object.entries(LINKED_CUSTOMER_MONEY_GRANTS).map(([k, v]) => [
          k,
          v.map(({ subject, action }) => ({ subject, action })),
        ]),
      ),
    );
  });

  it('the script pre-linked-money baseline = DEFAULT_TENANT_ROLES minus this delta', () => {
    const toSorted = (list: string[]) => [...new Set(list)].sort();
    expect(
      moneyScript.FACTORY_PRE_LINKED_MONEY_ROLES.map((r) => ({
        name: r.name,
        grants: toSorted(r.grants.map((gr) => `${gr.subject}:${gr.action}`)),
      })),
    ).toEqual(
      DEFAULT_TENANT_ROLES.map((r) => {
        const delta = new Set([
          ...keys(LINKED_CUSTOMER_MONEY_GRANTS[r.name] ?? []),
          ...keys(MOVE_SALE_GRANTS[r.name] ?? []),
          ...keys(MOVE_USER_CUSTOMER_GRANTS[r.name] ?? []),
        ]);
        return {
          name: r.name,
          grants: toSorted(keys(r.grants).filter((k) => !delta.has(k))),
        };
      }),
    );
  });
});

/**
 * move-sale / T1 (S7, S8; doc 79 §8) — move:Sale (new action `move`,
 * subject Sale), needed in BOTH sucursales (origin and target). The factory
 * Manager gets it (top factory role: no rank propagation); nobody else.
 * Existing databases: scripts/ops/grant-move-sale-permissions.cjs, run after
 * the linked-money script.
 */
describe('move-sale — move:Sale grant', () => {
  const moveScript =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../../../scripts/ops/grant-move-sale-permissions.cjs') as {
      ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
      FACTORY_PRE_MOVE_SALE_ROLES: Array<{
        name: string;
        grants: Array<{ subject: string; action: string }>;
      }>;
    };
  const NEW_KEYS = ['Sale:move'];

  it('the delta is exactly move:Sale, Manager only', () => {
    expect(
      Object.fromEntries(
        Object.entries(MOVE_SALE_GRANTS).map(([k, v]) => [k, keys(v)]),
      ),
    ).toEqual({ Manager: NEW_KEYS });
  });

  it('it is the only registered `move` permission on Sale', () => {
    expect(
      PERMISSION_REGISTRY.filter(
        (p) => String(p.action) === 'move' && p.subject === 'Sale',
      ).map(grantKey),
    ).toEqual(NEW_KEYS);
  });

  it('only the factory Manager holds it', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      const held = keys(role.grants);
      for (const key of NEW_KEYS)
        expect(held.includes(key)).toBe(role.name === 'Manager');
    }
  });

  it('prisma/seed.ts gives the Manager move:Sale', () => {
    const manager = seedArray('managerPermissionKeys');
    for (const key of NEW_KEYS) expect(manager).toContain(key);
  });

  it('the ops script mirrors MOVE_SALE_GRANTS', () => {
    expect(moveScript.ROLE_GRANTS).toEqual(
      Object.fromEntries(
        Object.entries(MOVE_SALE_GRANTS).map(([k, v]) => [
          k,
          v.map(({ subject, action }) => ({ subject, action })),
        ]),
      ),
    );
  });

  it('the script pre-move-sale baseline = DEFAULT_TENANT_ROLES minus this delta', () => {
    const toSorted = (list: string[]) => [...new Set(list)].sort();
    expect(
      moveScript.FACTORY_PRE_MOVE_SALE_ROLES.map((r) => ({
        name: r.name,
        grants: toSorted(r.grants.map((gr) => `${gr.subject}:${gr.action}`)),
      })),
    ).toEqual(
      DEFAULT_TENANT_ROLES.map((r) => {
        const delta = new Set([
          ...keys(MOVE_SALE_GRANTS[r.name] ?? []),
          ...keys(MOVE_USER_CUSTOMER_GRANTS[r.name] ?? []),
        ]);
        return {
          name: r.name,
          grants: toSorted(keys(r.grants).filter((k) => !delta.has(k))),
        };
      }),
    );
  });
});

/**
 * move-user-customer / T5 (S6; doc 80 §2) — move:User («Mover empleado») and
 * move:Customer («Mover cliente»), needed in BOTH sucursales (origin and
 * target). The factory Manager gets them (top factory role: no rank
 * propagation); nobody else. Existing databases:
 * scripts/ops/grant-move-user-customer-permissions.cjs, run after the
 * move-sale script.
 */
describe('move-user-customer — move:User and move:Customer grants', () => {
  const moveScript =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../../../scripts/ops/grant-move-user-customer-permissions.cjs') as {
      ROLE_GRANTS: Record<string, Array<{ subject: string; action: string }>>;
      FACTORY_PRE_MOVE_USER_CUSTOMER_ROLES: Array<{
        name: string;
        grants: Array<{ subject: string; action: string }>;
      }>;
    };
  const NEW_KEYS = ['User:move', 'Customer:move'];

  it('the delta is exactly move:User and move:Customer, Manager only', () => {
    expect(
      Object.fromEntries(
        Object.entries(MOVE_USER_CUSTOMER_GRANTS).map(([k, v]) => [k, keys(v)]),
      ),
    ).toEqual({ Manager: NEW_KEYS });
  });

  it('the registered `move` permissions are move:Sale, move:User and move:Customer, with Spanish labels', () => {
    const rows = PERMISSION_REGISTRY.filter((p) => String(p.action) === 'move');
    expect(rows.map(grantKey)).toEqual(['Sale:move', ...NEW_KEYS]);
    expect(
      rows
        .filter((p) => p.subject !== 'Sale')
        .map((p) => p.description.split(' (')[0]),
    ).toEqual(['Mover empleado', 'Mover cliente']);
  });

  it('only the factory Manager holds them', () => {
    for (const role of DEFAULT_TENANT_ROLES) {
      const held = keys(role.grants);
      for (const key of NEW_KEYS)
        expect(held.includes(key)).toBe(role.name === 'Manager');
    }
  });

  it('prisma/seed.ts gives the Manager move:User and move:Customer', () => {
    const manager = seedArray('managerPermissionKeys');
    for (const key of NEW_KEYS) expect(manager).toContain(key);
  });

  it('the ops script mirrors MOVE_USER_CUSTOMER_GRANTS', () => {
    expect(moveScript.ROLE_GRANTS).toEqual(
      Object.fromEntries(
        Object.entries(MOVE_USER_CUSTOMER_GRANTS).map(([k, v]) => [
          k,
          v.map(({ subject, action }) => ({ subject, action })),
        ]),
      ),
    );
  });

  it('the script pre-move-user-customer baseline = DEFAULT_TENANT_ROLES minus this delta', () => {
    const toSorted = (list: string[]) => [...new Set(list)].sort();
    expect(
      moveScript.FACTORY_PRE_MOVE_USER_CUSTOMER_ROLES.map((r) => ({
        name: r.name,
        grants: toSorted(r.grants.map((gr) => `${gr.subject}:${gr.action}`)),
      })),
    ).toEqual(
      DEFAULT_TENANT_ROLES.map((r) => {
        const delta = new Set(keys(MOVE_USER_CUSTOMER_GRANTS[r.name] ?? []));
        return {
          name: r.name,
          grants: toSorted(keys(r.grants).filter((k) => !delta.has(k))),
        };
      }),
    );
  });
});
