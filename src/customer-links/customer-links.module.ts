/**
 * linked-customers (doc 76) — cross-branch customer links. T1: the model
 * (prisma/migrations/20270111000000_linked_customers), `GET
 * /customer-links/branches` (§3.1) and `GET|PUT
 * /me/preferences/linked-customers` (§6).
 *
 * Reuses the cross-branch authority of linked products: `BranchAuthority` is
 * exported by `ProductLinksModule` (one definition of «member of an active
 * branch + CASL ability there», no global grant). `AuthModule` provides the
 * JWT / permission guards; `PrismaService` comes from the global
 * `DatabaseModule`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ActiveUserGuard } from '../auth/guards/active-user.guard';
import { ProductLinksModule } from '../product-links/product-links.module';
import { CustomerLinkBranches } from './customer-link-branches';
import { CustomerLinksController } from './customer-links.controller';
import { LinkedCustomersPreference } from './linked-customers-preference';
import { LinkedCustomersPreferenceController } from './linked-customers-preference.controller';

@Module({
  imports: [AuthModule, ProductLinksModule],
  controllers: [CustomerLinksController, LinkedCustomersPreferenceController],
  providers: [ActiveUserGuard, CustomerLinkBranches, LinkedCustomersPreference],
  exports: [LinkedCustomersPreference],
})
export class CustomerLinksModule {}
