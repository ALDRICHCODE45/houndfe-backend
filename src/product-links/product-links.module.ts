/**
 * linked-products (doc 75) — cross-branch product links. Exports the shared
 * cross-branch authority (`BranchAuthority`) for the linked reads (T2) and
 * copies (T3). `AuthModule` provides the JWT / permission guards and
 * `CaslAbilityFactory`; `PrismaService` comes from the global `DatabaseModule`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ActiveUserGuard } from '../auth/guards/active-user.guard';
import { BranchAuthority } from './branch-authority';
import { LinkedProductsPreference } from './linked-products-preference';
import { LinkedProductsPreferenceController } from './linked-products-preference.controller';
import { ProductLinkBranches } from './product-link-branches';
import { ProductLinksController } from './product-links.controller';

@Module({
  imports: [AuthModule],
  controllers: [ProductLinksController, LinkedProductsPreferenceController],
  providers: [
    ActiveUserGuard,
    BranchAuthority,
    ProductLinkBranches,
    LinkedProductsPreference,
  ],
  exports: [BranchAuthority, LinkedProductsPreference],
})
export class ProductLinksModule {}
