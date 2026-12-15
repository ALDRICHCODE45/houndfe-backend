import { createHash } from 'node:crypto';
import { PERMISSION_REGISTRY } from '../../auth/authorization/domain/permission';

describe('supplier permission registry', () => {
  it('adds exactly create/read/update/delete, without changing prior permissions', () => {
    const suppliers = PERMISSION_REGISTRY.filter(
      (p) => String(p.subject) === 'ProcurementSupplier',
    );
    expect(suppliers.map((p) => p.action).sort()).toEqual([
      'create',
      'delete',
      'read',
      'update',
    ]);
  });
  it('preserves every existing permission and manage:all behavior', () => {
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
    expect(prior).toContainEqual({
      subject: 'all',
      action: 'manage',
      description: 'Full system access',
    });
  });
});
