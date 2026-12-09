import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { InventoryModule } from '../inventory/inventory.module';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { StockAlertsModule } from '../stock-alerts/stock-alerts.module';
import { BranchesController } from './branches.controller';
import { TransferCommands } from './transfer-commands';
import { TransferQueries } from './transfer-queries';
import { TransferSettingsController } from './transfer-settings.controller';
import { TransfersController } from './transfers.controller';

/**
 * branch-transfers (doc 71): transfers between sucursales of the install.
 * Each step writes only in its own tenant (S1); stock goes through the single
 * journal writer exported by InventoryModule (the same instance the backorder
 * allocator listens on). Transfer rows are cross-tenant and are reached only
 * through transfer-scope.ts.
 */
@Module({
  imports: [
    AuthModule,
    ConfigModule,
    DatabaseModule,
    InventoryModule,
    StockAlertsModule,
  ],
  controllers: [
    TransfersController,
    BranchesController,
    TransferSettingsController,
  ],
  providers: [TransferCommands, TransferQueries, TenantContextGuard],
})
export class TransfersModule {}
