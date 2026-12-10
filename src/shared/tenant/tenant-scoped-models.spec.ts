/**
 * Tenant scoping is ALLOWLIST-BASED and FAILS OPEN.
 *
 * `createTenantScopedPrisma` (`tenant-prisma.factory.ts:28`) skips the
 * `tenantId` where-injection for any model NOT in `TENANT_SCOPED_MODELS`.
 * The four new low-stock-alerts models MUST be registered, otherwise every
 * normal-client read leaks across tenants (finding #1, BLOCKER).
 *
 * This spec guards that registration. If a future contributor removes a model
 * from the allowlist, this spec MUST fail.
 *
 * delivery-routes / WU1 — adds the two new bounded-context tables
 * (`DeliveryRoute`, `DeliveryRouteStop`) to the allowlist so the ADR-7
 * partial unique index `(tenantId, saleId) WHERE activeRouteId IS NOT NULL`
 * is reachable through the tenant-scoped Prisma client (defense in depth:
 * the Prisma adapter also passes `where: { id, tenantId }` explicitly).
 */
import { TENANT_SCOPED_MODELS } from './tenant-scoped-models.constant';

describe('TENANT_SCOPED_MODELS — low-stock-alerts registration (A.1)', () => {
  const REQUIRED = [
    'NotificationSettings',
    'NotificationRecipient',
    'NotificationAction',
    'StockAlertState',
  ] as const;

  it.each(REQUIRED)(
    'registers %s so tenant-scoped reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );

  it('contains all four required models exactly once', () => {
    const overlaps = REQUIRED.filter((model) =>
      TENANT_SCOPED_MODELS.has(model),
    );
    expect(overlaps).toEqual([...REQUIRED]);
  });
});

describe('TENANT_SCOPED_MODELS — delivery-routes registration (WU1)', () => {
  const REQUIRED = ['DeliveryRoute', 'DeliveryRouteStop'] as const;

  it.each(REQUIRED)(
    'registers %s so tenant-scoped reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );

  it('contains both required models', () => {
    const overlaps = REQUIRED.filter((model) =>
      TENANT_SCOPED_MODELS.has(model),
    );
    expect(overlaps).toEqual([...REQUIRED]);
  });
});

describe('TENANT_SCOPED_MODELS — pending-refund-obligations registration (prf-1)', () => {
  const REQUIRED = ['SaleRefund'] as const;

  it.each(REQUIRED)(
    'registers %s so tenant-scoped refund reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );

  it('contains SaleRefund exactly once', () => {
    const occurrences = [...TENANT_SCOPED_MODELS].filter(
      (model) => model === 'SaleRefund',
    );
    expect(occurrences).toEqual([...REQUIRED]);
  });
});

describe('TENANT_SCOPED_MODELS — partial-refund-settlements registration (rfs-1)', () => {
  const REQUIRED = ['SaleRefundSettlement'] as const;

  it.each(REQUIRED)(
    'registers %s so tenant-scoped settlement reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );

  it('contains SaleRefundSettlement exactly once', () => {
    const occurrences = [...TENANT_SCOPED_MODELS].filter(
      (model) => model === 'SaleRefundSettlement',
    );
    expect(occurrences).toEqual([...REQUIRED]);
  });
});

describe('TENANT_SCOPED_MODELS — promotion-capacity-alerts registration (pca-1a)', () => {
  const REQUIRED = ['PromotionUsage'] as const;

  it.each(REQUIRED)(
    'registers %s so tenant-scoped usage reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );

  it('contains PromotionUsage exactly once', () => {
    const occurrences = [...TENANT_SCOPED_MODELS].filter(
      (model) => model === 'PromotionUsage',
    );
    expect(occurrences).toEqual([...REQUIRED]);
  });
});

describe('TENANT_SCOPED_MODELS — promotion-capacity-alerts registration (pca-3a1)', () => {
  const REQUIRED = ['PromotionExpiryAlertState'];

  it.each(REQUIRED)(
    'registers %s so tenant-scoped expiry-alert reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );

  it('contains PromotionExpiryAlertState exactly once', () => {
    const occurrences = [...TENANT_SCOPED_MODELS].filter(
      (model) => model === 'PromotionExpiryAlertState',
    );
    expect(occurrences).toEqual([...REQUIRED]);
  });
});

describe('TENANT_SCOPED_MODELS — human-decisions-restock-v1 registration (HD-01)', () => {
  const REQUIRED = ['HumanDecision'] as const;

  it.each(REQUIRED)(
    'registers %s so tenant-scoped decision reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );

  it('contains HumanDecision exactly once', () => {
    const occurrences = [...TENANT_SCOPED_MODELS].filter(
      (model) => model === 'HumanDecision',
    );
    expect(occurrences).toEqual([...REQUIRED]);
  });
});

describe('TENANT_SCOPED_MODELS — inventory journal registration (O1 / T5)', () => {
  const REQUIRED = ['StockMovement', 'InventoryAdjustmentReceipt'] as const;

  it.each(REQUIRED)(
    'registers %s so tenant-scoped reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );
});

describe('TENANT_SCOPED_MODELS — shipping packaging registration (shipping T2)', () => {
  const REQUIRED = [
    'ProductPackaging',
    'VariantPackaging',
    'ShippingBox',
    'ShippingOrigin',
  ] as const;

  it.each(REQUIRED)(
    'registers %s so tenant-scoped reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );
});

describe('TENANT_SCOPED_MODELS — multi-axis-variants registration (T1)', () => {
  it.each(['ProductAxis', 'VariantOptionValue'] as const)(
    'registers %s so tenant-scoped reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );
});

describe('TENANT_SCOPED_MODELS — purchase receiving registration (O4)', () => {
  it.each([
    'ProcurementGoodsReceipt',
    'ProcurementGoodsReceiptLine',
    'ProcurementGoodsReceiptLot',
    'ProcurementReceivingSettings',
    'ProcurementReceivingCommand',
  ])('registers %s so tenant-scoped reads inject where.tenantId', (model) => {
    expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — reserved stock registration (T2)', () => {
  it.each(['SaleStockShortage', 'SaleReservedStockOverride'] as const)(
    'registers %s so tenant-scoped reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );
});

describe('TENANT_SCOPED_MODELS — branch transfers registration (branch-transfers T1)', () => {
  it.each([
    'BranchTransferSettings',
    'BranchTransferCommand',
    // T2 (S3): links owned by the destination.
    'BranchTransferProductLink',
  ] as const)(
    'registers per-sucursal %s so tenant-scoped reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );

  it.each(['BranchTransfer', 'BranchTransferLine'] as const)(
    'leaves the cross-tenant %s out (transfer-scope.ts filters source OR destination)',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(false);
    },
  );
});

describe('TENANT_SCOPED_MODELS — customer credit registration (customer-credit T1)', () => {
  it('registers SaleCreditOverride so tenant-scoped reads inject where.tenantId', () => {
    expect(TENANT_SCOPED_MODELS.has('SaleCreditOverride')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — customer credit reminders (customer-credit T2)', () => {
  it.each(['CustomerCreditOverdueAlert', 'CustomerCreditReminderStage'])(
    'registers %s so tenant-scoped reads inject where.tenantId',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );
});

describe('TENANT_SCOPED_MODELS — bot-sale-cancel T4 registration (S11)', () => {
  it('registers the customer store credit ledger', () => {
    expect(TENANT_SCOPED_MODELS.has('CustomerStoreCreditMovement')).toBe(true);
  });
});
