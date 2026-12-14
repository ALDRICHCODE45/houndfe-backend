/**
 * SalesModule - NestJS module for the Sales bounded context (POS).
 *
 * Registers:
 * - PrismaSaleRepository as ISaleRepository adapter
 * - SalesService for use case orchestration
 * - SalesController for HTTP endpoints
 *
 * Depends on ProductsModule for product/variant validation and stock checks,
 * and on InventoryModule (stock journal) for the charge/cancel stock writes.
 */
import { Module } from '@nestjs/common';
import { ChatbotRequestWrapperModule } from '../chatbot-requests/chatbot-request-wrapper.module';
import { CashRegisterModule } from '../cash-register/cash-register.module';
import { SalesController } from './sales.controller';
import { SalesCatalogController } from './sales-catalog.controller';
import { SALES_CLOCK, SalesService } from './sales.service';
import { PrismaSaleRepository } from './infrastructure/prisma-sale.repository';
import { SALE_REPOSITORY } from './domain/sale.repository';
import { ProductsModule } from '../products/products.module';
import { InventoryModule } from '../inventory/inventory.module';
import { StockAlertsModule } from '../stock-alerts/stock-alerts.module';
import { SaleStockService } from './sale-stock.service';
import { SaleMoveTrailReader } from './infrastructure/sale-move-trail.reader';
import { SaleCreditService } from './credit/sale-credit.service';
import { AuthModule } from '../auth/auth.module';
import { SaleEventListener } from './listeners/sale-event.listener';
import { SalesQueryController } from './sales-query.controller';
import { SalesCustomerMonthlyController } from './sales-customer-monthly.controller';
import { CustomerStatementService } from './customer-statement.service';
import { CUSTOMER_STATEMENT_READER } from './domain/customer-statement.reader';
import { PrismaCustomerStatementReader } from './infrastructure/prisma-customer-statement.reader';
import { SalesPaymentsController } from './sales-payments.controller';
import { CustomerCollectionsController } from './customer-collections.controller';
import { CustomerCollectionService } from './customer-collection.service';
import { CUSTOMER_COLLECTION_REPOSITORY } from './domain/customer-collection.repository';
import { PrismaCustomerCollectionRepository } from './infrastructure/prisma-customer-collection.repository';
import { CollectionsController } from './collections.controller';
import { CollectionReadService } from './collection-read.service';
import { COLLECTION_READER } from './domain/collection-reader';
import { PrismaCollectionReader } from './infrastructure/prisma-collection.reader';
import { CustomerPaymentsController } from './customer-payments.controller';
import { CustomerPaymentsService } from './customer-payments.service';
import { CUSTOMER_PAYMENTS_READER } from './customer-payments.reader';
import { PrismaCustomerPaymentsReader } from './customer-payments.prisma-reader';
import { CustomerSalesSummaryController } from './customer-sales-summary.controller';
import { CustomerSalesSummaryService } from './customer-sales-summary.service';
import { CUSTOMER_SALES_SUMMARY_READER } from './customer-sales-summary.reader';
import { PrismaCustomerSalesSummaryReader } from './customer-sales-summary.prisma-reader';
import { SaleHoldController } from './sale-hold.controller';
import { SaleHoldService } from './sale-hold.service';
import { SaleHoldExpireService } from './sale-hold-expire.service';
import { SaleHoldSweepScheduler } from './sale-hold-sweep.scheduler';
import { PaymentReminderSweepStore } from './payment-reminder-sweep.store';
import { CustomerCreditSweepStore } from './credit/customer-credit-sweep.store';
import { CancelApprovalReminderSweepStore } from './cancel-approval-reminder-sweep.store';
import { RefundDeductionsService } from './refunds/refund-deductions.service';
import { RefundDeductionsController } from './refunds/refund-deductions.controller';
import {
  RefundsController,
  RefundsListController,
} from './refunds/refunds.controller';
import { RefundsService } from './refunds/refunds.service';
import { SaleHoldSweepStore } from './sale-hold-sweep.store';
import { TenantModule } from '../shared/tenant/tenant.module';
import { OutboxModule } from '../shared/outbox/outbox.module';
import { SaleCommentsModule } from './comments/sale-comments.module';
import { ReceiptReviewController } from './review/receipt-review.controller';
import { ReceiptReviewService } from './review/receipt-review.service';
import { RECEIPT_REVIEW_REPOSITORY } from './review/domain/receipt-review.repository';
import { PrismaReceiptReviewRepository } from './review/infrastructure/prisma-receipt-review.repository';
// Work Unit 4 — SalesModule depends on the POS promotion engine (via Symbol
// port) so SalesService can call `recomputePricingAndPromotions(sale)` after each
// draft mutation. Hexagonal: we import the module to resolve the symbol,
// but we depend on the I/O contract, not on the engine internals.
import { PromotionsModule } from '../promotions/promotions.module';
// Custom Payment Methods (custom-payment-methods / WU2 / D3) —
// SalesModule imports the catalog module to resolve the
// `PAYMENT_METHOD_RESOLVER` symbol. Mirrors the PromotionsModule
// Symbol-port seam; sales never depends on the catalog repository
// port directly.
import { AdminPaymentMethodModule } from '../admin/payment-methods/admin-payment-method.module';
// pos-orders-shipping / T3 — the order charge re-checks the POS quote's box
// (packaging + standard boxes).
import { ShippingPackagingModule } from '../shipping/packaging/shipping-packaging.module';
// pos-manager-approval / T1 — MANAGER_APPROVAL port (threshold + approver
// PIN check) used by the manual price draft routes.
import { PosSettingsModule } from '../pos-settings/pos-settings.module';
import {
  POS_ORDER_CHARGE_GUARD,
  PrismaOrderChargeGuard,
} from './orders/pos-order-charge.guard';
import {
  PrismaSaleCancelShipmentGuard,
  SALE_CANCEL_SHIPMENT_GUARD,
} from './orders/sale-cancel-shipment.guard';

@Module({
  imports: [
    ProductsModule,
    InventoryModule,
    StockAlertsModule,
    AuthModule,
    OutboxModule,
    SaleCommentsModule,
    PromotionsModule,
    AdminPaymentMethodModule,
    CashRegisterModule,
    ChatbotRequestWrapperModule,
    TenantModule,
    ShippingPackagingModule,
    PosSettingsModule,
  ],
  controllers: [
    SalesController,
    // bot-sale-cancel / T2 (S12) — PATCH /sales/refunds/:id/deductions.
    RefundDeductionsController,
    SalesCatalogController,
    // bot-sale-cancel / T3 — GET /sales/refunds BEFORE `GET /sales/:id`.
    RefundsListController,
    SalesQueryController,
    // bot-sale-cancel / T3 — the `/sales/refunds/:refundId` routes AFTER the
    // legacy `GET /sales/refunds/pending` (SalesQueryController).
    RefundsController,
    SalesPaymentsController,
    // pay-in-store-pickup / T1 — PATCH /sales/:id/hold.
    SaleHoldController,
    ReceiptReviewController,
    // sales-history-redesign S4 — GET /customers/:customerId/sales-monthly.
    SalesCustomerMonthlyController,
    // customer-collection / T2 — POST /customers/:customerId/collections(/preview).
    CustomerCollectionsController,
    // customer-collection / T3 — GET /collections/:collectionId. The receipt
    // PDF route is registered in PdfGenerationModule (imports this module).
    CollectionsController,
    // customers-listing T2 — GET /customers/:customerId/payments.
    CustomerPaymentsController,
    // customers-listing T4 — GET /customers/:customerId/sales-summary.
    CustomerSalesSummaryController,
  ],
  providers: [
    SalesService,
    // move-sale / T4 (doc 79 §7) — `movedTo` / `movedFrom` of the detail.
    SaleMoveTrailReader,
    // sales-history-redesign — overdue cut-off / current month clock.
    { provide: SALES_CLOCK, useValue: () => new Date() },
    // sales-history-redesign S11 — customer statement data. The PDF route
    // (`SalesCustomerStatementController`) is registered in
    // PdfGenerationModule, which already imports this module.
    CustomerStatementService,
    {
      provide: CUSTOMER_STATEMENT_READER,
      useClass: PrismaCustomerStatementReader,
    },
    // customer-collection / T2 — «Cobrar todo».
    CustomerCollectionService,
    {
      provide: CUSTOMER_COLLECTION_REPOSITORY,
      useClass: PrismaCustomerCollectionRepository,
    },
    // customer-collection / T3 — collection read + receipt data.
    CollectionReadService,
    { provide: COLLECTION_READER, useClass: PrismaCollectionReader },
    // customers-listing T2 — customer payments feed.
    CustomerPaymentsService,
    {
      provide: CUSTOMER_PAYMENTS_READER,
      useClass: PrismaCustomerPaymentsReader,
    },
    // customers-listing T4 — customer page KPI strip (listing metric rules).
    CustomerSalesSummaryService,
    {
      provide: CUSTOMER_SALES_SUMMARY_READER,
      useClass: PrismaCustomerSalesSummaryReader,
    },
    SaleHoldService,
    // pay-in-store-pickup / T2 — reminder and expiry sweep of the holds.
    SaleHoldSweepStore,
    SaleHoldSweepScheduler,
    // payment-reminders / T1 — payment reminder sweep (on the hold clock).
    PaymentReminderSweepStore,
    CustomerCreditSweepStore,
    // bot-sale-cancel / T2 (L5, L6) — CANCELLATION approval reminders, on
    // the hold sweep's clock.
    CancelApprovalReminderSweepStore,
    // bot-sale-cancel / T2 (S12) — PATCH /sales/refunds/:id/deductions.
    RefundDeductionsService,
    // bot-sale-cancel / T3 (S10, S13) — refunds list / detail / reveal /
    // destination.
    RefundsService,
    SaleHoldExpireService,
    SaleStockService,
    // customer-credit / T1 (S4-S6) — charge credit check + effective term.
    SaleCreditService,
    {
      provide: SALE_REPOSITORY,
      useClass: PrismaSaleRepository,
    },
    ReceiptReviewService,
    {
      provide: RECEIPT_REVIEW_REPOSITORY,
      useClass: PrismaReceiptReviewRepository,
    },
    SaleEventListener,
    // pos-orders-shipping / T3 — order checks of POST /sales/drafts/:id/charge.
    { provide: POS_ORDER_CHARGE_GUARD, useClass: PrismaOrderChargeGuard },
    // pos-orders-shipping / T6 — sale cancel refuses 409 SHIPMENT_ACTIVE.
    {
      provide: SALE_CANCEL_SHIPMENT_GUARD,
      useClass: PrismaSaleCancelShipmentGuard,
    },
  ],
  exports: [
    SalesService,
    SALE_REPOSITORY,
    // reserved-stock / T1 (S4) — delivery points outside this module (route
    // check-in, carrier tracking) convert AT_DELIVERY reservations.
    SaleStockService,
    ReceiptReviewService,
    SaleHoldService,
    CustomerStatementService,
    CollectionReadService,
  ],
})
export class SalesModule {}
