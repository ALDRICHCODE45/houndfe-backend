/**
 * linked-customers / T6 — `GET /customers/:id/linked/:tenantId/prefill`
 * (doc 76 §5.3), in its own module so CustomerLinksModule stays untouched.
 * `ProductLinksModule` exports the cross-branch `BranchAuthority`;
 * `AuthModule` the JWT / permission guards. `PrismaService` comes from the
 * global `DatabaseModule`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { ProductLinksModule } from '../../product-links/product-links.module';
import { CustomerPrefillController } from './customer-prefill.controller';
import { CustomerPrefillRepository } from './customer-prefill.repository';
import { CustomerPrefill } from './customer-prefill.service';

@Module({
  imports: [AuthModule, ProductLinksModule],
  controllers: [CustomerPrefillController],
  providers: [CustomerPrefillRepository, CustomerPrefill],
})
export class CustomerLinkPrefillModule {}
