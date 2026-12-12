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
import { LinkedCustomersController } from './linked-read/linked-customers.controller';
import { LinkedCustomersReader } from './linked-read/linked-customers.reader';
import { LinkedCustomersRepository } from './linked-read/linked-customers.repository';

@Module({
  imports: [AuthModule, ProductLinksModule],
  // T2: `GET /customers/:id/linked` (§3.3, linked-read/).
  controllers: [
    CustomerLinksController,
    LinkedCustomersPreferenceController,
    LinkedCustomersController,
  ],
  providers: [
    ActiveUserGuard,
    CustomerLinkBranches,
    LinkedCustomersPreference,
    LinkedCustomersRepository,
    LinkedCustomersReader,
  ],
  exports: [
    LinkedCustomersPreference,
    LinkedCustomersRepository,
    LinkedCustomersReader,
  ],
})
export class CustomerLinksModule {}
