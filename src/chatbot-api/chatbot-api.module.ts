import { Module } from '@nestjs/common';
import { ClsModule } from 'nestjs-cls';
import { CUSTOMER_REPOSITORY } from '../customers/domain/customer.repository';
import { PrismaCustomerRepository } from '../customers/infrastructure/prisma-customer.repository';
import { PUBLIC_CATALOG_REPOSITORY } from '../public-catalog/application/ports/public-catalog.repository';
import { PrismaPublicCatalogRepository } from '../public-catalog/infrastructure/prisma-public-catalog.repository';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import { ChatbotApiService } from './application/chatbot-api.service';
import { BackorderCheckoutRegistry } from './application/backorder-checkout.registry';
import { CheckoutService } from './application/checkout.service';
import { CheckoutController } from './presentation/checkout.controller';
import { PayInStoreController } from './presentation/pay-in-store.controller';
import { BotRateLimitModule } from './presentation/guards/bot-rate-limit.module';
import { ServiceAuthGuard } from './presentation/guards/service-auth.guard';
import { ChatbotApiController } from './presentation/chatbot-api.controller';
import { SERVICE_CREDENTIAL_REPOSITORY } from './domain/service-credential.repository';
import {
  BOT_AUDIT_LOG_REPOSITORY,
  PrismaBotAuditLogRepository,
} from './infrastructure/prisma-bot-audit-log.repository';
import { PrismaServiceCredentialRepository } from './infrastructure/prisma-service-credential.repository';
import { BotAuditInterceptor } from './presentation/interceptors/bot-audit.interceptor';
import { SalesModule } from '../sales/sales.module';
import { PromotionsModule } from '../promotions/promotions.module';
import { ShippingQuotesModule } from '../shipping/quotes/shipping-quotes.module';
import { ShippingPickupModule } from '../shipping/pickup/shipping-pickup.module';
import { ShippingQuoteService } from './application/shipping-quote.service';
import { ShippingQuotesController } from './presentation/shipping-quotes.controller';
import { ReceiptsModule } from '../receipts/receipts.module';

@Module({
  // PromotionsModule supplies the cart evaluator and the POS engine it shares
  // with bot sale confirmation, so preview and sale price identically.
  // ShippingQuotesModule (T3) supplies carriers, zones, packaging and quote
  // persistence; the bot quote flow composes them with the same repricing.
  imports: [
    ClsModule,
    DatabaseModule,
    SalesModule,
    PromotionsModule,
    ShippingQuotesModule,
    // T7 — pickup location (name, origin address, opening hours).
    ShippingPickupModule,
    ReceiptsModule,
    // R2: PostgreSQL route budgets shared by every replica (global).
    BotRateLimitModule,
  ],
  controllers: [
    ChatbotApiController,
    CheckoutController,
    ShippingQuotesController,
    // pay-in-store-pickup / T1 — PATCH /chatbot-api/sales/:saleId/payment-intent.
    PayInStoreController,
  ],
  providers: [
    ChatbotApiService,
    CheckoutService,
    // restock-backorder / T3: bound by BackordersModule at startup.
    BackorderCheckoutRegistry,
    ShippingQuoteService,
    ServiceAuthGuard,
    BotAuditInterceptor,
    {
      provide: SERVICE_CREDENTIAL_REPOSITORY,
      useClass: PrismaServiceCredentialRepository,
    },
    {
      provide: BOT_AUDIT_LOG_REPOSITORY,
      useClass: PrismaBotAuditLogRepository,
    },
    {
      provide: PUBLIC_CATALOG_REPOSITORY,
      useClass: PrismaPublicCatalogRepository,
    },
    {
      provide: CUSTOMER_REPOSITORY,
      useClass: PrismaCustomerRepository,
    },
  ],
  exports: [
    SERVICE_CREDENTIAL_REPOSITORY,
    ServiceAuthGuard,
    ChatbotApiService,
    BackorderCheckoutRegistry,
    ShippingQuotesModule,
    // shipping-support-policy / T5 — SHIPPING_CHARGE intake and approval
    // (human-decisions module) price through the same bot quote.
    ShippingQuoteService,
  ],
})
export class ChatbotApiModule {}
