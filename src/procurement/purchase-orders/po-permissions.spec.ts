import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PERMISSION_REGISTRY } from '../../auth/authorization/domain/permission';

describe('purchase-order permission registry', () => {
  it('adds exactly four granular permissions without changing existing permissions', () => {
    const orders = PERMISSION_REGISTRY.filter(
      (p) => String(p.subject) === 'ProcurementPurchaseOrder',
    );
    expect(orders.map((p) => p.action).sort()).toEqual([
      'create',
      'delete',
      'read',
      'update',
    ]);
    const prior = PERMISSION_REGISTRY.filter(
      (p) =>
        ![
          'ProcurementSupplier',
          'ProcurementPurchaseOrder',
          'ProcurementOrderConfirmation',
          'ProcurementOrderCancellation',
          'InventoryJournal',
          'InventoryAdjustment',
          'DeliveryZone',
          'ShippingSettings',
          // human-intervention / T1: additive chatbot-request permissions.
          'ChatbotRequest',
          'ChatbotRequestAssignment',
          'ChatbotConversation',
          'ChatbotEscalation',
          'CustomerPhone',
          'ChatbotSettings',
          'ChatbotSettingsAllBranches',
          // restock-backorder / T5a: additive backorder permissions.
          'Backorder',
          // pos-orders-shipping / T1: additive shipment permissions.
          'Shipment',
          'ShippingCharge',
          // shipping-support-policy / T1: additive support-policy permissions.
          'ShippingSupport',
          // pos-manager-approval / T1: additive POS settings and price-override approval.
          'PosSettings',
          'PriceOverride',
          // pos-manager-approval / T2: additive remove/re-apply automatic promotions.
          'SalePromotion',
          // audit-fixes D3: additive read:ProductCost (cost and margins).
          'ProductCost',
        ].includes(p.subject) &&
        // customers-bulk-actions / T1: additive export:Customer row only.
        !(p.subject === 'Customer' && p.action === 'export') &&
        // audit-decisions-r2 / T1 (S3): additive start:DeliveryRoute row only.
        !(p.subject === 'DeliveryRoute' && p.action === 'start') &&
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

  it.each([
    ['ProcurementOrderConfirmation', 'Confirm purchase orders'],
    ['ProcurementOrderCancellation', 'Cancel purchase orders'],
  ])(
    'adds configurable %s with only the create action',
    (subject, description) => {
      expect(
        PERMISSION_REGISTRY.filter((p) => String(p.subject) === subject),
      ).toEqual([{ subject, action: 'create', description }]);
    },
  );

  it('keeps the purchase-order read permission that confirm and cancel also require', () => {
    expect(PERMISSION_REGISTRY).toContainEqual(
      expect.objectContaining({
        subject: 'ProcurementPurchaseOrder',
        action: 'read',
      }),
    );
  });

  it.each(['manager', 'cashier'])(
    'does not grant PO permissions to the %s dev-seed role',
    (role) => {
      const seed = readFileSync(join(process.cwd(), 'prisma/seed.ts'), 'utf8');
      const keys = seed.match(
        new RegExp(
          `const ${role}PermissionKeys: SeedPermissionKey\\[\\] = \\[([\\s\\S]*?)\\];`,
        ),
      );
      expect(keys).not.toBeNull();
      expect(keys![1]).not.toContain('ProcurementPurchaseOrder');
      expect(keys![1]).not.toContain('ProcurementOrderConfirmation');
      expect(keys![1]).not.toContain('ProcurementOrderCancellation');
    },
  );

  it('production bootstrap links only the existing manage:all permission', () => {
    const seed = readFileSync(
      join(
        process.cwd(),
        'src/auth/authorization/infrastructure/permission.seeder.ts',
      ),
      'utf8',
    );
    expect(seed).not.toContain('ProcurementPurchaseOrder');
    expect(seed).not.toContain('ProcurementOrder');
    expect(seed).toContain("p.subject === 'all' && p.action === 'manage'");
    expect(seed.match(/rolePermission\.upsert/g)).toHaveLength(1);
    expect(seed).toContain('permissionId: manageAllPermission.id');
  });
});
