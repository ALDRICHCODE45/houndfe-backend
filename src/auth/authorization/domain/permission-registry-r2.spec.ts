/**
 * audit-decisions-r2 / T1 (S1, S3) — registry changes of the second round.
 *
 *   S3 — `start:DeliveryRoute` «Iniciar mis rutas asignadas»: a new action on
 *        an existing subject; it only ever matches the caller's own routes
 *        (casl-ability.factory.ts).
 *   S1 — `Order:*` stays registered (old RolePermission rows and the dead
 *        `Order` subject keep resolving) but is HIDDEN from the role editor
 *        (`HIDDEN_PERMISSION_SUBJECTS`, consumed by GET /admin/permissions).
 */
import { createHash } from 'node:crypto';
import type { AppActions } from './permission';
import { HIDDEN_PERMISSION_SUBJECTS, PERMISSION_REGISTRY } from './permission';

describe('PERMISSION_REGISTRY — audit-decisions-r2', () => {
  it("S3 — registers 'start' as an application action", () => {
    const action: AppActions = 'start';
    expect(action).toBe('start');
  });

  it('S3 — registers start:DeliveryRoute with the agreed copy', () => {
    const row = PERMISSION_REGISTRY.find(
      (p) => p.subject === 'DeliveryRoute' && p.action === 'start',
    );
    expect(row?.description).toBe('Iniciar mis rutas asignadas');
  });

  it('S3 — `start` exists only on DeliveryRoute', () => {
    const starts = PERMISSION_REGISTRY.filter((p) => p.action === 'start');
    expect(starts.map((p) => p.subject)).toEqual(['DeliveryRoute']);
  });

  it('S1 — Order is hidden but stays registered (no row is dropped)', () => {
    expect(HIDDEN_PERMISSION_SUBJECTS).toEqual(['Order']);
    expect(
      PERMISSION_REGISTRY.filter((p) => p.subject === 'Order').map(
        (p) => p.action,
      ),
    ).toEqual(['create', 'read', 'update', 'delete', 'manage']);
  });

  // Same pinned hash as src/procurement/{suppliers/supplier-permissions,
  // purchase-orders/po-permissions}.spec.ts: the r2 registry change is
  // additive only — removing the start:DeliveryRoute row gives back exactly
  // the prior registry (no existing row renamed, re-described or dropped).
  it('S3 — the only registry change is the additive start:DeliveryRoute row', () => {
    const prior = PERMISSION_REGISTRY.filter(
      (p) =>
        String(p.subject) !== 'ProcurementSupplier' &&
        String(p.subject) !== 'ProcurementPurchaseOrder' &&
        String(p.subject) !== 'ProcurementOrderConfirmation' &&
        String(p.subject) !== 'ProcurementOrderCancellation' &&
        String(p.subject) !== 'InventoryJournal' &&
        String(p.subject) !== 'InventoryAdjustment' &&
        String(p.subject) !== 'DeliveryZone' &&
        String(p.subject) !== 'ShippingSettings' &&
        // human-intervention / T1: additive chatbot-request permissions.
        String(p.subject) !== 'ChatbotRequest' &&
        String(p.subject) !== 'ChatbotRequestAssignment' &&
        String(p.subject) !== 'ChatbotConversation' &&
        String(p.subject) !== 'ChatbotEscalation' &&
        String(p.subject) !== 'CustomerPhone' &&
        String(p.subject) !== 'ChatbotSettings' &&
        String(p.subject) !== 'ChatbotSettingsAllBranches' &&
        // restock-backorder / T5a: additive backorder permissions.
        String(p.subject) !== 'Backorder' &&
        // pos-orders-shipping / T1: additive shipment permissions.
        String(p.subject) !== 'Shipment' &&
        String(p.subject) !== 'ShippingCharge' &&
        // shipping-support-policy / T1: additive support-policy permissions.
        String(p.subject) !== 'ShippingSupport' &&
        // pos-manager-approval / T1: additive POS settings and price-override approval.
        String(p.subject) !== 'PosSettings' &&
        String(p.subject) !== 'PriceOverride' &&
        // pos-manager-approval / T2: additive remove/re-apply automatic promotions.
        String(p.subject) !== 'SalePromotion' &&
        // audit-fixes D3: additive read:ProductCost (cost and margins).
        String(p.subject) !== 'ProductCost' &&
        // customers-bulk-actions / T1: additive export:Customer row only.
        !(String(p.subject) === 'Customer' && String(p.action) === 'export') &&
        // audit-decisions-r2 / T1 (S3): additive start:DeliveryRoute row only.
        !(
          String(p.subject) === 'DeliveryRoute' && String(p.action) === 'start'
        ) &&
        // audit-decisions-r2 / T7 (S9): additive driver cash permissions.
        String(p.subject) !== 'DriverCashHandover' &&
        String(p.subject) !== 'DriverCashCustody' &&
        // barcode-assignment / T1 (S1): additive update:ProductBarcode.
        String(p.subject) !== 'ProductBarcode' &&
        // po-receiving / T1: additive receiving permissions.
        String(p.subject) !== 'ProcurementGoodsReceipt' &&
        String(p.subject) !== 'ProcurementGoodsReceiptReversal' &&
        String(p.subject) !== 'ProcurementOrderClosure' &&
        String(p.subject) !== 'ProcurementReceivingSettings' &&
        // reserved-stock / T2 (S6): additive approve:ReservedStockOverride.
        String(p.subject) !== 'ReservedStockOverride' &&
        // branch-transfers / T1 (S11): additive transfer permissions.
        String(p.subject) !== 'BranchTransfer' &&
        String(p.subject) !== 'BranchTransferSettings' &&
        // customer-credit / T1 (S9): additive credit permissions.
        String(p.subject) !== 'CustomerCredit' &&
        String(p.subject) !== 'CreditLimitOverride' &&
        // bot-sale-cancel / T2 (S9, S12): additive permissions.
        String(p.subject) !== 'RefundDeduction' &&
        String(p.subject) !== 'SaleCancellation' &&
        // bot-sale-cancel / T3 (S10): additive read:RefundBankDetails.
        String(p.subject) !== 'RefundBankDetails' &&
        // bot-sale-cancel / T4 (S11): additive read/update:CustomerStoreCredit.
        String(p.subject) !== 'CustomerStoreCredit' &&
        // linked-customers / T12 (S6): additive linked-customer money keys.
        String(p.subject) !== 'LinkedCustomerMoneySettings' &&
        String(p.subject) !== 'InterBranchBalance' &&
        String(p.subject) !== 'InterBranchSettlement' &&
        // move-sale / T1 (S7, S8): additive move:Sale row only.
        !(String(p.subject) === 'Sale' && String(p.action) === 'move') &&
        // move-user-customer / T5 (S6): additive move:User / move:Customer.
        !(String(p.subject) === 'User' && String(p.action) === 'move') &&
        !(String(p.subject) === 'Customer' && String(p.action) === 'move'),
    );
    expect(
      createHash('sha256').update(JSON.stringify(prior)).digest('hex'),
    ).toBe('9928ce0318212909e672e29f43452e504be8425e157fcd6cd11add1584174387');
  });

  it('S9 — registers the driver cash permissions with the agreed copy', () => {
    const rows = PERMISSION_REGISTRY.filter(
      (p) =>
        String(p.subject) === 'DriverCashHandover' ||
        String(p.subject) === 'DriverCashCustody',
    ).map((p) => [`${p.action}:${p.subject}`, p.description]);
    expect(rows).toEqual([
      [
        'create:DriverCashHandover',
        'Entregar mi efectivo de ruta y ver mi saldo en manos',
      ],
      [
        'update:DriverCashHandover',
        'Recibir efectivo de repartidores en mi caja abierta',
      ],
      [
        'read:DriverCashCustody',
        'Ver quién tiene efectivo de ruta pendiente de entregar',
      ],
    ]);
  });
});
