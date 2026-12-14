/**
 * linked-customers / T12 (S6, doc 76 §9.4) — the business-wide settings
 * (one row for every sucursal): `GET|PUT /business-settings/linked-customers`.
 *
 * Reuses the cross-branch authority of linked products (`BranchAuthority`,
 * exported by `ProductLinksModule`) for «the key in every active sucursal».
 * The cached reader the money paths use (`SharedMoneySettings`) is provided
 * by the global `SharedMoneyModule` (src/customer-links/shared-money/).
 * `AuthModule` provides the JWT / permission guards; `PrismaService` comes
 * from the global `DatabaseModule`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ActiveUserGuard } from '../auth/guards/active-user.guard';
import { ProductLinksModule } from '../product-links/product-links.module';
import { BusinessSettingsController } from './business-settings.controller';
import { BusinessSettingsService } from './business-settings.service';
import { BusinessSettingsStore } from './business-settings.store';

@Module({
  imports: [AuthModule, ProductLinksModule],
  controllers: [BusinessSettingsController],
  providers: [ActiveUserGuard, BusinessSettingsStore, BusinessSettingsService],
})
export class BusinessSettingsModule {}
