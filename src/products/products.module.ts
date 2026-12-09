/**
 * ProductsModule - NestJS module for the Products bounded context.
 *
 * Registers:
 * - PrismaProductRepository as IProductRepository adapter
 * - ProductsService for product + subresource CRUD
 * - ProductsController for HTTP endpoints
 * - ProductBarcodeController / Service / Repository (barcode-assignment):
 *   barcode assignment + the quick-load queue
 * - ProductBulkController / ProductBulkService / BulkPresentationsService
 *   (bulk-selling T1): bulk conversion + presentations
 *
 * Imports:
 * - FilesModule for file storage integration
 * - StockAlertsModule (Slice E.2): provides STOCK_ALERT_STATE_REPOSITORY
 *   injected into PrismaProductRepository so the decrement path can run
 *   the conditional flip + outbox write in the same transaction.
 * - Shared OutboxModule for OutboxWriterService (the in-tx outbox write).
 *
 * Exports ProductsService so other modules (Orders, Sales) can use it.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { PrismaProductRepository } from './infrastructure/prisma-product.repository';
import { PRODUCT_REPOSITORY } from './domain/product.repository';
import { FilesModule } from '../files/files.module';
import { SatCatalogModule } from '../sat-catalog/sat-catalog.module';
import { StockAlertsModule } from '../stock-alerts/stock-alerts.module';
import { OutboxModule } from '../shared/outbox/outbox.module';
import { InventoryModule } from '../inventory/inventory.module';
import { ProductStockJournal } from './infrastructure/product-stock-journal';
import { ProductBarcodeController } from './barcode/product-barcode.controller';
import { ProductBarcodeService } from './barcode/product-barcode.service';
import { ProductBarcodeRepository } from './barcode/product-barcode.repository';
import { ProductBulkController } from './bulk/product-bulk.controller';
import { ProductBulkService } from './bulk/product-bulk.service';
import { BulkPresentationsService } from './bulk/bulk-presentations.service';

@Module({
  imports: [
    AuthModule,
    FilesModule,
    SatCatalogModule,
    StockAlertsModule,
    OutboxModule,
    InventoryModule,
  ],
  // barcode-assignment — ProductBarcodeController FIRST: its static
  // `GET /products/barcode-queue` must win over `GET /products/:id`.
  // bulk-selling / T1 — ProductBulkController only adds `:id/bulk` and
  // `:id/presentations…` sub-routes (no static path to shadow).
  controllers: [
    ProductBarcodeController,
    ProductsController,
    ProductBulkController,
  ],
  providers: [
    ProductsService,
    ProductBarcodeService,
    ProductBarcodeRepository,
    ProductStockJournal,
    ProductBulkService,
    BulkPresentationsService,
    {
      provide: PRODUCT_REPOSITORY,
      useClass: PrismaProductRepository,
    },
  ],
  exports: [ProductsService],
})
export class ProductsModule {}
