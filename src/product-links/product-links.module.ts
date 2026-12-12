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
 * `FilesModule` the FilesService T6 copies image files with.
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
import { ProductLinksController } from './product-links.controller';

@Module({
  imports: [AuthModule, ProductsModule, TenantModule, FilesModule],
  controllers: [
    ProductLinksController,
    LinkedProductsPreferenceController,
    // T2 — GET /products/:id/linked (doc 75 §3.3).
    LinkedProductsController,
    // T5 — POST /products/:id/linked/preview|apply (doc 75 §5.2, §5.3).
    LinkedChangesController,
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
  ],
  exports: [BranchAuthority, LinkedProductsPreference],
})
export class ProductLinksModule {}
