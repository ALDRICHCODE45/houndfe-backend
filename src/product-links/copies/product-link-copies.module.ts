/**
 * linked-products / T3 — POST /product-links/copies. The copy routine
 * (ProductLinkCopies) lives in ProductsModule, which also needs it for
 * `alsoCreateIn` on POST /products; this module only adds the route, so
 * ProductsModule never imports the product-links modules (no cycle).
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { ProductsModule } from '../../products/products.module';
import { ProductLinkCopiesController } from './product-link-copies.controller';

@Module({
  imports: [AuthModule, ProductsModule],
  controllers: [ProductLinkCopiesController],
})
export class ProductLinkCopiesModule {}
