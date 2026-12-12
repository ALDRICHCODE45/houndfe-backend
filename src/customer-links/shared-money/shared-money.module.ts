/**
 * linked-customers / T12 (S6, doc 76 §9.4, §9.6) — shared money across
 * linked customers, for the money paths of other modules:
 *
 *   - SharedMoneySettings: the business switches, request-cached;
 *   - SharedCredit: group members, ordered group locks, group debt
 *     (SaleCreditService: POS charge check and bot notice);
 *   - SharedCreditBlockReader: `credit.shared` (CustomersService detail);
 *   - SharedStoreCredit (T13a, §9.7): switch / group checks and the locks of
 *     a cross-branch store credit use or restore (SalesService,
 *     CustomerCollectionService).
 *   - LinkedStoreCreditReader (T13b, §9.7 «Lectura»): `linkedStoreCredit`
 *     of the customer detail, the draft / sale `customer` block and the
 *     collection preview.
 *
 * Global so SalesModule / CustomersModule get them without importing the
 * linked-customers modules (their consumers inject them `@Optional()`: a
 * module booted without this one keeps the per-branch behaviour). Imported
 * once, by AppModule. `BranchAuthority` comes from `ProductLinksModule`;
 * `PrismaService` / `ClsService` are global.
 */
import { Global, Module } from '@nestjs/common';
import { SharedMoneySettings } from '../../business-settings/shared-money-settings';
import { ProductLinksModule } from '../../product-links/product-links.module';
import { SharedCredit } from './shared-credit';
import { SharedCreditBlockReader } from './shared-credit-block.reader';
import { LinkedStoreCreditReader } from './linked-store-credit.reader';
import { SharedStoreCredit } from './shared-store-credit';

@Global()
@Module({
  imports: [ProductLinksModule],
  providers: [
    SharedMoneySettings,
    SharedCredit,
    SharedCreditBlockReader,
    SharedStoreCredit,
    LinkedStoreCreditReader,
  ],
  exports: [
    SharedMoneySettings,
    SharedCredit,
    SharedCreditBlockReader,
    SharedStoreCredit,
    LinkedStoreCreditReader,
  ],
})
export class SharedMoneyModule {}
