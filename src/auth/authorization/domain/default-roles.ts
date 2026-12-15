/**
 * Default ("factory") roles of a sucursal — ADMIN-SISTEMA-02, D1, D2, D5,
 * VENTAS-12, ROLES-18/19.
 *
 * One definition for three writers:
 *   - prisma/seed.ts (its `managerPermissionKeys` / `cashierPermissionKeys` /
 *     `sellerPermissionKeys` / `driverPermissionKeys` arrays are pinned to
 *     these lists by default-roles.spec.ts — the seed cannot import app code
 *     that is not side-effect free, and older pin specs parse its text);
 *   - TenantsService.create, which seeds them into every new sucursal;
 *   - scripts/ops/grant-audit-wave1-permissions.cjs,
 *     scripts/ops/grant-audit-r2-permissions.cjs,
 *     scripts/ops/grant-barcode-permissions.cjs and
 *     scripts/ops/grant-procurement-receiving-permissions.cjs, for existing
 *     databases
 *     (their delta lists are pinned by the same spec).
 *
 * Authorization is always by permission, never by role name (owner rule S4).
 * The names only identify the factory rows; they are marked `isSystem` so
 * they cannot be deleted (permissions stay editable).
 */
import type { AppActions, AppSubjects } from './permission';

export type RoleGrant = { subject: AppSubjects; action: AppActions };

export interface DefaultRoleDefinition {
  name: string;
  description: string;
  grants: readonly RoleGrant[];
}

const g = (subject: AppSubjects, ...actions: AppActions[]): RoleGrant[] =>
  actions.map((action) => ({ subject, action }));

/** Cash duties of whoever operates an open register (D1 «abrir caja»). */
const CASH_OPERATION: RoleGrant[] = [
  ...g('CashRegister', 'read'),
  ...g('CashSession', 'create', 'read'),
  ...g('CashCount', 'create'),
  ...g('CashIn', 'create'),
  ...g('CashOut', 'create'),
  ...g('CashHandover', 'create', 'read'),
];

export const MANAGER_DEFAULT_GRANTS: readonly RoleGrant[] = [
  ...g('Product', 'create', 'read', 'update', 'delete'),
  // D3 — cost and margins: «solo inventario o gerencia».
  ...g('ProductCost', 'read'),
  ...g('ShippingSettings', 'read', 'update'),
  ...g('Sale', 'create', 'read', 'update', 'delete'),
  ...g('Customer', 'create', 'read', 'update', 'delete'),
  ...g('Role', 'read'),
  ...g('Brand', 'create', 'read', 'update', 'delete'),
  ...g('Category', 'create', 'read', 'update', 'delete'),
  ...g('TenantMembership', 'create', 'read', 'update', 'delete'),
  ...g('File', 'create', 'read', 'delete'),
  ...g('Employee', 'create', 'read', 'update', 'delete'),
  ...g('EmployeeSalary', 'create', 'read'),
  ...g('EmployeeDocument', 'create', 'read', 'delete'),
  ...g('EmployeeTimeOff', 'create', 'read', 'update', 'delete'),
  ...g('EmployeeTimeOffMedical', 'read'),
  ...g('EmployeeEmergencyContact', 'create', 'read', 'update', 'delete'),
  ...g('GlobalPriceList', 'read'),
  ...g('SatKey', 'read'),
  ...g('HumanDecision', 'read', 'update'),
  ...g('DeliveryZone', 'read', 'validate', 'manage'),
  ...g('ChatbotRequest', 'read', 'update'),
  ...g('ChatbotRequestAssignment', 'update'),
  ...g('ChatbotConversation', 'read'),
  ...g('ChatbotEscalation', 'read'),
  ...g('CustomerPhone', 'read'),
  ...g('ChatbotSettings', 'read', 'update'),
  ...g('Backorder', 'read', 'update'),
  // D1 «guías» — carrier shipments / labels.
  ...g('Shipment', 'read', 'create', 'delete', 'manage'),
  ...g('ShippingCharge', 'update'),
  ...g('PosSettings', 'read', 'update'),
  ...g('PriceOverride', 'validate'),
  ...g('SalePromotion', 'delete'),
  // D1 «Resumen».
  ...g('Analytics', 'read'),
  // D1 «Usuarios» (tenant-scoped in AdminUserService).
  ...g('User', 'create', 'read', 'update', 'delete'),
  // D1 «abrir caja»: open a shift and count it.
  ...g('CashRegister', 'read'),
  ...g('CashSession', 'create', 'read'),
  ...g('CashCount', 'create'),
  // Cash supervision production Managers already perform (manage registers,
  // receive handovers, verify, close, audit).
  ...g('CashRegister', 'create', 'update'),
  ...g('CashHandover', 'read', 'update'),
  ...g('CashVerification', 'create'),
  ...g('CashClosing', 'create', 'read'),
  ...g('CashSessionAudit', 'read'),
  // Strict rank (account-rank.ts): the Manager must hold a STRICT superset
  // of the roles it manages (D1 «Usuarios»), so it also gets the Cashier's
  // cash in/out + handover and the delivery routes production Managers run
  // (owner may revisit the cash duties).
  ...g('CashIn', 'create'),
  ...g('CashOut', 'create'),
  ...g('CashHandover', 'create'),
  ...g('DeliveryRoute', 'create', 'read', 'update', 'delete'),
  // audit-decisions-r2 (S3) — D-1 rank: the Repartidor holds it, so the
  // Manager does too. It only ever starts the Manager's OWN routes; starting
  // any route stays under create + update:DeliveryRoute.
  ...g('DeliveryRoute', 'start'),
  // audit-decisions-r2 L12 (owner) — online catalog settings; removable from
  // Admin → Roles.
  ...g('TenantCatalogSettings', 'read', 'update'),
  // audit-decisions-r2 (S9, L4) — driver cash: hand over (D-1 rank with the
  // Repartidor), receive (D-1 rank with the Cashier) and the custody list.
  ...g('DriverCashHandover', 'create', 'update'),
  ...g('DriverCashCustody', 'read'),
  // D1 «comprobantes» — transfer receipt evidence review.
  ...g('ReceiptEvidence', 'read', 'update'),
  // D5 / VENTAS-12 — comment sales.
  ...g('SaleComment', 'create', 'read', 'update', 'delete'),
  // barcode-assignment (S1) — «Gerente de fábrica: lo trae» (also D-1 rank
  // with the Cashier).
  ...g('ProductBarcode', 'update'),
  // po-receiving (owner: «Solo Manager (todos los de recepción)») — receive,
  // read, mark paid, reverse, close short and receiving settings. Manager
  // only; removable from Admin → Roles.
  ...g('ProcurementGoodsReceipt', 'read', 'create', 'update'),
  ...g('ProcurementGoodsReceiptReversal', 'create'),
  ...g('ProcurementOrderClosure', 'create'),
  ...g('ProcurementReceivingSettings', 'read', 'update'),
  // branch-transfers (S11) — every transfer permission and the transfer
  // settings. Manager only; removable from Admin → Roles.
  ...g(
    'BranchTransfer',
    'read',
    'create',
    'send',
    'receive',
    'cancel',
    'resolve',
  ),
  ...g('BranchTransferSettings', 'read', 'update'),
  // customer-credit (S9) — read / edit customer credit and approve a charge
  // over the limit or with overdue debt. Manager only; removable from
  // Admin → Roles.
  ...g('CustomerCredit', 'read', 'update'),
  ...g('CreditLimitOverride', 'approve'),
  // bot-sale-cancel (S9, S12, owner L6) — change refund deductions and
  // resolve the bot's cancellation requests. Manager only; removable from
  // Admin → Roles.
  ...g('RefundDeduction', 'update'),
  ...g('SaleCancellation', 'approve'),
  // bot-sale-cancel / T3 (S10, S13; doc 74 §10, owner L6) — the refunds
  // screen (list / detail, settlements, destination) and the full CLABE.
  // Manager only; removable from Admin → Roles.
  ...g('SaleRefund', 'read', 'update'),
  ...g('RefundBankDetails', 'read'),
  // bot-sale-cancel / T4 (S11; doc 74 §8, §10, owner L5) — store credit
  // movements and manual adjustments. Manager only; removable from Admin →
  // Roles.
  ...g('CustomerStoreCredit', 'read', 'update'),
  // linked-customers / T12 (S6; doc 76 §8, §9.4, §9.8) — the business-wide
  // shared money switches and (phase 5b) the inter-branch account. Manager
  // only (top factory role, like the other money keys); removable from Admin
  // → Roles.
  ...g('LinkedCustomerMoneySettings', 'update'),
  ...g('InterBranchBalance', 'read'),
  ...g('InterBranchSettlement', 'create'),
  // move-sale / T1 (S7, S8; doc 79 §8) — move a sale to another sucursal
  // (needed in both). «Se asigna de fábrica al rol Gerente»; removable from
  // Admin → Roles.
  ...g('Sale', 'move'),
  // move-user-customer / T5 (S6; doc 80 §2) — move a staff user or a customer
  // to another sucursal (needed in both). Manager only by default; removable
  // from Admin → Roles.
  ...g('User', 'move'),
  ...g('Customer', 'move'),
];

export const CASHIER_DEFAULT_GRANTS: readonly RoleGrant[] = [
  // `update:Sale` is what adds lines and charges a POS draft.
  ...g('Sale', 'create', 'read', 'update'),
  ...g('Product', 'read'),
  ...g('Customer', 'read'),
  ...g('Brand', 'read'),
  ...g('Category', 'read'),
  ...g('GlobalPriceList', 'read'),
  ...g('HumanDecision', 'read'),
  ...g('ChatbotRequest', 'read', 'update'),
  ...g('ChatbotConversation', 'read'),
  ...g('Backorder', 'read'),
  ...g('Shipment', 'read', 'create'),
  ...CASH_OPERATION,
  // D5 / VENTAS-12 — comment sales.
  ...g('SaleComment', 'create', 'read'),
  // audit-decisions-r2 (S9) — receive driver cash into the open session.
  ...g('DriverCashHandover', 'update'),
  // barcode-assignment (S1) — assign / remove barcodes only; editing the
  // rest of the product stays under update:Product (owner: flexibility).
  ...g('ProductBarcode', 'update'),
];

/** D2 «Vendedor: que pueda vender» — sells, no inventory, no cash. */
export const SELLER_DEFAULT_GRANTS: readonly RoleGrant[] = [
  ...g('Product', 'read'),
  ...g('Category', 'read'),
  ...g('Brand', 'read'),
  ...g('Customer', 'read'),
  ...g('Sale', 'create', 'read', 'update'),
  ...g('GlobalPriceList', 'read'),
  // audit-decisions-r2 (S1) — read:SaleComment now gates the comments of the
  // sale detail; the Vendedor kept seeing them before, so it keeps the row.
  ...g('SaleComment', 'read'),
];

/** Delivery driver: only its routes (ownership enforced by the service). */
export const DRIVER_DEFAULT_GRANTS: readonly RoleGrant[] = [
  ...g('DeliveryRoute', 'read', 'update'),
  // audit-decisions-r2 (S3) — «Iniciar mis rutas asignadas» (own routes only).
  ...g('DeliveryRoute', 'start'),
  // audit-decisions-r2 (S4) — unmasked customer phones on its stops
  // (removable from Admin → Roles).
  ...g('CustomerPhone', 'read'),
  // audit-decisions-r2 (S9) — hand over the cash collected without a
  // register and read its own balance «en manos».
  ...g('DriverCashHandover', 'create'),
];

export const DEFAULT_TENANT_ROLES: readonly DefaultRoleDefinition[] = [
  {
    name: 'Manager',
    description: 'Gerente: acceso completo a la sucursal',
    grants: MANAGER_DEFAULT_GRANTS,
  },
  {
    name: 'Cashier',
    description: 'Cajero: ventas, cobros y caja',
    grants: CASHIER_DEFAULT_GRANTS,
  },
  {
    name: 'Vendedor',
    description:
      'Vendedor de mostrador: vende y consulta catálogo, sin inventario ni caja',
    grants: SELLER_DEFAULT_GRANTS,
  },
  {
    name: 'Repartidor',
    description: 'Repartidor: rutas y entregas asignadas',
    grants: DRIVER_DEFAULT_GRANTS,
  },
];

/**
 * Audit wave 1 delta for EXISTING databases (owner decisions D1, D2, D3, D5;
 * VENTAS-12) = new defaults − the pre-wave-1 seed (pinned by
 * default-roles.spec.ts, D-3). Additive only; roles matched by name,
 * case-insensitively. Production roles that already hold a row skip it.
 */
export const AUDIT_WAVE1_GRANTS: Readonly<
  Record<string, readonly RoleGrant[]>
> = {
  Manager: [
    ...g('Analytics', 'read'),
    ...g('User', 'create', 'read', 'update', 'delete'),
    ...g('CashRegister', 'create', 'read', 'update'),
    ...g('CashSession', 'create', 'read'),
    ...g('CashCount', 'create'),
    ...g('CashHandover', 'read', 'update'),
    ...g('CashVerification', 'create'),
    ...g('CashClosing', 'create', 'read'),
    ...g('CashSessionAudit', 'read'),
    // D-1 rank (Manager ⊇ Cashier, Repartidor).
    ...g('CashIn', 'create'),
    ...g('CashOut', 'create'),
    ...g('CashHandover', 'create'),
    ...g('DeliveryRoute', 'create', 'read', 'update', 'delete'),
    // Already in the old seed, but missing in production roles (ROLES-02).
    ...g('Shipment', 'read', 'create', 'delete', 'manage'),
    ...g('ReceiptEvidence', 'read', 'update'),
    ...g('SaleComment', 'create', 'read', 'update', 'delete'),
    // D3 — product cost and margins (new permission, nobody holds it yet).
    ...g('ProductCost', 'read'),
  ],
  Cashier: [
    ...g('Sale', 'update'),
    ...CASH_OPERATION,
    ...g('SaleComment', 'create', 'read'),
  ],
  Vendedor: [...g('Sale', 'create', 'update')],
};

/**
 * audit-decisions-r2 delta for EXISTING databases (S1, S3, S4, S9, L12) = new
 * defaults − wave-1 defaults (pinned by default-roles.spec.ts). Additive only.
 * Applied by scripts/ops/grant-audit-r2-permissions.cjs, AFTER the wave-1
 * script; it matches the factory role (isSystem + exact name, else a unique
 * case-insensitive name) and preserves rank: every role that held all pre-r2
 * permissions of Repartidor/Cashier/Vendedor also gets their new rows.
 */
export const AUDIT_R2_GRANTS: Readonly<Record<string, readonly RoleGrant[]>> =
  {
    Manager: [
      // D-1 rank (Manager ⊇ Repartidor).
      ...g('DeliveryRoute', 'start'),
      // L12 (owner) — online catalog settings, removable from Roles.
      ...g('TenantCatalogSettings', 'read', 'update'),
      // S9 — driver cash (D-1 rank ⊇ Repartidor + Cashier) and custody list.
      ...g('DriverCashHandover', 'create', 'update'),
      ...g('DriverCashCustody', 'read'),
    ],
    Repartidor: [
      ...g('DeliveryRoute', 'start'),
      ...g('CustomerPhone', 'read'),
      // S9 — hand over cash collected without a register; own balance.
      ...g('DriverCashHandover', 'create'),
    ],
    // S9 — receive driver cash into the open session.
    Cashier: [...g('DriverCashHandover', 'update')],
    // S1 — keeps seeing sale comments now that read:SaleComment gates them
    // (Manager and Cashier already hold it).
    Vendedor: [...g('SaleComment', 'read')],
  };

/**
 * barcode-assignment delta for EXISTING databases (S1) = new defaults − r2
 * defaults (pinned by default-roles.spec.ts). Additive only. Applied by
 * scripts/ops/grant-barcode-permissions.cjs AFTER the r2 script; same role
 * matching and rank preservation as the r2 script (every role that held all
 * pre-barcode permissions of the Cashier also gets the row).
 */
export const BARCODE_ASSIGNMENT_GRANTS: Readonly<
  Record<string, readonly RoleGrant[]>
> = {
  Manager: [...g('ProductBarcode', 'update')],
  Cashier: [...g('ProductBarcode', 'update')],
};

/**
 * po-receiving delta for EXISTING databases (owner: «Solo Manager (todos los
 * de recepción)») = new defaults − barcode defaults (pinned by
 * default-roles.spec.ts). Additive only. Applied by
 * scripts/ops/grant-procurement-receiving-permissions.cjs AFTER the barcode
 * script; same role matching as the barcode script. The Manager is the top
 * factory role, so nothing propagates (custom roles above it are reported).
 */
export const PROCUREMENT_RECEIVING_GRANTS: Readonly<
  Record<string, readonly RoleGrant[]>
> = {
  Manager: [
    ...g('ProcurementGoodsReceipt', 'read', 'create', 'update'),
    ...g('ProcurementGoodsReceiptReversal', 'create'),
    ...g('ProcurementOrderClosure', 'create'),
    ...g('ProcurementReceivingSettings', 'read', 'update'),
  ],
};

/**
 * branch-transfers delta for EXISTING databases (S11: «The factory Manager
 * gets them and a grant script covers existing tenants, as with receiving») =
 * new defaults − receiving defaults (pinned by default-roles.spec.ts).
 * Additive only. Applied by scripts/ops/grant-branch-transfer-permissions.cjs
 * AFTER the receiving script; same role matching. The Manager is the top
 * factory role, so nothing propagates (custom roles above it are reported).
 */
export const BRANCH_TRANSFER_GRANTS: Readonly<
  Record<string, readonly RoleGrant[]>
> = {
  Manager: [
    ...g(
      'BranchTransfer',
      'read',
      'create',
      'send',
      'receive',
      'cancel',
      'resolve',
    ),
    ...g('BranchTransferSettings', 'read', 'update'),
  ],
};

/**
 * customer-credit delta for EXISTING databases (S9: «the factory Manager gets
 * them, with a grant script») = new defaults − transfer defaults (pinned by
 * default-roles.spec.ts). Additive only. Applied by
 * scripts/ops/grant-customer-credit-permissions.cjs AFTER the transfer
 * script; same role matching. The Manager is the top factory role, so
 * nothing propagates (custom roles above it are reported).
 */
export const CUSTOMER_CREDIT_GRANTS: Readonly<
  Record<string, readonly RoleGrant[]>
> = {
  Manager: [
    ...g('CustomerCredit', 'read', 'update'),
    ...g('CreditLimitOverride', 'approve'),
  ],
};

/**
 * bot-sale-cancel / T2 delta for EXISTING databases (S9, S12, owner L6: the
 * factory Manager gets them) = new defaults − credit defaults (pinned by
 * default-roles.spec.ts). Additive only. Applied by
 * scripts/ops/grant-sale-cancel-permissions.cjs AFTER the credit script; same
 * role matching. The Manager is the top factory role, so nothing propagates
 * (custom roles above it are reported).
 */
export const BOT_SALE_CANCEL_GRANTS: Readonly<
  Record<string, readonly RoleGrant[]>
> = {
  Manager: [
    ...g('RefundDeduction', 'update'),
    ...g('SaleCancellation', 'approve'),
    // T3 (doc 74 §10) — the refunds screen and the full CLABE (L6).
    ...g('SaleRefund', 'read', 'update'),
    ...g('RefundBankDetails', 'read'),
    // T4 (doc 74 §10) — store credit movements and adjustments (L5).
    ...g('CustomerStoreCredit', 'read', 'update'),
  ],
};

/**
 * linked-customers / T12 delta for EXISTING databases (S6; doc 76 §8, §9.4,
 * §9.8: the factory Manager gets them) = new defaults − sale-cancel defaults
 * (pinned by default-roles.spec.ts). Additive only. Applied by
 * scripts/ops/grant-linked-customer-money-permissions.cjs AFTER the
 * sale-cancel script; same role matching. The Manager is the top factory
 * role, so nothing propagates (custom roles above it are reported).
 */
export const LINKED_CUSTOMER_MONEY_GRANTS: Readonly<
  Record<string, readonly RoleGrant[]>
> = {
  Manager: [
    ...g('LinkedCustomerMoneySettings', 'update'),
    // Phase 5b (doc 76 §9.8), registered with phase 5a.
    ...g('InterBranchBalance', 'read'),
    ...g('InterBranchSettlement', 'create'),
  ],
};

/**
 * move-sale / T1 delta for EXISTING databases (S7, S8; doc 79 §8: «Se asigna
 * de fábrica al rol Gerente») = new defaults − linked-money defaults (pinned
 * by default-roles.spec.ts). Additive only. Applied by
 * scripts/ops/grant-move-sale-permissions.cjs AFTER the linked-money script;
 * same role matching. The Manager is the top factory role, so nothing
 * propagates (custom roles above it are reported).
 */
export const MOVE_SALE_GRANTS: Readonly<Record<string, readonly RoleGrant[]>> =
  {
    Manager: [...g('Sale', 'move')],
  };

/**
 * move-user-customer / T5 delta for EXISTING databases (S6; doc 80 §2: «Por
 * omisión solo las tiene Manager») = new defaults − move-sale defaults
 * (pinned by default-roles.spec.ts). Additive only. Applied by
 * scripts/ops/grant-move-user-customer-permissions.cjs AFTER the move-sale
 * script; same role matching. The Manager is the top factory role, so
 * nothing propagates (custom roles above it are reported).
 */
export const MOVE_USER_CUSTOMER_GRANTS: Readonly<
  Record<string, readonly RoleGrant[]>
> = {
  Manager: [...g('User', 'move'), ...g('Customer', 'move')],
};

/**
 * ROLES-19 — `Order` is a dead subject (no route checks it; the role editor
 * hides it), yet the old seed granted it to the Manager, so the editor's
 * counter showed 4 permissions nobody can see or remove.
 */
export const OBSOLETE_ROLE_GRANTS: readonly RoleGrant[] = g(
  'Order',
  'create',
  'read',
  'update',
  'delete',
  'manage',
);

export const grantKey = (grant: RoleGrant): string =>
  `${grant.subject}:${grant.action}`;
