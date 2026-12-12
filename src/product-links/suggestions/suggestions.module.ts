/**
 * linked-products / T9 (S13, doc 75 §6.1, §6.5) — link suggestions and
 * «No son el mismo» dismissals. Own module so phase 3's link routes
 * (POST /product-links, …) evolve separately. `ProductLinksModule` exports
 * the cross-branch `BranchAuthority`; `AuthModule` provides the JWT /
 * permission guards; `PrismaService` comes from the global `DatabaseModule`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { ProductLinksModule } from '../product-links.module';
import { DismissalsStore } from './dismissals.store';
import { ProductLinkDismissals } from './product-link-dismissals.service';
import { ProductLinkSuggestionsController } from './product-link-suggestions.controller';
import { ProductLinkSuggestions } from './product-link-suggestions.service';
import { SuggestionsStore } from './suggestions.store';

@Module({
  imports: [AuthModule, ProductLinksModule],
  controllers: [ProductLinkSuggestionsController],
  providers: [
    ProductLinkSuggestions,
    SuggestionsStore,
    ProductLinkDismissals,
    DismissalsStore,
  ],
})
export class ProductLinkSuggestionsModule {}
