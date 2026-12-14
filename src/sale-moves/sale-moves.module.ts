/**
 * move-sale (doc 79) — move a sale to another sucursal. Phase 1 (T1):
 * eligibility and preview (read-only). Phase 2 (T2): POST /sales/:id/move —
 * the stock journal (InventoryModule), the cash ledger (CashRegisterModule),
 * the product copy (ProductsModule exports ProductLinkCopies), the customer
 * copy / link (CustomerLinkCopiesModule), the product-link store (stateless,
 * provided here: ProductLinksModule does not export it) and the
 * one-transaction tenant scope (MoveTenantScope). `ProductLinksModule` exports the
 * cross-branch `BranchAuthority`; `AuthModule` the guards and the CASL
 * factory; `PrismaService` comes from the global `DatabaseModule`; the
 * preview token is signed with JWT_SECRET (domain-separated); the customer
 * candidates reuse the linked-customers duplicate check.
 */
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { CashRegisterModule } from '../cash-register/cash-register.module';
import { CustomerLinkCopiesModule } from '../customer-links/copies/customer-link-copies.module';
import { InventoryModule } from '../inventory/inventory.module';
import { ProductLinkStore } from '../product-links/link/product-link.store';
import { ProductsModule } from '../products/products.module';
import { DuplicateCheck } from '../customer-links/duplicates/duplicate-check.service';
import { DuplicateCheckStore } from '../customer-links/duplicates/duplicate-check.store';
import { MatchTokenSealer } from '../customer-links/duplicates/match-token';
import { ProductLinksModule } from '../product-links/product-links.module';
import { StockAlertsModule } from '../stock-alerts/stock-alerts.module';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { SaleMoveCommand } from './application/sale-move-command.service';
import { SaleMoveEligibility } from './application/sale-move-eligibility.service';
import { SaleMovePreview } from './application/sale-move-preview.service';
import { SaleMoveTargetProducts } from './application/sale-move-target-products.service';
import { MoveTokenSigner } from './domain/move-token';
import { MoveCustomerCandidates } from './infrastructure/move-customer-candidates';
import { MoveResolutions } from './infrastructure/move-resolutions';
import { MoveTenantScope } from './infrastructure/move-tenant-scope';
import { SaleMoveStore } from './infrastructure/sale-move.store';
import { SaleMoveReader } from './infrastructure/sale-move.reader';
import { SaleMovesController } from './presentation/sale-moves.controller';

@Module({
  imports: [
    AuthModule,
    ConfigModule,
    ProductLinksModule,
    ProductsModule,
    CustomerLinkCopiesModule,
    InventoryModule,
    CashRegisterModule,
    // verify M2 — the low-stock edge of both branches (LowStockCrossing).
    StockAlertsModule,
  ],
  controllers: [SaleMovesController],
  providers: [
    SaleMoveReader,
    SaleMoveEligibility,
    SaleMovePreview,
    // L14 — «Vincular con uno existente» search in the target.
    SaleMoveTargetProducts,
    // T2 — the move.
    SaleMoveCommand,
    SaleMoveStore,
    MoveTenantScope,
    MoveResolutions,
    ProductLinkStore,
    // Customer candidates: the linked-customers duplicate check (doc 76
    // §5.1), wired here because CustomerLinksModule does not export it. The
    // sealer uses the same JWT_SECRET derivation, so its match tokens are
    // the ones /customer-links/decisions (and the phase-2 move) accept.
    DuplicateCheckStore,
    DuplicateCheck,
    MoveCustomerCandidates,
    {
      provide: MatchTokenSealer,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new MatchTokenSealer(config.getOrThrow<string>('JWT_SECRET')),
    },
    {
      provide: MoveTokenSigner,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new MoveTokenSigner(config.getOrThrow<string>('JWT_SECRET')),
    },
    TenantContextGuard,
  ],
})
export class SaleMovesModule {}
