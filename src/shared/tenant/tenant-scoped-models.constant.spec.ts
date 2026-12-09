import { TENANT_SCOPED_MODELS } from './tenant-scoped-models.constant';

describe('TENANT_SCOPED_MODELS — shipping quotes registration (shipping T3)', () => {
  it('scopes ShippingQuote by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('ShippingQuote')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — shipping support policies (shipping-support-policy T1)', () => {
  it('scopes ShippingSupportPolicy by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('ShippingSupportPolicy')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — POS order shipments (pos-orders-shipping T4)', () => {
  it('scopes Shipment and ShipmentTrackingEvent by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('Shipment')).toBe(true);
    expect(TENANT_SCOPED_MODELS.has('ShipmentTrackingEvent')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — POS manager approval (pos-manager-approval T1)', () => {
  it.each(['TenantPosSettings', 'SaleManualPriceAudit'])(
    'scopes %s by tenant',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );

  it('leaves the per-person approval PIN unscoped (no tenantId column)', () => {
    expect(TENANT_SCOPED_MODELS.has('UserApprovalPin')).toBe(false);
  });
});

describe('TENANT_SCOPED_MODELS — promotion exclusion audit (pos-manager-approval T2)', () => {
  it('scopes SalePromotionExclusionAudit by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('SalePromotionExclusionAudit')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — opening hours registration (shipping T7)', () => {
  it('scopes TenantOpeningHours by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('TenantOpeningHours')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — notifications registration (human-intervention unit 6)', () => {
  it('scopes Notification by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('Notification')).toBe(true);
  });

  it('leaves the per-person preference unscoped (no tenantId column)', () => {
    expect(TENANT_SCOPED_MODELS.has('NotificationPreference')).toBe(false);
  });
});

describe('TENANT_SCOPED_MODELS — chatbot request inbox registration (human-intervention unit 2)', () => {
  it.each([
    'ChatbotRequest',
    'ChatbotRequestEvent',
    'ChatbotCustomerGroup',
    'ChatbotRequestFolioCounter',
    'StaffCommandReceipt',
    'ChatbotFeedItem',
    'ChatbotFeedRetention',
  ])('scopes %s by tenant', (model) => {
    expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — chatbot attention settings registration (human-intervention unit 7a)', () => {
  it.each([
    'ChatbotAttentionSettings',
    'ChatbotAttentionSettingsEvent',
    'RealtimeEvent',
    'RealtimeEventRetention',
  ])('scopes %s by tenant', (model) => {
    expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — conversation mirror registration (human-intervention unit 9)', () => {
  it.each(['ChatbotConversation', 'ConversationMessage', 'ConversationMedia'])(
    'scopes %s by tenant',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );
});

describe('TENANT_SCOPED_MODELS — conversation media intents (human-intervention unit 9, S2)', () => {
  it('scopes ConversationMediaIntent by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('ConversationMediaIntent')).toBe(true);
  });

  it('leaves the sweep cursor unscoped (a single global row, no tenantId)', () => {
    expect(TENANT_SCOPED_MODELS.has('ConversationMediaOrphanSweep')).toBe(
      false,
    );
  });
});

describe('TENANT_SCOPED_MODELS — live conversation registration (human-intervention unit 11)', () => {
  it.each(['ChatbotLiveSession', 'ChatbotSessionTemplate'])(
    'scopes %s by tenant',
    (model) => {
      expect(TENANT_SCOPED_MODELS.has(model)).toBe(true);
    },
  );
});

describe('TENANT_SCOPED_MODELS — scheduled conversations (human-intervention unit 14)', () => {
  it('scopes ScheduledSlotCounter by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('ScheduledSlotCounter')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — shipping charge decisions (support policy T5)', () => {
  it('registers ShippingChargeRequest', () => {
    expect(TENANT_SCOPED_MODELS.has('ShippingChargeRequest')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — search recents (global-search T3)', () => {
  it('scopes SearchRecent by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('SearchRecent')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — quotation manual price audit (audit-fixes D17)', () => {
  it('scopes QuotationManualPriceAudit by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('QuotationManualPriceAudit')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — work calendar (audit-decisions-r2 T6, S8)', () => {
  it('scopes TenantWorkCalendar by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('TenantWorkCalendar')).toBe(true);
  });
});

describe('TENANT_SCOPED_MODELS — bulk presentations (bulk-selling T1, S5)', () => {
  it('scopes BulkPresentation by tenant', () => {
    expect(TENANT_SCOPED_MODELS.has('BulkPresentation')).toBe(true);
  });
});
