/**
 * linked-products (doc 75) — cross-branch product links. Exports the shared
 * cross-branch authority (`BranchAuthority`) for the linked reads (T2) and
 * copies (T3). T2's `GET /products/:id/linked` lives in `linked-read/`; T5's
 * preview / apply (`POST /products/:id/linked/preview|apply`) in `apply/`.
 * `AuthModule` provides the JWT / permission guards and `CaslAbilityFactory`;
 * `PrismaService` / `TenantPrismaService` come from the global
 * `DatabaseModule`; `ProductsModule` the ProductsService edit paths apply
 * writes through (ProductsModule never imports this module: no cycle);
 * `TenantModule` the TenantRunnerService (act as the person in a target);
 * `FilesModule` the FilesService T6 copies image files with. T10's
 * `POST /product-links`, `PUT /products/:id/linked/variants` and
 * `DELETE /products/:id/link` (doc 75 §6.2-§6.4) live in `link/`; T12's
 * `GET /products/:id/link-history` (doc 75 §8.1) in `history/`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ActiveUserGuard } from '../auth/guards/active-user.guard';
import { FilesModule } from '../files/files.module';
import { ProductsModule } from '../products/products.module';
import { TenantModule } from '../shared/tenant/tenant.module';
import { LinkedApplyExecutor } from './apply/linked-apply.executor';
import { LinkedApplyImages } from './apply/linked-apply-images';
import { LinkedApplyStore } from './apply/linked-apply.store';
import { LinkedChangesApply } from './apply/linked-changes.apply';
import { LinkedChangesController } from './apply/linked-changes.controller';
import { LinkedChangesPreview } from './apply/linked-changes.preview';
import { BranchAuthority } from './branch-authority';
import { LinkedProductsPreference } from './linked-products-preference';
import { LinkedProductsPreferenceController } from './linked-products-preference.controller';
import { LinkedProductsController } from './linked-read/linked-products.controller';
import { LinkedProductsReader } from './linked-read/linked-products.reader';
import { LinkedProductsRepository } from './linked-read/linked-products.repository';
import { ProductLinkBranches } from './product-link-branches';
import {
  LinkedVariantsController,
  ProductLinkController,
} from './link/product-link.controller';
import { LinkedVariantPairing } from './link/linked-variant-pairing';
import { ProductLinkStore } from './link/product-link.store';
import { ProductLinker } from './link/product-linker';
import { ProductUnlinker } from './link/product-unlinker';
import { ProductLinksController } from './product-links.controller';
import { LinkHistoryController } from './history/link-history.controller';
import { LinkHistory } from './history/link-history.service';
import { LinkHistoryStore } from './history/link-history.store';

@Module({
  imports: [AuthModule, ProductsModule, TenantModule, FilesModule],
  controllers: [
    ProductLinksController,
    LinkedProductsPreferenceController,
    // T2 — GET /products/:id/linked (doc 75 §3.3).
    LinkedProductsController,
    // T5 — POST /products/:id/linked/preview|apply (doc 75 §5.2, §5.3).
    LinkedChangesController,
    // T10 — link existing / pair variants / unlink (doc 75 §6.2-§6.4).
    ProductLinkController,
    LinkedVariantsController,
    // T12 — GET /products/:id/link-history (doc 75 §8.1).
    LinkHistoryController,
  ],
  providers: [
    ActiveUserGuard,
    BranchAuthority,
    ProductLinkBranches,
    LinkedProductsPreference,
    LinkedProductsRepository,
    LinkedProductsReader,
    LinkedChangesPreview,
    LinkedChangesApply,
    LinkedApplyExecutor,
    LinkedApplyStore,
    // T6 — images of apply (storage copies before the target transaction).
    LinkedApplyImages,
    // T10 — link existing / pair variants / unlink.
    ProductLinkStore,
    ProductLinker,
    LinkedVariantPairing,
    ProductUnlinker,
    // T12 — link history.
    LinkHistoryStore,
    LinkHistory,
  ],
  exports: [BranchAuthority, LinkedProductsPreference],
})
export class ProductLinksModule {}
