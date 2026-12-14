/**
 * move-sale (doc 79) — move a sale to another sucursal. Phase 1 (T1):
 * eligibility and preview (read-only). `ProductLinksModule` exports the
 * cross-branch `BranchAuthority`; `AuthModule` the guards and the CASL
 * factory; `PrismaService` comes from the global `DatabaseModule`; the
 * preview token is signed with JWT_SECRET (domain-separated); the customer
 * candidates reuse the linked-customers duplicate check.
 */
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { DuplicateCheck } from '../customer-links/duplicates/duplicate-check.service';
import { DuplicateCheckStore } from '../customer-links/duplicates/duplicate-check.store';
import { MatchTokenSealer } from '../customer-links/duplicates/match-token';
import { ProductLinksModule } from '../product-links/product-links.module';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { SaleMoveEligibility } from './application/sale-move-eligibility.service';
import { SaleMovePreview } from './application/sale-move-preview.service';
import { MoveTokenSigner } from './domain/move-token';
import { MoveCustomerCandidates } from './infrastructure/move-customer-candidates';
import { SaleMoveReader } from './infrastructure/sale-move.reader';
import { SaleMovesController } from './presentation/sale-moves.controller';

@Module({
  imports: [AuthModule, ConfigModule, ProductLinksModule],
  controllers: [SaleMovesController],
  providers: [
    SaleMoveReader,
    SaleMoveEligibility,
    SaleMovePreview,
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
