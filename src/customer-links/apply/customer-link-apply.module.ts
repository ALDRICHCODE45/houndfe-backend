/**
 * linked-customers / T8 — POST /customers/:id/linked/preview | apply (doc 76
 * §6), in its own module (imported by CustomerLinksModule, so AppModule is
 * untouched).
 *
 * `ProductLinksModule` exports the cross-branch `BranchAuthority`;
 * `TenantModule` the TenantRunnerService (act as the person in a target);
 * `CustomersModule` the CustomersService update / archive / restore paths;
 * `CustomerPetsModule` the CustomerPetsService create path; `AuthModule` the
 * JWT / permission guards. `PrismaService` / `TenantPrismaService` come from
 * the global `DatabaseModule`. None of those imports this module.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { CustomerPetsModule } from '../../customer-pets/customer-pets.module';
import { CustomersModule } from '../../customers/customers.module';
import { ProductLinksModule } from '../../product-links/product-links.module';
import { TenantModule } from '../../shared/tenant/tenant.module';
import { LinkedCustomersRepository } from '../linked-read/linked-customers.repository';
import { CustomerApplyExecutor } from './customer-apply.executor';
import { CustomerApplyStore } from './customer-apply.store';
import { LinkedCustomerChangesApply } from './customer-changes.apply';
import { LinkedCustomerChangesController } from './customer-changes.controller';
import { LinkedCustomerChangesPreview } from './customer-changes.preview';

@Module({
  imports: [
    AuthModule,
    ProductLinksModule,
    TenantModule,
    CustomersModule,
    CustomerPetsModule,
  ],
  controllers: [LinkedCustomerChangesController],
  providers: [
    LinkedCustomersRepository,
    CustomerApplyStore,
    CustomerApplyExecutor,
    LinkedCustomerChangesPreview,
    LinkedCustomerChangesApply,
  ],
})
export class CustomerLinkApplyModule {}
