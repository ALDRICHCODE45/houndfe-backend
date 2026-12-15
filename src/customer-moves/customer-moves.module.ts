/**
 * move-user-customer / T7 (doc 80 §4, phase 3) — move a customer to another
 * sucursal: eligibility, preview and the one-transaction move.
 * `CustomerLinkCopiesModule` exports the doc 76 copy engine (create / link
 * inside the move's transaction); its stateless store is provided here for
 * the duplicate reads (the module does not export it); `ProductLinksModule`
 * exports the cross-branch `BranchAuthority`; `AuthModule` the guards and
 * the CASL factory; `MoveTenantScope` (doc 79) opens the one transaction
 * across both branches; `PrismaService` / `TenantPrismaService` / CLS are
 * global; the preview token is signed with JWT_SECRET (domain-separated).
 */
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { CustomerLinkCopiesModule } from '../customer-links/copies/customer-link-copies.module';
import { CustomerLinkCopyStore } from '../customer-links/copies/customer-link-copy.store';
import { ProductLinksModule } from '../product-links/product-links.module';
import { MoveTenantScope } from '../sale-moves/infrastructure/move-tenant-scope';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { CustomerMoveService } from './application/customer-move.service';
import { CustomerMoveTokenSigner } from './domain/customer-move-token';
import { CustomerMovesController } from './presentation/customer-moves.controller';

@Module({
  imports: [
    AuthModule,
    ConfigModule,
    ProductLinksModule,
    CustomerLinkCopiesModule,
  ],
  controllers: [CustomerMovesController],
  providers: [
    CustomerMoveService,
    CustomerLinkCopyStore,
    MoveTenantScope,
    {
      provide: CustomerMoveTokenSigner,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new CustomerMoveTokenSigner(config.getOrThrow<string>('JWT_SECRET')),
    },
    TenantContextGuard,
  ],
})
export class CustomerMovesModule {}
