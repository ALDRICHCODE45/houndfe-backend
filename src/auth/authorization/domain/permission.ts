/**
 * Permission Registry - Central definition of all application permissions.
 *
 * CASL-compatible types and constants for authorization.
 *
 * WHY Registry: Single source of truth for permissions, ensures type safety
 * across decorators, guards, and ability checks.
 *
 * WHY MongoAbility: Same API as PureAbility but supports field-level
 * conditions for future ownership-based permissions (e.g., "update own Product").
 */

import { MongoAbility } from '@casl/ability';
import { EDITORIAL_PERMISSIONS } from '../../../catalog-editorial/domain/editorial-permissions';

/** All possible actions users can perform. */
export type AppActions =
  | 'create'
  | 'read'
  | 'update'
  | 'publish'
  | 'delete'
  | 'batch_delete'
  // shipping-zones / T1 (S3) — decide an unknown postal code's delivery zone.
  | 'validate'
  // customers-bulk-actions / T1 (owner L3) — export customer data as a file
  // (`export:Customer`). Checked as an EXPLICIT row: `manage:Customer` does
  // not imply it (see src/customers/bulk/customer-export.permission.ts).
  | 'export'
  // audit-decisions-r2 / T1 (S3) — `start:DeliveryRoute` «Iniciar mis rutas
  // asignadas». Only ever matches the caller's own routes
  // (casl-ability.factory.ts); managing routes stays under create.
  | 'start'
  // reserved-stock / T2 (S6) — `approve:ReservedStockOverride`: approve, with
  // a personal PIN, selling units deferred sales hold. An explicit row only.
  | 'approve'
  // branch-transfers / T1 (S11) — transfer lifecycle verbs on BranchTransfer
  // (send the draft, receive in the destination, cancel / recall, resolve a
  // shortage). Explicit rows only.
  | 'send'
  | 'receive'
  | 'cancel'
  | 'resolve'
  // move-sale / T1 (S7, S8; doc 79 §8) — `move:Sale`: move a sale to another
  // sucursal. Needed in BOTH sucursales (origin and target).
  // move-user-customer / T5 (S6; doc 80 §2) — also `move:User` and
  // `move:Customer`, same both-sucursales rule.
  | 'move'
  | 'manage';

/** All possible subjects (resources) in the application. */
export type AppSubjects =
  | 'Product'
  // audit-fixes D3 — purchase cost and margins of a product (read-only
  // visibility; writing the cost stays under create/update:Product).
  | 'ProductCost'
  // barcode-assignment / T1 (S1) — assign / remove the barcode of a product
  // or variant only (`update:ProductBarcode`); every other product field stays
  // under update:Product.
  | 'ProductBarcode'
  | 'ProcurementSupplier'
  | 'ProcurementPurchaseOrder'
  | 'ProcurementOrderConfirmation'
  | 'ProcurementOrderCancellation'
  // po-receiving / T1 (S11, doc 69 §6) — goods receipts (read/create, update =
  // payment status), their reversal, closing an order short and the
  // per-sucursal receiving settings. Separate grants; no default role.
  | 'ProcurementGoodsReceipt'
  | 'ProcurementGoodsReceiptReversal'
  | 'ProcurementOrderClosure'
  | 'ProcurementReceivingSettings'
  | 'InventoryJournal'
  | 'InventoryAdjustment'
  | 'ProductEditorialDraft'
  | 'Order'
  | 'Sale'
  | 'SatKey'
  | 'ReceiptEvidence'
  | 'User'
  | 'Role'
  | 'Tenant'
  | 'Brand'
  | 'Category'
  | 'GlobalPriceList'
  | 'TenantMembership'
  | 'Promotion'
  | 'Customer'
  | 'SaleComment'
  | 'SaleRefund'
  | 'File'
  | 'Employee'
  | 'EmployeeDocument'
  | 'EmployeeSalary'
  | 'EmployeeTimeOff'
  | 'EmployeeTimeOffMedical'
  | 'EmployeeEmergencyContact'
  | 'NotificationConfig'
  | 'Quotation'
  | 'PaymentDetail'
  | 'PaymentMethod'
  | 'DeliveryRoute'
  | 'TenantCatalogSettings'
  // shipping-zones / T2 — standard boxes and shipping origin per sucursal.
  | 'ShippingSettings'
  | 'Analytics'
  | 'HumanDecision'
  // shipping-zones / T1 — delivery zones per postal code and their validations.
  | 'DeliveryZone'
  // cash-register-closing / T2 (S3) — granular POS cash duties. Kept as
  // separate subjects (never an action-per-kind on CashMovement) so roles can
  // be composed per duty without a broad `update:CashSession` grant.
  | 'CashRegister'
  | 'CashSession'
  | 'CashCount'
  | 'CashIn'
  | 'CashOut'
  | 'CashVerification'
  | 'CashHandover'
  | 'CashClosing'
  | 'CashSessionAudit'
  // audit-decisions-r2 / T7 (S9) — driver cash collected at the door without
  // a register: the driver hands it over (and reads his balance), a cashier
  // receives it into an open session, the manager sees who holds it.
  | 'DriverCashHandover'
  | 'DriverCashCustody'
  // human-intervention / T1 (contract v1 §2.5) — chatbot requests. Like the
  // cash subjects, several are capabilities rather than tables so the
  // frontend's mirrored action list never grows.
  | 'ChatbotRequest'
  | 'ChatbotRequestAssignment'
  | 'ChatbotConversation'
  | 'ChatbotEscalation'
  | 'CustomerPhone'
  | 'ChatbotSettings'
  | 'ChatbotSettingsAllBranches'
  // restock-backorder / T5a (contract v1 §9) — staff list/detail/cancel of the
  // restock backorders («pedidos por reposición»).
  | 'Backorder'
  // pos-orders-shipping / T1 (S8, contract §10.7) — carrier shipments of POS
  // orders and the cashier shipping-charge adjustment.
  | 'Shipment'
  | 'ShippingCharge'
  // shipping-support-policy / T1 (S2, contract §2) — the versioned shipping
  // support policy («apoyo de envío») of the sucursal.
  | 'ShippingSupport'
  // pos-manager-approval / T1 (S1, S5) — per-sucursal POS settings and the
  // manager approval of manual prices / line discounts beyond the threshold.
  | 'PosSettings'
  | 'PriceOverride'
  // pos-manager-approval / T2 (S4, S5) — removing (and re-applying) an
  // AUTOMATIC promotion on a POS draft.
  | 'SalePromotion'
  // reserved-stock / T2 (S6) — manager approval to sell reserved stock.
  | 'ReservedStockOverride'
  // branch-transfers / T1 (S11) — transfers between sucursales and the
  // per-sucursal transfer settings.
  | 'BranchTransfer'
  | 'BranchTransferSettings'
  // customer-credit / T1 (S9) — customer credit (read the block / edit the
  // per-customer limit and term) and the manager approval of a charge over
  // the limit or with overdue debt (ALLOW_WITH_PIN).
  | 'CustomerCredit'
  | 'CreditLimitOverride'
  // bot-sale-cancel / T2 (S9, S12; doc 74 §10) — changing the expected
  // refund deductions, and resolving a bot CANCELLATION request.
  | 'RefundDeduction'
  | 'SaleCancellation'
  // bot-sale-cancel / T3 (S10, owner L6; doc 74 §5.3, §10) — seeing the full
  // CLABE of a refund destination (POST …/bank-details/reveal).
  | 'RefundBankDetails'
  // bot-sale-cancel / T4 (S11, owner L5; doc 74 §8, §10) — the customer's
  // store credit movements (read) and the manual adjustments / conversion to
  // a bank transfer (update). The balance itself is visible with read:Customer.
  | 'CustomerStoreCredit'
  // linked-customers / T12 (S6; doc 76 §8, §9.4) — the business-wide switches
  // of shared credit / store credit across linked customers (PUT needs it in
  // EVERY active sucursal). Phase 5b (§9.8, registered now, no route yet):
  // the inter-branch store credit account (read the balances / record a
  // settlement).
  | 'LinkedCustomerMoneySettings'
  | 'InterBranchBalance'
  | 'InterBranchSettlement'
  | 'all';

/**
 * CASL ability type for the application.
 *
 * The second generic is left open (`any`) because CASL types the
 * `AbilityBuilder.can(action, subject, conditions)` parameter through its
 * HKT (`ProduceGeneric`): for a plain-string subject union like
 * `AppSubjects` the derived instance type is `never`, so the builder's
 * conditions parameter resolves to `MongoQuery<never>` regardless of the
 * declared `MongoQuery<X>` — rejecting any condition shape. WU2's
 * conditional rule (`{ driverUserId: string }`, ADR-5) therefore needs an
 * open conditions type. Runtime condition evaluation is unaffected: the
 * guard re-checks against tagged subject instances and CASL evaluates the
 * mongo query against the instance object.
 */
export type AppAbility = MongoAbility<[AppActions, AppSubjects], any>;

/**
 * audit-decisions-r2 / T1 (S1) — subjects that stay registered (their rows
 * and old RolePermission links keep resolving) but gate nothing, so the role
 * editor must not offer them: GET /admin/permissions filters them out.
 * `Order` is dead since ROLES-19 (no route checks it).
 */
export const HIDDEN_PERMISSION_SUBJECTS: readonly AppSubjects[] = ['Order'];

/** Permission definition structure. */
export interface PermissionDefinition {
  subject: AppSubjects;
  action: AppActions;
  description: string;
}

/**
 * Complete permission registry.
 * Seeded into database on application bootstrap.
 */
export const PERMISSION_REGISTRY: readonly PermissionDefinition[] = [
  // Super admin permission
  { subject: 'all', action: 'manage', description: 'Full system access' },

  // Supplier management only; no default role assignment or broad manage row.
  {
    subject: 'ProcurementSupplier',
    action: 'create',
    description: 'Create suppliers',
  },
  {
    subject: 'ProcurementSupplier',
    action: 'read',
    description: 'View suppliers',
  },
  {
    subject: 'ProcurementSupplier',
    action: 'update',
    description: 'Edit, archive and reactivate suppliers',
  },
  {
    subject: 'ProcurementSupplier',
    action: 'delete',
    description: 'Permanently delete suppliers',
  },

  // Draft procurement only; ordinary roles require explicit grants.
  {
    subject: 'ProcurementPurchaseOrder',
    action: 'create',
    description: 'Create purchase-order drafts',
  },
  {
    subject: 'ProcurementPurchaseOrder',
    action: 'read',
    description: 'View purchase-order drafts',
  },
  {
    subject: 'ProcurementPurchaseOrder',
    action: 'update',
    description: 'Replace purchase-order drafts',
  },
  {
    subject: 'ProcurementPurchaseOrder',
    action: 'delete',
    description: 'Discard purchase-order drafts',
  },

  // Order transitions are configurable actions, not models; no default grants.
  {
    subject: 'ProcurementOrderConfirmation',
    action: 'create',
    description: 'Confirm purchase orders',
  },
  {
    subject: 'ProcurementOrderCancellation',
    action: 'create',
    description: 'Cancel purchase orders',
  },

  // po-receiving / T1 (S11, doc 69 §6): receive, read and reverse are
  // separate grants; no manage row. Default role: factory Manager only
  // (owner, default-roles.ts PROCUREMENT_RECEIVING_GRANTS).
  {
    subject: 'ProcurementGoodsReceipt',
    action: 'read',
    description: 'Ver recepciones de compra y sus costos',
  },
  {
    subject: 'ProcurementGoodsReceipt',
    action: 'create',
    description: 'Recibir mercancía y registrar compras directas',
  },
  {
    subject: 'ProcurementGoodsReceipt',
    action: 'update',
    description: 'Cambiar el estado de pago de una recepción de compra',
  },
  {
    subject: 'ProcurementGoodsReceiptReversal',
    action: 'create',
    description: 'Revertir una recepción de compra',
  },
  {
    subject: 'ProcurementOrderClosure',
    action: 'create',
    description: 'Cerrar una orden de compra con faltante',
  },
  {
    subject: 'ProcurementReceivingSettings',
    action: 'read',
    description: 'Ver la configuración de recepción de compras de la sucursal',
  },
  {
    subject: 'ProcurementReceivingSettings',
    action: 'update',
    description:
      'Cambiar la configuración de recepción de compras de la sucursal',
  },

  // Inventory journal (O1): granular, no inheritance from Product/Sale and no
  // default role grants; stock adjustments need no second approval.
  {
    subject: 'InventoryJournal',
    action: 'read',
    description: 'View product stock and the inventory journal',
  },
  {
    subject: 'InventoryAdjustment',
    action: 'create',
    description: 'Create stock adjustments',
  },

  // Product permissions
  {
    subject: 'Product',
    action: 'create',
    description: 'Create new products',
  },
  { subject: 'Product', action: 'read', description: 'View products' },
  { subject: 'Product', action: 'update', description: 'Update products' },
  { subject: 'Product', action: 'delete', description: 'Delete products' },
  {
    subject: 'Product',
    action: 'manage',
    description: 'Full product management',
  },
  // audit-fixes D3 (PRODUCTOS-12, ROLES-21) — «Que no los vean; solo
  // inventario o gerencia.» Without it, product responses omit the purchase
  // cost and the margins derived from it. Separate subject, so
  // `manage:Product` does not imply it.
  {
    subject: 'ProductCost',
    action: 'read',
    description: 'View product purchase cost and margins',
  },
  // barcode-assignment / T1 (S1) — «Un permiso nuevo y angosto … Que un
  // cajero pueda asignar un código sin poder editar todo el producto.» Only
  // PATCH /products/:id[/variants/:variantId]/barcode and the quick-load queue
  // accept it (they also accept update:Product). Separate subject, so
  // `manage:Product` does not imply it. Factory Manager and Cashier hold it.
  {
    subject: 'ProductBarcode',
    action: 'update',
    description: 'Asignar códigos de barras',
  },

  // Provisioning identities only; explicit editorial authority is feature-local.
  {
    ...EDITORIAL_PERMISSIONS.read,
    description: 'Read product editorial drafts',
  },
  {
    ...EDITORIAL_PERMISSIONS.update,
    description: 'Create and save product editorial drafts',
  },
  {
    ...EDITORIAL_PERMISSIONS.publish,
    description: 'Publish product editorial drafts',
  },

  // Order permissions
  { subject: 'Order', action: 'create', description: 'Create new orders' },
  { subject: 'Order', action: 'read', description: 'View orders' },
  { subject: 'Order', action: 'update', description: 'Update orders' },
  { subject: 'Order', action: 'delete', description: 'Delete orders' },
  { subject: 'Order', action: 'manage', description: 'Full order management' },

  // User permissions
  { subject: 'User', action: 'create', description: 'Create new users' },
  { subject: 'User', action: 'read', description: 'View users' },
  { subject: 'User', action: 'update', description: 'Update users' },
  { subject: 'User', action: 'delete', description: 'Delete users' },
  { subject: 'User', action: 'manage', description: 'Full user management' },

  // Role permissions
  { subject: 'Role', action: 'create', description: 'Create new roles' },
  { subject: 'Role', action: 'read', description: 'View roles' },
  { subject: 'Role', action: 'update', description: 'Update roles' },
  { subject: 'Role', action: 'delete', description: 'Delete roles' },
  { subject: 'Role', action: 'manage', description: 'Full role management' },

  // Tenant permissions
  { subject: 'Tenant', action: 'create', description: 'Create new tenants' },
  { subject: 'Tenant', action: 'read', description: 'View tenants' },
  { subject: 'Tenant', action: 'update', description: 'Update tenants' },
  { subject: 'Tenant', action: 'delete', description: 'Deactivate tenants' },

  // Promotion permissions
  {
    subject: 'Promotion',
    action: 'create',
    description: 'Create new promotions',
  },
  { subject: 'Promotion', action: 'read', description: 'View promotions' },
  {
    subject: 'Promotion',
    action: 'update',
    description: 'Update promotions',
  },
  {
    subject: 'Promotion',
    action: 'delete',
    description: 'Delete promotions',
  },
  {
    subject: 'Promotion',
    action: 'manage',
    description: 'Full promotion management',
  },
  {
    subject: 'Promotion',
    action: 'batch_delete',
    description: 'Eliminar múltiples promociones a la vez',
  },

  // Customer permissions
  {
    subject: 'Customer',
    action: 'create',
    description: 'Create new customers',
  },
  { subject: 'Customer', action: 'read', description: 'View customers' },
  {
    subject: 'Customer',
    action: 'update',
    description: 'Update customers',
  },
  {
    subject: 'Customer',
    action: 'delete',
    description: 'Delete customers',
  },
  {
    subject: 'Customer',
    action: 'manage',
    description: 'Full customer management',
  },
  // customers-bulk-actions / T1 (owner L3: «exportar datos de clientes debe
  // ser un permiso nuevo especial»). `POST /customers/bulk/export` needs this
  // EXPLICIT row (or the super admin's `manage:all`); `manage:Customer` is not
  // enough. PermissionSeeder upserts it on boot, so existing databases get it
  // with the deploy (no data migration); no default role grant besides Super
  // Admin (prisma/seed.ts).
  {
    subject: 'Customer',
    action: 'export',
    description: 'Exportar datos de clientes (CSV)',
  },

  // Sale permissions
  { subject: 'Sale', action: 'create', description: 'Create new sales' },
  { subject: 'Sale', action: 'read', description: 'View sales' },
  { subject: 'Sale', action: 'update', description: 'Update sales' },
  { subject: 'Sale', action: 'delete', description: 'Delete sales' },
  { subject: 'Sale', action: 'manage', description: 'Full sale management' },

  // SAT catalog permissions (Slice C — national reference data, read-only for editors)
  { subject: 'SatKey', action: 'read', description: 'View SAT catalog keys' },

  // ReceiptEvidence permissions
  {
    subject: 'ReceiptEvidence',
    action: 'read',
    description: 'View receipt evidence for review',
  },
  {
    subject: 'ReceiptEvidence',
    action: 'update',
    description: 'Confirm or reject receipt evidence',
  },
  {
    subject: 'ReceiptEvidence',
    action: 'manage',
    description: 'Full receipt evidence review management',
  },

  // SaleComment permissions
  {
    subject: 'SaleComment',
    action: 'create',
    description: 'Create sale comments',
  },
  { subject: 'SaleComment', action: 'read', description: 'View sale comments' },
  {
    subject: 'SaleComment',
    action: 'update',
    description: 'Update own sale comments',
  },
  {
    subject: 'SaleComment',
    action: 'delete',
    description: 'Delete own sale comments',
  },
  {
    subject: 'SaleComment',
    action: 'manage',
    description: 'Full sale comment management',
  },

  // SaleRefund permissions (pending-refund-obligations / prf-1,
  // partial-refund-settlements / rfs-1).
  // Refund rows are created by the sale-cancellation flow, so this subject
  // intentionally never exposes `create`, `delete`, `batch_delete`, or
  // `manage`: cancellation keeps ownership of refund creation. `update` is
  // the least-privilege action that authorizes recording a settlement (and,
  // bot-sale-cancel / T3, changing the destination). bot-sale-cancel / T3
  // (doc 74 §10): the factory Manager receives both by default
  // (BOT_SALE_CANCEL_GRANTS); no other role does.
  {
    subject: 'SaleRefund',
    action: 'read',
    description: 'View pending sale refund obligations',
  },
  {
    subject: 'SaleRefund',
    action: 'update',
    description: 'Record sale refund settlements',
  },

  // Brand permissions
  { subject: 'Brand', action: 'create', description: 'Create new brands' },
  { subject: 'Brand', action: 'read', description: 'View brands' },
  { subject: 'Brand', action: 'update', description: 'Update brands' },
  { subject: 'Brand', action: 'delete', description: 'Delete brands' },
  {
    subject: 'Brand',
    action: 'manage',
    description: 'Full brand management',
  },

  // Category permissions
  {
    subject: 'Category',
    action: 'create',
    description: 'Create new categories',
  },
  { subject: 'Category', action: 'read', description: 'View categories' },
  {
    subject: 'Category',
    action: 'update',
    description: 'Update categories',
  },
  {
    subject: 'Category',
    action: 'delete',
    description: 'Delete categories',
  },
  {
    subject: 'Category',
    action: 'manage',
    description: 'Full category management',
  },

  // GlobalPriceList permissions
  {
    subject: 'GlobalPriceList',
    action: 'create',
    description: 'Create new global price lists',
  },
  {
    subject: 'GlobalPriceList',
    action: 'read',
    description: 'View global price lists',
  },
  {
    subject: 'GlobalPriceList',
    action: 'update',
    description: 'Update global price lists',
  },
  {
    subject: 'GlobalPriceList',
    action: 'delete',
    description: 'Delete global price lists',
  },
  {
    subject: 'GlobalPriceList',
    action: 'manage',
    description: 'Full global price list management',
  },

  // TenantMembership permissions
  {
    subject: 'TenantMembership',
    action: 'create',
    description: 'Create new tenant memberships',
  },
  {
    subject: 'TenantMembership',
    action: 'read',
    description: 'View tenant memberships',
  },
  {
    subject: 'TenantMembership',
    action: 'update',
    description: 'Update tenant memberships',
  },
  {
    subject: 'TenantMembership',
    action: 'delete',
    description: 'Delete tenant memberships',
  },
  {
    subject: 'TenantMembership',
    action: 'manage',
    description: 'Full tenant membership management',
  },

  // File permissions
  { subject: 'File', action: 'create', description: 'Upload files' },
  { subject: 'File', action: 'read', description: 'View files' },
  { subject: 'File', action: 'delete', description: 'Delete files' },
  { subject: 'File', action: 'manage', description: 'Full file management' },

  // Employee permissions
  {
    subject: 'Employee',
    action: 'create',
    description: 'Create employees',
  },
  {
    subject: 'Employee',
    action: 'read',
    description: 'View employee profiles',
  },
  {
    subject: 'Employee',
    action: 'update',
    description: 'Update employee data',
  },
  {
    subject: 'Employee',
    action: 'delete',
    description: 'Delete employees',
  },
  {
    subject: 'Employee',
    action: 'manage',
    description: 'Full employee management',
  },
  {
    subject: 'Employee',
    action: 'batch_delete',
    description: 'Eliminar múltiples empleados a la vez',
  },

  // EmployeeSalary permissions (sensitive — Tier 2 financial)
  {
    subject: 'EmployeeSalary',
    action: 'create',
    description: 'Add salary changes',
  },
  {
    subject: 'EmployeeSalary',
    action: 'read',
    description: 'View salary data and history',
  },
  {
    subject: 'EmployeeSalary',
    action: 'manage',
    description: 'Full salary management',
  },

  // EmployeeDocument permissions
  {
    subject: 'EmployeeDocument',
    action: 'create',
    description: 'Upload employee documents',
  },
  {
    subject: 'EmployeeDocument',
    action: 'read',
    description: 'View employee documents',
  },
  {
    subject: 'EmployeeDocument',
    action: 'delete',
    description: 'Delete employee documents',
  },
  {
    subject: 'EmployeeDocument',
    action: 'manage',
    description: 'Full employee document management',
  },

  // EmployeeTimeOff permissions
  {
    subject: 'EmployeeTimeOff',
    action: 'create',
    description: 'Request time off',
  },
  {
    subject: 'EmployeeTimeOff',
    action: 'read',
    description: 'View time-off requests',
  },
  {
    subject: 'EmployeeTimeOff',
    action: 'update',
    description: 'Approve/reject time-off requests',
  },
  {
    subject: 'EmployeeTimeOff',
    action: 'delete',
    description: 'Delete time-off requests',
  },
  {
    subject: 'EmployeeTimeOff',
    action: 'manage',
    description: 'Full time-off management',
  },

  // EmployeeTimeOffMedical permissions (sensitive — Tier 3 medical)
  {
    subject: 'EmployeeTimeOffMedical',
    action: 'read',
    description: 'View SICK time-off reason (medical sensitivity)',
  },

  // EmployeeEmergencyContact permissions
  {
    subject: 'EmployeeEmergencyContact',
    action: 'create',
    description: 'Add emergency contacts',
  },
  {
    subject: 'EmployeeEmergencyContact',
    action: 'read',
    description: 'View emergency contacts',
  },
  {
    subject: 'EmployeeEmergencyContact',
    action: 'update',
    description: 'Update emergency contacts',
  },
  {
    subject: 'EmployeeEmergencyContact',
    action: 'delete',
    description: 'Delete emergency contacts',
  },
  {
    subject: 'EmployeeEmergencyContact',
    action: 'manage',
    description: 'Full emergency contact management',
  },

  // NotificationConfig permissions (low-stock-alerts) — per-tenant config:
  // read (GET /notification-config) + update (PUT).
  {
    subject: 'NotificationConfig',
    action: 'read',
    description: 'View per-tenant notification configuration',
  },
  {
    subject: 'NotificationConfig',
    action: 'update',
    description: 'Update per-tenant notification configuration',
  },

  // Quotation permissions (WU2 — pre-sale priced documents).
  // Mirrors the Sale permission shape minus `batch_delete` and `manage`
  // (the WU2 surface only needs the four CRUD-style actions used by
  // the controller routes; PDF/email/send flows land in WU4 with
  // their own guard set).
  {
    subject: 'Quotation',
    action: 'create',
    description: 'Open new quotation drafts',
  },
  {
    subject: 'Quotation',
    action: 'read',
    description: 'View quotation drafts and details',
  },
  {
    subject: 'Quotation',
    action: 'update',
    description: 'Mutate quotation drafts (customer, price list, items)',
  },
  {
    subject: 'Quotation',
    action: 'delete',
    description: 'Cancel or delete quotations',
  },

  // PaymentDetail permissions (Q1 / WU1 — bank account reference for the
  // WhatsApp bot). Mirrors the Quotation shape (four CRUD actions, no
  // `batch_delete` or `manage` — the controller doesn't need them).
  // PermissionSeeder auto-upserts on boot.
  {
    subject: 'PaymentDetail',
    action: 'read',
    description: 'View payment details',
  },
  {
    subject: 'PaymentDetail',
    action: 'create',
    description: 'Create payment details',
  },
  {
    subject: 'PaymentDetail',
    action: 'update',
    description: 'Update payment details',
  },
  {
    subject: 'PaymentDetail',
    action: 'delete',
    description: 'Delete (logical) payment details',
  },

  // PaymentMethod permissions (custom-payment-methods / WU1).
  {
    subject: 'PaymentMethod',
    action: 'read',
    description: 'View payment methods',
  },
  {
    subject: 'PaymentMethod',
    action: 'create',
    description: 'Create payment methods',
  },
  {
    subject: 'PaymentMethod',
    action: 'update',
    description: 'Update payment methods',
  },
  {
    subject: 'PaymentMethod',
    action: 'delete',
    description: 'Delete (logical) payment methods',
  },

  // DeliveryRoute permissions (delivery-routes / WU1).
  // Per spec *RBAC Permissions for DeliveryRoute*: four CRUD-style
  // permissions. `update` covers `start`, `checkInStop`, and `cancel` --
  // there is no separate `'check-in'` permission. The `create`/`delete`
  // presence on a role is the route-manager discriminator (design ADR-5;
  // CASL subject-condition matcher wires it in WU2).
  {
    subject: 'DeliveryRoute',
    action: 'read',
    description: 'View delivery routes',
  },
  {
    subject: 'DeliveryRoute',
    action: 'create',
    description: 'Create delivery routes (DRAFT)',
  },
  {
    subject: 'DeliveryRoute',
    action: 'update',
    description: 'Edit routes in DRAFT; check-in / cancel routes in ACTIVE',
  },
  {
    subject: 'DeliveryRoute',
    action: 'delete',
    description: 'Hard-delete a route that is still in DRAFT and has no stops',
  },
  // audit-decisions-r2 / T1 (S3) — «Iniciar mis rutas asignadas»: DRAFT →
  // ACTIVE on a route whose driverUserId is the caller, and only that. The
  // CASL factory always emits it with the `{ driverUserId }` condition; a
  // route manager starts any route through create + update:DeliveryRoute
  // (unchanged). Defaults: Repartidor and Manager (D-1 rank). Existing
  // databases: scripts/ops/grant-audit-r2-permissions.cjs.
  {
    subject: 'DeliveryRoute',
    action: 'start',
    description: 'Iniciar mis rutas asignadas',
  },

  // TenantCatalogSettings permissions (online-catalog-publishing / WU3).
  // Publishing a tenant and exposing price contexts are go-live controls,
  // not content editing: exactly `read` + `update`, and never implied by
  // `update:Product` (design ADR-5). Since audit-decisions-r2 L12 (owner)
  // the factory Manager receives both rows (removable from Admin → Roles);
  // no other default role does. PermissionSeeder auto-upserts on boot.
  {
    subject: 'TenantCatalogSettings',
    action: 'read',
    description: 'View tenant online catalog publication settings',
  },
  {
    subject: 'TenantCatalogSettings',
    action: 'update',
    description: 'Publish or update tenant online catalog settings',
  },

  // ShippingSettings permissions (shipping-zones / T2). Mirrors
  // TenantCatalogSettings: exactly `read` + `update`, where `update` covers
  // creating, editing and deleting standard boxes and replacing the shipping
  // origin. Product packaging stays under read/update:Product. The seed grants
  // both rows to the per-tenant Manager role; Cashier gets none.
  {
    subject: 'ShippingSettings',
    action: 'read',
    description: 'View standard shipping boxes and the shipping origin',
  },
  {
    subject: 'ShippingSettings',
    action: 'update',
    description: 'Manage standard shipping boxes and the shipping origin',
  },

  // Analytics permissions (branch-analytics-summary / bas-1).
  // Read-only reporting surface: exactly `read:Analytics`. `create`,
  // `update`, `delete`, `batch_delete`, and `manage` are intentionally
  // out — a summary is derived, never mutated through this subject — and
  // no tenant role receives the row automatically (access requires an
  // explicit role-permission grant or global `manage:all`).
  // PermissionSeeder auto-upserts on boot.
  {
    subject: 'Analytics',
    action: 'read',
    description: 'View tenant sales analytics summaries',
  },

  // HumanDecision permissions (human-decisions-restock-v1 / HD-04).
  // Exactly `read` + `update`: a reviewer reads the PENDING inbox and
  // records a resolution. The bot intake route owns creation through its
  // own service credential scope, so `create`, `delete`, `batch_delete`,
  // and `manage` are intentionally out and the global `manage:all`
  // super-admin rule is the only implicit grant. PermissionSeeder
  // auto-upserts on boot.
  {
    subject: 'HumanDecision',
    action: 'read',
    // ROLES-22: still enforced — the restock / expiration decisions behind
    // «Solicitudes del chatbot» (GET /human-decisions*).
    description: 'View tenant human-decision requests',
  },
  {
    subject: 'HumanDecision',
    action: 'update',
    // ROLES-22: still enforced — resolving RESTOCK / EXPIRATION chatbot
    // requests (chatbot-requests/domain/resolve-permissions.ts).
    description: 'Resolve tenant human-decision requests',
  },

  // DeliveryZone permissions (shipping-zones / T1, S1 + S3).
  //   read     — list/search zones and read one by postal code.
  //   manage   — create/update/deactivate zones. CASL's `manage` is a
  //              wildcard, so it also implies `validate`.
  //   validate — list pending zone validations and approve/reject them.
  // Seeded defaults (prisma/seed.ts): Manager gets all three, Cashier none,
  // Super Admin keeps the global `manage:all`. PermissionSeeder auto-upserts
  // the rows on boot.
  {
    subject: 'DeliveryZone',
    action: 'read',
    description: 'View tenant delivery zones',
  },
  {
    subject: 'DeliveryZone',
    action: 'manage',
    description: 'Create, update and deactivate tenant delivery zones',
  },
  {
    subject: 'DeliveryZone',
    action: 'validate',
    description: 'Approve or reject pending delivery-zone validations',
  },

  // Cash-register-closing / T2 (S1, S3) — granular POS cash permissions.
  // Roles are arbitrary compositions of these rows, so there are deliberately
  // NO role-name checks and NO default role assignment. Only existing
  // `AppActions` verbs are used (no invented count/verify/close action) and
  // `manage` is intentionally omitted from every subject: each duty is a
  // separate grant, and `CashSession` has no broad `update`. The Cash* names
  // that are not persistence models (`CashIn`, `CashOut`, `CashVerification`,
  // `CashSessionAudit`) exist so manual-in/out, independent verification and
  // wider audit visibility can be delegated independently of counting.
  {
    subject: 'CashRegister',
    action: 'create',
    description: 'Create POS cash registers',
  },
  {
    subject: 'CashRegister',
    action: 'read',
    description: 'View POS cash registers',
  },
  {
    subject: 'CashRegister',
    action: 'update',
    description: 'Rename or deactivate POS cash registers',
  },
  {
    subject: 'CashSession',
    action: 'create',
    description: 'Open a POS cash session',
  },
  {
    subject: 'CashSession',
    action: 'read',
    description: 'View POS cash sessions',
  },
  {
    subject: 'CashCount',
    action: 'create',
    description: 'Submit a blind cash count declaration',
  },
  {
    subject: 'CashIn',
    action: 'create',
    description: 'Record a manual cash in',
  },
  {
    subject: 'CashOut',
    action: 'create',
    description: 'Record a manual cash out',
  },
  {
    subject: 'CashVerification',
    action: 'create',
    description: 'Independently verify a cash declaration',
  },
  {
    subject: 'CashHandover',
    action: 'create',
    description: 'Create a cash custody handover',
  },
  {
    subject: 'CashHandover',
    action: 'read',
    description: 'View own pending handovers and eligible received FLOAT',
  },
  {
    subject: 'CashHandover',
    action: 'update',
    description: 'Confirm receipt of a cash custody handover',
  },
  {
    subject: 'CashClosing',
    action: 'create',
    description: 'Close a POS cash session',
  },
  {
    subject: 'CashClosing',
    action: 'read',
    description: 'View cash closings and history',
  },
  {
    subject: 'CashSessionAudit',
    action: 'read',
    description: 'View wider cash-session audit visibility',
  },
  // audit-decisions-r2 / T7 (S9, owner L4) — «Efectivo del repartidor sin
  // caja». Defaults: Repartidor create; Cashier update; Manager all three
  // (D-1 rank). Existing databases: scripts/ops/grant-audit-r2-permissions.cjs.
  {
    subject: 'DriverCashHandover',
    action: 'create',
    description: 'Entregar mi efectivo de ruta y ver mi saldo en manos',
  },
  {
    subject: 'DriverCashHandover',
    action: 'update',
    description: 'Recibir efectivo de repartidores en mi caja abierta',
  },
  {
    subject: 'DriverCashCustody',
    action: 'read',
    description: 'Ver quién tiene efectivo de ruta pendiente de entregar',
  },

  // human-intervention / T1 (contract v1 §2.5) — chatbot requests. One row
  // per capability agreed with the frontend, which registers the same codes.
  // Only existing `AppActions` verbs are used (cash-register precedent) and
  // `manage` is never registered here: it is a CASL wildcard, so only the
  // super admin's `manage:all` implies these. Seeded defaults (prisma/seed.ts,
  // owner choice L2): Manager all but `update:ChatbotSettingsAllBranches`,
  // Cashier `read`/`update:ChatbotRequest` + `read:ChatbotConversation`.
  // Existing databases: scripts/ops/grant-chatbot-request-permissions.cjs.
  {
    subject: 'ChatbotRequest',
    action: 'read',
    description:
      'View the chatbot request inbox, history, details and counters',
  },
  {
    subject: 'ChatbotRequest',
    action: 'update',
    description:
      'Claim, release own, resolve, reply and chat on chatbot requests',
  },
  {
    subject: 'ChatbotRequestAssignment',
    action: 'update',
    description:
      "Reassign or release another person's chatbot requests and hand them back to the bot",
  },
  {
    subject: 'ChatbotConversation',
    action: 'read',
    description: 'View the bot conversation history, media and audio',
  },
  {
    subject: 'ChatbotEscalation',
    action: 'read',
    description: 'Receive chatbot request escalation notifications',
  },
  {
    subject: 'CustomerPhone',
    action: 'read',
    description: 'View unmasked customer phone numbers',
  },
  {
    subject: 'ChatbotSettings',
    action: 'read',
    description:
      'View chatbot business hours, closed days, timeouts and scheduling',
  },
  {
    subject: 'ChatbotSettings',
    action: 'update',
    description:
      'Edit chatbot business hours, closed days, timeouts and scheduling',
  },
  {
    subject: 'ChatbotSettingsAllBranches',
    action: 'update',
    description:
      'Copy chatbot settings to every branch where the user holds this permission',
  },

  // Backorder permissions (restock-backorder / T5a, contract v1 §9).
  //   read   — list and open the restock backorders of the branch; also the
  //            grant that receives the staff notices (reserved, expired, notice
  //            not delivered).
  //   update — cancel a WAITING or RESERVED backorder (releases the reserved
  //            units to the next in the queue and tells the customer through
  //            the bot).
  // `create` stays out (the bot schedules; no staff creation in v1) and
  // `manage` is never registered: it is a CASL wildcard, so only the super
  // admin's `manage:all` implies it. Seeded defaults (prisma/seed.ts): Manager
  // read + update, Cashier read. Existing databases need the same rows through
  // PermissionSeeder (auto-upsert on boot) and a role grant.
  {
    subject: 'Backorder',
    action: 'read',
    description: 'View restock backorders and receive their staff notices',
  },
  {
    subject: 'Backorder',
    action: 'update',
    description: 'Cancel restock backorders (WAITING or RESERVED)',
  },

  // Shipment / ShippingCharge permissions (pos-orders-shipping / T1, contract
  // §10.7).
  //   read:Shipment         — provider status, Sepomex locations, insurance
  //                           commodities, shipment reads, label/policy
  //                           downloads, tracking refresh.
  //   create:Shipment       — buy a label, request a carrier pickup.
  //   delete:Shipment       — cancel a label (CASL has no `cancel` verb).
  //   manage:Shipment       — reconcile a PURCHASE_UNKNOWN purchase; CASL's
  //                           `manage` is a wildcard, so it implies the rest.
  //   update:ShippingCharge — adjust the order shipping charge and override
  //                           the package dimensions (owner Q8).
  // Default grants (contract §10.7): Manager all; Cashier read + create
  // Shipment. PermissionSeeder auto-upserts the rows on boot.
  {
    subject: 'Shipment',
    action: 'read',
    description:
      'View shipping provider status, locations and order shipments; download labels',
  },
  {
    subject: 'Shipment',
    action: 'create',
    description: 'Buy shipping labels and request carrier pickups',
  },
  {
    subject: 'Shipment',
    action: 'delete',
    description: 'Cancel shipping labels (provider refund to balance)',
  },
  {
    subject: 'Shipment',
    action: 'manage',
    description:
      'Reconcile label purchases with an unknown outcome (implies every Shipment action)',
  },
  {
    subject: 'ShippingCharge',
    action: 'update',
    description:
      'Adjust the shipping charge of an order and override package dimensions',
  },

  // ShippingSupport permissions (shipping-support-policy / T1, contract §2).
  //   read:ShippingSupport   — active policy, version history, preview.
  //   manage:ShippingSupport — publish a new policy version; CASL's `manage`
  //                            is a wildcard, so it implies read.
  // No role default (owner D4 «nada por rol, todo por permiso»): Admin via
  // manage:all only. PermissionSeeder auto-upserts the rows on boot.
  {
    subject: 'ShippingSupport',
    action: 'read',
    description:
      'View the shipping support policy, its version history and previews',
  },
  {
    subject: 'ShippingSupport',
    action: 'manage',
    description: 'Publish new shipping support policy versions (implies read)',
  },

  // POS manager approval (pos-manager-approval / T1, S1 + S3 + S5).
  //   read:PosSettings       — GET  /tenants/:tenantId/pos-settings.
  //   update:PosSettings     — PUT  /tenants/:tenantId/pos-settings (the
  //                            manual-price approval threshold).
  //   validate:PriceOverride — approve, with the user's own PIN, a manual price
  //                            or line discount beyond the threshold; also
  //                            gates setting that PIN. `validate` is the
  //                            registry's approve/reject verb (DeliveryZone
  //                            precedent), so no new AppActions member.
  // `manage` is never registered (CASL wildcard; only `manage:all` implies
  // these). Seeded defaults (prisma/seed.ts): Manager all three, Cashier none.
  // Existing databases: scripts/ops/grant-pos-manager-approval-permissions.cjs.
  {
    subject: 'PosSettings',
    action: 'read',
    description: 'View the POS settings of the sucursal',
  },
  {
    subject: 'PosSettings',
    action: 'update',
    description:
      'Edit the POS settings of the sucursal (manual price approval threshold)',
  },
  {
    subject: 'PriceOverride',
    action: 'validate',
    description:
      'Approve with a personal PIN manual prices and line discounts beyond the threshold',
  },

  // Removing automatic promotions (pos-manager-approval / T2, S4 + S5).
  //   delete:SalePromotion — DELETE /sales/drafts/:id/promotions/:promotionId
  //                          on an AUTOMATIC promotion (mandatory reason) and
  //                          POST /sales/drafts/:id/promotions/:promotionId/restore.
  // Existing verb on a new subject, so no new AppActions member. Seeded
  // defaults: Manager yes, Cashier no. Existing databases:
  // scripts/ops/grant-pos-manager-approval-permissions.cjs.
  {
    subject: 'SalePromotion',
    action: 'delete',
    description:
      'Remove (and re-apply) an automatic promotion on a POS sale, with a reason',
  },

  // Selling reserved stock (reserved-stock / T2, S6).
  //   approve:ReservedStockOverride — approve, with the user's own PIN, a
  //                                   counter sale that takes units held by
  //                                   deferred sales (branch policy
  //                                   ALLOW_WITH_PIN); also lets the user set
  //                                   that PIN. No default role grant.
  {
    subject: 'ReservedStockOverride',
    action: 'approve',
    description:
      'Approve with a personal PIN selling stock reserved for deferred sales',
  },

  // Branch transfers (branch-transfers / T1, S11, doc 71). Granular rows, no
  // manage row. Default role: factory Manager only (default-roles.ts
  // BRANCH_TRANSFER_GRANTS); existing databases:
  // scripts/ops/grant-branch-transfer-permissions.cjs.
  {
    subject: 'BranchTransfer',
    action: 'read',
    description: 'Ver traspasos enviados y por recibir de la sucursal',
  },
  {
    subject: 'BranchTransfer',
    action: 'create',
    description: 'Crear y editar borradores de traspaso',
  },
  {
    subject: 'BranchTransfer',
    action: 'send',
    description: 'Enviar un traspaso (descuenta el stock de la sucursal)',
  },
  {
    subject: 'BranchTransfer',
    action: 'receive',
    description: 'Recibir un traspaso en la sucursal destino',
  },
  {
    subject: 'BranchTransfer',
    action: 'cancel',
    description: 'Cancelar un borrador o recuperar un traspaso enviado',
  },
  {
    subject: 'BranchTransfer',
    action: 'resolve',
    description: 'Resolver el faltante de un traspaso recibido con diferencias',
  },
  {
    subject: 'BranchTransferSettings',
    action: 'read',
    description: 'Ver la configuración de traspasos de la sucursal',
  },
  {
    subject: 'BranchTransferSettings',
    action: 'update',
    description: 'Cambiar la configuración de traspasos de la sucursal',
  },

  // Customer credit (customer-credit / T1, S9, doc 72). Granular rows, no
  // manage row. Default role: factory Manager only (default-roles.ts
  // CUSTOMER_CREDIT_GRANTS); existing databases:
  // scripts/ops/grant-customer-credit-permissions.cjs.
  {
    subject: 'CustomerCredit',
    action: 'read',
    description:
      'Ver el crédito de los clientes (límite, plazo, deuda vencida)',
  },
  {
    subject: 'CustomerCredit',
    action: 'update',
    description: 'Cambiar el límite, el plazo y el crédito de un cliente',
  },
  {
    subject: 'CreditLimitOverride',
    action: 'approve',
    description:
      'Autorizar con PIN personal una venta a crédito sobre el límite o con deuda vencida',
  },

  // Bot sale cancellations and refund deductions (bot-sale-cancel / T2, S9 +
  // S12, owner L6, doc 74 §10). Granular rows, no manage row. Default role:
  // factory Manager only (default-roles.ts BOT_SALE_CANCEL_GRANTS); existing
  // databases: scripts/ops/grant-sale-cancel-permissions.cjs.
  //   update:RefundDeduction   — change the expected deductions of a
  //                              refund (POS cancel, APPROVE_CANCELLATION,
  //                              PATCH /sales/refunds/:id/deductions).
  //   approve:SaleCancellation — resolve a CANCELLATION chatbot request
  //                              (with read/update:ChatbotRequest) and get
  //                              its approval notices.
  {
    subject: 'RefundDeduction',
    action: 'update',
    description:
      'Cambiar las deducciones de un reembolso (envío, porcentaje o manual) con motivo',
  },
  {
    subject: 'SaleCancellation',
    action: 'approve',
    description:
      'Aprobar o rechazar las solicitudes de cancelación de pedidos del chatbot',
  },

  // bot-sale-cancel / T3 (S10, owner L6 «Gerente por defecto», doc 74 §5.3,
  // §10). Granular row, no manage row. Default role: factory Manager only
  // (default-roles.ts BOT_SALE_CANCEL_GRANTS); existing databases:
  // scripts/ops/grant-sale-cancel-permissions.cjs.
  //   read:RefundBankDetails — see the full CLABE of a refund destination
  //                            (POST /sales/refunds/:id/bank-details/reveal,
  //                            audited in the refund history).
  {
    subject: 'RefundBankDetails',
    action: 'read',
    description:
      'Ver la CLABE completa de la cuenta del cliente para pagar un reembolso',
  },

  // bot-sale-cancel / T4 (S11, owner L5 «permiso propio y motivo
  // obligatorio», doc 74 §8, §10). Granular rows, no manage row. Default
  // role: factory Manager only (default-roles.ts BOT_SALE_CANCEL_GRANTS);
  // existing databases: scripts/ops/grant-sale-cancel-permissions.cjs.
  //   read:CustomerStoreCredit   — the store credit movements of a customer
  //                                (GET /customers/:id/store-credit/movements)
  //   update:CustomerStoreCredit — manual adjustments (add / subtract, with a
  //                                reason) and the conversion to a transfer
  {
    subject: 'CustomerStoreCredit',
    action: 'read',
    description: 'Ver los movimientos del saldo a favor de los clientes',
  },
  {
    subject: 'CustomerStoreCredit',
    action: 'update',
    description:
      'Ajustar el saldo a favor de los clientes o convertirlo en transferencia',
  },

  // linked-customers / T12 (S6, doc 76 §8, §9.4, §9.8). Granular rows, no
  // manage row. Default role: factory Manager only (default-roles.ts
  // LINKED_CUSTOMER_MONEY_GRANTS); existing databases:
  // scripts/ops/grant-linked-customer-money-permissions.cjs.
  //   update:LinkedCustomerMoneySettings — PUT /business-settings/
  //                                        linked-customers; required in
  //                                        EVERY active sucursal.
  //   read:InterBranchBalance / create:InterBranchSettlement — phase 5b
  //                                        (§9.8), no route yet.
  {
    subject: 'LinkedCustomerMoneySettings',
    action: 'update',
    description:
      'Compartir el crédito y el saldo a favor de los clientes vinculados entre sucursales (ajuste del negocio)',
  },
  {
    subject: 'InterBranchBalance',
    action: 'read',
    description:
      'Ver la cuenta entre sucursales del saldo a favor compartido (quién le debe a quién)',
  },
  {
    subject: 'InterBranchSettlement',
    action: 'create',
    description:
      'Registrar que dos sucursales saldaron su cuenta de saldo a favor compartido',
  },

  // move-sale / T1 (S7, S8; doc 79 §8). New action `move` on Sale, no
  // manage row. Needed in BOTH sucursales (origin and target) plus a
  // membership in both. Default role: factory Manager only (default-roles.ts
  // MOVE_SALE_GRANTS); existing databases:
  // scripts/ops/grant-move-sale-permissions.cjs.
  {
    subject: 'Sale',
    action: 'move',
    description:
      'Mover una venta a otra sucursal (corrige stock, dinero, folio y cliente)',
  },

  // move-user-customer / T5 (S6; doc 80 §2). Same action `move`, on User and
  // Customer, no new manage rows (manage:User / manage:Customer imply them in
  // CASL). Needed in BOTH sucursales (origin and target). Default role:
  // factory Manager only (default-roles.ts MOVE_USER_CUSTOMER_GRANTS);
  // existing databases: scripts/ops/grant-move-user-customer-permissions.cjs.
  {
    subject: 'User',
    action: 'move',
    description:
      'Mover empleado (a otra sucursal, con sus roles y su trabajo pendiente)',
  },
  {
    subject: 'Customer',
    action: 'move',
    description:
      'Mover cliente (a otra sucursal, con sus datos, direcciones y mascotas)',
  },
];
