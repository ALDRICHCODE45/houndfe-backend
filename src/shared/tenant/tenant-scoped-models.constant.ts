export const TENANT_SCOPED_MODELS = new Set([
  // Draft headers, lines and durable evidence all require tenant injection.
  'ProcurementPurchaseOrder',
  'ProcurementPurchaseOrderLine',
  'ProcurementPurchaseOrderAudit',
  'ProcurementPurchaseOrderReceipt',
  // Goods receipts, their lines/lots, receiving settings and command records.
  'ProcurementGoodsReceipt',
  'ProcurementGoodsReceiptLine',
  'ProcurementGoodsReceiptLot',
  'ProcurementReceivingSettings',
  'ProcurementReceivingCommand',
  // branch-transfers / T1 — per-sucursal transfer settings (folio, stale
  // days, copy/cost policies) and transfer command idempotency records.
  // `BranchTransfer` / `BranchTransferLine` are deliberately NOT here: one row
  // belongs to two tenants (source and destination), so every access goes
  // through src/transfers/transfer-scope.ts (`source = active OR dest =
  // active`), never through this injection.
  'BranchTransferSettings',
  'BranchTransferCommand',
  // branch-transfers / T2 (S3) — saved source → destination product links,
  // owned by the destination (`tenantId` = destination).
  'BranchTransferProductLink',
  // Reserved stock: per-sale shortages and PIN override audit rows.
  'SaleStockShortage',
  'SaleReservedStockOverride',
  // customer-credit / T1 (S4) — manager-approved credit override audit rows.
  'SaleCreditOverride',
  // customer-credit / T2 (S7, S8) — daily overdue alert marks and customer
  // reminder stages (written by the sweep with raw SQL and an explicit
  // tenantId; listed so any Prisma read through the tenant client is scoped).
  'CustomerCreditOverdueAlert',
  'CustomerCreditReminderStage',
  // Supplier state and durable evidence must all receive tenant injection.
  'ProcurementSupplier',
  'ProcurementSupplierAudit',
  'ProcurementSupplierReceipt',
  'Product',
  'Variant',
  // multi-axis-variants / T1 — product axes and the per-axis variant values.
  // Same fail-open allowlist semantics: without these entries a read through
  // TenantPrismaService would not inject `tenantId`.
  'ProductAxis',
  'VariantOptionValue',
  'Lot',
  'ProductImage',
  'FileObject',
  'PriceList',
  'TierPrice',
  'VariantPrice',
  'VariantTierPrice',
  'Order',
  'OrderItem',
  'Sale',
  'SaleItem',
  // Pending refund obligations (pending-refund-obligations / prf-1).
  // Refund reads must be tenant-filtered or the allowlist fails open and a
  // cross-tenant row leaks; the pending-refund query relies on this entry
  // to auto-inject `tenantId`.
  'SaleRefund',
  // Partial refund settlements (partial-refund-settlements / rfs-1). Same
  // fail-open allowlist semantics as `SaleRefund`: without this entry the
  // settlement ledger would not auto-inject `tenantId` and cross-tenant
  // settlement rows could leak.
  'SaleRefundSettlement',
  // bot-sale-cancel / T2 (S9, S12) — the refund history and the wrapped row
  // of a CANCELLATION chatbot request; same fail-open allowlist semantics.
  'SaleRefundEvent',
  'SaleCancellationRequest',
  // bot-sale-cancel / T4 (S11) — the customer store credit ledger; same
  // fail-open allowlist semantics (without it a movement read through
  // TenantPrismaService would not inject `tenantId`).
  'CustomerStoreCreditMovement',
  // customer-collection / T2 — «Cobrar todo» collections. Same fail-open
  // allowlist semantics: without this entry a collection read through
  // TenantPrismaService would not inject `tenantId` and could leak.
  'SaleCollection',
  // Quotations (WU1) — five tables, one bounded context. Without these
  // entries, `findAll` / `findById` / `delete` would not auto-inject
  // tenantId into the WHERE clause and a cross-tenant row could leak.
  'Quotation',
  'QuotationItem',
  'QuotationPromotionVeto',
  'QuotationPromotionOptIn',
  'Customer',
  'CustomerAddress',
  // customer-pets / T1 — same fail-open allowlist semantics: without this entry a
  // pet read through TenantPrismaService would not inject `tenantId`.
  'CustomerPet',
  'Promotion',
  'PromotionTargetItem',
  'PromotionCustomer',
  'PromotionPriceList',
  'PromotionDayOfWeek',
  // Product-unit capacity ledger (promotion-capacity-alerts / pca-1a).
  // Same fail-open allowlist semantics as the rest of the promotion family:
  // without this entry the usage ledger would not auto-inject `tenantId` and
  // cross-tenant capacity rows could leak through TenantPrismaService.
  'PromotionUsage',
  // Durable promotion expiry-alert state (promotion-capacity-alerts / pca-3a1).
  // Same fail-open allowlist semantics: without this entry the state table
  // would not auto-inject `tenantId`, so a cross-tenant alert row could be
  // read or rewritten through TenantPrismaService.
  'PromotionExpiryAlertState',
  'Role',
  'Employee',
  'EmployeeSalaryHistory',
  'EmployeePositionHistory',
  'EmployeeDocument',
  'EmployeeTimeOff',
  'EmployeeEmergencyContact',
  // Low-stock alerts (A.1) — allowlist-based; omitting ANY of these re-enables
  // cross-tenant reads via the tenant-id injection extension.
  'NotificationSettings',
  'NotificationRecipient',
  'NotificationAction',
  'StockAlertState',
  // PaymentDetail (Q1 / WU1) — bank account reference for the WhatsApp bot.
  // Tenant-scoped via CLS so cross-tenant reads auto-fail (404 surface) and
  // cross-tenant writes auto-insert the caller's tenantId.
  'PaymentDetail',
  // PaymentMethod (custom-payment-methods / WU1) — tenant-scoped tender-
  // method catalog. Silent allowlist — omitting this entry re-enables
  // cross-tenant reads via the TenantPrismaService WHERE-injection
  // extension. The defense-in-depth `where: { id, tenantId }` in the
  // Prisma adapter is the second layer; this allowlist is the first.
  'PaymentMethod',
  // delivery-routes / WU1 -- tenant-scoped bounded context that groups
  // eligible Sale rows into an ordered DeliveryRoute assigned to a driver
  // User. Without these allowlist entries the partial unique index on
  // (tenantId, saleId) WHERE activeRouteId IS NOT NULL (ADR-7) would
  // not be guarded by the runtime tenantId filter, and cross-tenant
  // read/write paths through TenantPrismaService would re-open.
  'DeliveryRoute',
  'DeliveryRouteStop',
  // online-catalog-publishing / F1.WU1 — tenant-scoped price-list bindings.
  'TenantCatalogPriceList',
  'ProductCatalogPriceList',
  // human-decisions-restock-v1 / HD-01 — tenant-scoped RESTOCK human-decision
  // inbox. Same fail-open allowlist semantics as the rest of the file: without
  // this entry the intake idempotency lookup would not auto-inject `tenantId`,
  // so `(tenantId, source, sourceRequestId)` could resolve a row that belongs
  // to another tenant. The two unique constraints only protect the pair when
  // the runtime tenantId filter is actually injected.
  'HumanDecision',
  // cash-register-closing / T2 — seven tenant-scoped POS cash tables. Same
  // fail-open allowlist semantics as the rest of the file: without these
  // entries the tenant-scoped client would not inject `tenantId`, so a
  // cross-tenant register, session, movement, count, handover, closing or
  // command row could be read or rewritten through TenantPrismaService.
  'CashRegister',
  'CashSession',
  'CashMovement',
  'CashCount',
  'CashHandover',
  'CashClosing',
  'CashCommand',
  // audit-decisions-r2 / T7 (S9) — driver cash custody and driver → cashier
  // handovers. Same fail-open allowlist semantics: without these entries a
  // custody balance or a handover receipt could resolve another tenant's row.
  'DriverCashCustody',
  'DriverCashHandover',
  // Inventory journal (O1 / T5). Same fail-open allowlist semantics: without
  // these entries movement reads and adjustment-receipt replays would not
  // auto-inject `tenantId`, so another tenant's kardex or cached adjustment
  // response could leak through TenantPrismaService.
  'StockMovement',
  'InventoryAdjustmentReceipt',
  // shipping-zones / T1 — delivery zones, zone validations and bot
  // requesters. Same fail-open allowlist semantics: without these entries a
  // zone lookup by postal code, the one-PENDING-per-zip validation lookup or a
  // requester replay by `sourceRequestId` could resolve another tenant's row.
  'DeliveryZone',
  'DeliveryZoneValidation',
  'DeliveryZoneRequest',
  // shipping-zones / T2 — packaging, standard boxes and shipping origin. Same
  // fail-open allowlist semantics; the adapters also pass `tenantId` explicitly.
  'ProductPackaging',
  'VariantPackaging',
  'ShippingBox',
  'ShippingOrigin',
  // shipping-zones / T3 — persisted shipping quotes. Same fail-open allowlist
  // semantics; the repository also filters by `tenantId` explicitly, so a
  // quote id from another sucursal resolves to NOT_FOUND.
  'ShippingQuote',
  // shipping-support-policy / T1 — versioned shipping support policies. Same
  // fail-open allowlist semantics; the policy service also filters by
  // `tenantId` explicitly (it uses the base client, also outside a CLS scope).
  'ShippingSupportPolicy',
  // shipping-support-policy / T5 — SHIPPING_CHARGE bot decisions. Same fail-open
  // allowlist semantics; the repository also filters by `tenantId`.
  'ShippingChargeRequest',
  // pos-orders-shipping / T2 — audited shipping charge and package override
  // adjustments of a POS order. Same fail-open allowlist semantics; the
  // service also filters by `tenantId`.
  'SaleShippingChargeAdjustment',
  // pos-manager-approval / T1 — per-sucursal POS settings and the manual
  // price audit. Same fail-open allowlist semantics; both services also pass
  // `tenantId` explicitly. `UserApprovalPin` is per person (no tenantId).
  'TenantPosSettings',
  'SaleManualPriceAudit',
  // audit-fixes D17 (W3b2) — quotation manual price audit; the service also
  // passes `tenantId` explicitly.
  'QuotationManualPriceAudit',
  // pos-manager-approval / T2 — audit of removed / re-applied automatic
  // promotions. Same fail-open allowlist semantics; the service also passes
  // `tenantId` explicitly.
  'SalePromotionExclusionAudit',
  // pos-orders-shipping / T4 — carrier labels of a POS order and their
  // tracking events. Same fail-open allowlist semantics; the shipment store
  // also filters by `tenantId` explicitly (and its raw SQL repeats it).
  'Shipment',
  'ShipmentTrackingEvent',
  // shipping-zones / T7 — sucursal opening hours for store pickup. Same
  // fail-open allowlist semantics; the service also filters by `tenantId`.
  'TenantOpeningHours',
  // human-intervention / unit 2 — chatbot request inbox. Same fail-open
  // allowlist semantics: without these entries a request, its audit, a
  // customer group or the folio counter of another sucursal could be read or
  // rewritten through TenantPrismaService.
  'ChatbotRequest',
  'ChatbotRequestEvent',
  'ChatbotCustomerGroup',
  'ChatbotRequestFolioCounter',
  // Slice 2b — staff command idempotency receipts.
  'StaffCommandReceipt',
  // Slice 5a — bot idempotency receipts (merged creates, customer cancels).
  'ChatbotBotReceipt',
  // Slice 5b — the bot feed and its retention watermark. Same fail-open
  // allowlist semantics: without them one sucursal's bot could read another's
  // items or acknowledge its deliveries.
  'ChatbotFeedItem',
  'ChatbotFeedRetention',
  // Unit 6 — in-app notices. Same fail-open allowlist semantics: without it
  // a person could list or mark read another sucursal's notices through
  // TenantPrismaService. `NotificationPreference` is per person, not per
  // tenant, and is read by `userId` from the JWT.
  'Notification',
  // Unit 7a — per-sucursal attention settings and their audit trail. Same
  // fail-open allowlist semantics: without these entries a sucursal could read
  // or rewrite another sucursal's business hours, SLA windows or audit events
  // through TenantPrismaService.
  'ChatbotAttentionSettings',
  'ChatbotAttentionSettingsEvent',
  'RealtimeEvent',
  'RealtimeEventRetention',
  // Conversation mirror (human-intervention / unit 9). Same fail-open allowlist
  // semantics: without these entries a read through TenantPrismaService would
  // not inject `tenantId` and could return another sucursal's messages or files.
  'ChatbotConversation',
  'ConversationMessage',
  'ConversationMedia',
  // S2: the durable record of objects written (or orphaned) in storage. It has
  // a `tenantId` and no foreign key (it outlives the tenant on purpose); the
  // sweep that settles it is a system flow on the global client.
  'ConversationMediaIntent',
  // Live conversation (human-intervention / unit 11): sessions and the paid
  // template record. Both carry `tenantId` and a tenant FK.
  'ChatbotLiveSession',
  'ChatbotSessionTemplate',
  // Unit 14 (§4.9): the per-block capacity counter. `tenantId` + tenant FK.
  'ScheduledSlotCounter',
  // restock-backorder / T1 — backorders and their per-tenant folio counter.
  // Same fail-open allowlist semantics: without these entries a read or
  // update through TenantPrismaService would not inject `tenantId`, so one
  // sucursal could read, replay (idempotency key) or cancel another's
  // backorder, or advance its folio counter.
  'Backorder',
  'BackorderFolioCounter',
  // global-search T3 (S9) — Ctrl K recents per person and sucursal. Same
  // fail-open allowlist semantics: without it a read or clear through
  // TenantPrismaService would not inject `tenantId`, so a person's recents of
  // one sucursal could leak into (or be cleared from) another.
  'SearchRecent',
  // audit-decisions-r2 / T6 (S8) — per-sucursal work calendar (vacation day
  // counts). `tenantId` is the primary key; same fail-open allowlist
  // semantics as `TenantPosSettings`, and the service also passes `tenantId`
  // explicitly (`findUnique` / `upsert` where `{ tenantId }`).
  'TenantWorkCalendar',
  // bulk-selling / T1 (S5) — presentations of bulk products. `tenantId` +
  // tenant FK; same fail-open allowlist semantics: without it a read or
  // archive through TenantPrismaService would not inject `tenantId`, so one
  // sucursal could read or archive another's presentation by id.
  'BulkPresentation',
]);
