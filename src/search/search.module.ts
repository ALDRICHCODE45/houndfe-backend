/**
 * global-search T2 — `GET /search` (Ctrl K palette). Read-only over
 * products, customers, sales/orders, quotations and shipments through the
 * tenant Prisma client (global `DatabaseModule`). `AuthModule` supplies the
 * guards and `CaslAbilityFactory`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SearchService } from './application/search.service';
import { CustomerSearchReader } from './infrastructure/customer-search.reader';
import { ProductSearchReader } from './infrastructure/product-search.reader';
import { QuotationSearchReader } from './infrastructure/quotation-search.reader';
import { SaleSearchReader } from './infrastructure/sale-search.reader';
import { ShipmentSearchReader } from './infrastructure/shipment-search.reader';
import { SearchController } from './presentation/search.controller';

@Module({
  imports: [AuthModule],
  controllers: [SearchController],
  providers: [
    SearchService,
    ProductSearchReader,
    CustomerSearchReader,
    SaleSearchReader,
    QuotationSearchReader,
    ShipmentSearchReader,
  ],
})
export class SearchModule {}
