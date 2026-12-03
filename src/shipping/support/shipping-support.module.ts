/**
 * ShippingSupportModule — shipping-support-policy / T1 (S2; contract §2).
 *
 * The `/shipping/support-policy` routes. The policy service itself is
 * provided and exported by `ShippingQuotesModule` (it seeds version 1 from
 * that module's SHIPPING_CREDIT_* config and both quote paths — bot and POS —
 * already import that module), so this module only adds the controller and
 * the auth guards.
 *
 * T3 (S4) — the support report route and its read-only service.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { ShippingQuotesModule } from '../quotes/shipping-quotes.module';
import { ShippingSupportReportService } from './application/shipping-support-report.service';
import { ShippingSupportPolicyController } from './presentation/shipping-support-policy.controller';
import { ShippingSupportReportController } from './presentation/shipping-support-report.controller';

@Module({
  imports: [AuthModule, ShippingQuotesModule],
  controllers: [
    ShippingSupportPolicyController,
    ShippingSupportReportController,
  ],
  providers: [ShippingSupportReportService],
})
export class ShippingSupportModule {}
