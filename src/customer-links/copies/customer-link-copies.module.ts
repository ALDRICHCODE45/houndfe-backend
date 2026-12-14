/**
 * linked-customers / T3 — POST /customer-links/copies (doc 76 §4.1), in its
 * own module so CustomerLinksModule stays untouched.
 *
 * `ProductLinksModule` exports the cross-branch `BranchAuthority`;
 * `TenantModule` the TenantRunnerService (act as the person in a target);
 * `CustomersModule` the CustomersService create / remove paths;
 * `CustomerPetsModule` the CustomerPetsService create path; `AuthModule`
 * the JWT / permission guards. `PrismaService` / `TenantPrismaService` come
 * from the global `DatabaseModule`. None of those imports this module.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { CustomerPetsModule } from '../../customer-pets/customer-pets.module';
import { CustomersModule } from '../../customers/customers.module';
import { ProductLinksModule } from '../../product-links/product-links.module';
import { TenantModule } from '../../shared/tenant/tenant.module';
import { CustomerLinkCopiesController } from './customer-link-copies.controller';
import { CustomerLinkCopies } from './customer-link-copies.service';
import { CustomerLinkCopyStore } from './customer-link-copy.store';

@Module({
  imports: [
    AuthModule,
    ProductLinksModule,
    TenantModule,
    CustomersModule,
    CustomerPetsModule,
  ],
  controllers: [CustomerLinkCopiesController],
  providers: [CustomerLinkCopies, CustomerLinkCopyStore],
  // move-sale / T2 — the in-transaction COPY / LINK_EXISTING of a move.
  exports: [CustomerLinkCopies],
})
export class CustomerLinkCopiesModule {}
