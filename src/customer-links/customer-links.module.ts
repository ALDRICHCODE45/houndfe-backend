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
import { ConfigService } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { ActiveUserGuard } from '../auth/guards/active-user.guard';
import { ProductLinksModule } from '../product-links/product-links.module';
import { CustomerLinkApplyModule } from './apply/customer-link-apply.module';
import { CustomerLinkBranches } from './customer-link-branches';
import { CustomerLinksController } from './customer-links.controller';
import { CustomerDecisionsController } from './decisions/customer-decisions.controller';
import { CustomerDecisions } from './decisions/customer-decisions.service';
import { CustomerDecisionStore } from './decisions/customer-decisions.store';
import { DuplicateCheckController } from './duplicates/duplicate-check.controller';
import { DuplicateCheck } from './duplicates/duplicate-check.service';
import { DuplicateCheckStore } from './duplicates/duplicate-check.store';
import { MatchTokenSealer } from './duplicates/match-token';
import { CustomerLinkHistoryController } from './history/customer-link-history.controller';
import { CustomerLinkHistory } from './history/customer-link-history.service';
import { CustomerLinkHistoryStore } from './history/customer-link-history.store';
import { CustomerLinkController } from './link/customer-link.controller';
import { CustomerLinkStore } from './link/customer-link.store';
import { CustomerLinker } from './link/customer-linker';
import { LinkedCustomersPreference } from './linked-customers-preference';
import { LinkedCustomersPreferenceController } from './linked-customers-preference.controller';
import { LinkedCustomersController } from './linked-read/linked-customers.controller';
import { LinkedCustomersReader } from './linked-read/linked-customers.reader';
import { LinkedCustomersRepository } from './linked-read/linked-customers.repository';
import { LinkedSalesController } from './linked-read/linked-sales.controller';
import { LinkedSalesReader } from './linked-read/linked-sales.reader';

@Module({
  // T8: preview / apply of linked edits (§6, apply/), in its own module.
  imports: [AuthModule, ProductLinksModule, CustomerLinkApplyModule],
  // T2: `GET /customers/:id/linked` (§3.3, linked-read/).
  // T5: duplicate check (§5.1, duplicates/), pair decisions and inbox
  // (§5.2, §5.4, decisions/), `POST /customer-links` (§5.5, link/).
  // T10: `GET /customers/:id/link-history` (§7, history/).
  // move-user-customer / T8: `GET /customers/:id/linked/:tenantId/sales`
  // (doc 80 §4.4, linked-read/).
  controllers: [
    CustomerLinksController,
    LinkedCustomersPreferenceController,
    LinkedCustomersController,
    LinkedSalesController,
    DuplicateCheckController,
    CustomerDecisionsController,
    CustomerLinkController,
    CustomerLinkHistoryController,
  ],
  providers: [
    ActiveUserGuard,
    CustomerLinkBranches,
    LinkedCustomersPreference,
    LinkedCustomersRepository,
    LinkedCustomersReader,
    LinkedSalesReader,
    CustomerLinkStore,
    CustomerLinker,
    DuplicateCheckStore,
    DuplicateCheck,
    CustomerDecisionStore,
    CustomerDecisions,
    CustomerLinkHistoryStore,
    CustomerLinkHistory,
    {
      // Keyed from the existing JWT_SECRET (HKDF, domain-separated).
      provide: MatchTokenSealer,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new MatchTokenSealer(config.getOrThrow<string>('JWT_SECRET')),
    },
  ],
  exports: [
    LinkedCustomersPreference,
    LinkedCustomersRepository,
    LinkedCustomersReader,
  ],
})
export class CustomerLinksModule {}
