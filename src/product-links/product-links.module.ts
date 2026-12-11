/**
 * linked-products (doc 75) — cross-branch product links. Exports the shared
 * cross-branch authority (`BranchAuthority`) for the linked reads (T2) and
 * copies (T3). T2's `GET /products/:id/linked` lives in `linked-read/`. `AuthModule` provides the JWT / permission guards and
 * `CaslAbilityFactory`; `PrismaService` comes from the global `DatabaseModule`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ActiveUserGuard } from '../auth/guards/active-user.guard';
import { BranchAuthority } from './branch-authority';
import { LinkedProductsPreference } from './linked-products-preference';
import { LinkedProductsPreferenceController } from './linked-products-preference.controller';
import { LinkedProductsController } from './linked-read/linked-products.controller';
import { LinkedProductsReader } from './linked-read/linked-products.reader';
import { LinkedProductsRepository } from './linked-read/linked-products.repository';
import { ProductLinkBranches } from './product-link-branches';
import { ProductLinksController } from './product-links.controller';

@Module({
  imports: [AuthModule],
  controllers: [
    ProductLinksController,
    LinkedProductsPreferenceController,
    // T2 — GET /products/:id/linked (doc 75 §3.3).
    LinkedProductsController,
  ],
  providers: [
    ActiveUserGuard,
    BranchAuthority,
    ProductLinkBranches,
    LinkedProductsPreference,
    LinkedProductsRepository,
    LinkedProductsReader,
  ],
  exports: [BranchAuthority, LinkedProductsPreference],
})
export class ProductLinksModule {}
