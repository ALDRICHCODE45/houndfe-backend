/**
 * move-user-customer / T6 (doc 80 §3, phase 2) — move a staff member to
 * another sucursal: eligibility, preview and the one-transaction move.
 * `AuthModule` gives the guards and the CASL factory; `ProductLinksModule`
 * exports the cross-branch `BranchAuthority`; `PrismaService` comes from the
 * global `DatabaseModule`; the preview token is signed with JWT_SECRET
 * (domain-separated from every other HMAC of the app).
 */
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { ProductLinksModule } from '../product-links/product-links.module';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { StaffMoveService } from './application/staff-move.service';
import { StaffMoveTokenSigner } from './domain/staff-move-token';
import { StaffMovesController } from './presentation/staff-moves.controller';

@Module({
  imports: [AuthModule, ConfigModule, ProductLinksModule],
  controllers: [StaffMovesController],
  providers: [
    StaffMoveService,
    {
      provide: StaffMoveTokenSigner,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new StaffMoveTokenSigner(config.getOrThrow<string>('JWT_SECRET')),
    },
    TenantContextGuard,
  ],
})
export class StaffMovesModule {}
