import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { InventoryModule } from '../inventory/inventory.module';
import { ProductsModule } from '../products/products.module';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { StockAlertsModule } from '../stock-alerts/stock-alerts.module';
import { BranchesController } from './branches.controller';
import { TransferCommands } from './transfer-commands';
import { TransferQueries } from './transfer-queries';
import { TransferReceiver } from './transfer-receive';
import { TransferSettingsController } from './transfer-settings.controller';
import { TransfersController } from './transfers.controller';

/**
 * branch-transfers (doc 71): transfers between sucursales of the install.
 * Each step writes only in its own tenant (S1); stock goes through the single
 * journal writer exported by InventoryModule (the same instance the backorder
 * allocator listens on). Transfer rows are cross-tenant and are reached only
 * through transfer-scope.ts. T2's copy of a product in the destination goes
 * through the product create use case (ProductsModule).
 */
@Module({
  imports: [
    AuthModule,
    ConfigModule,
    DatabaseModule,
    InventoryModule,
    ProductsModule,
    StockAlertsModule,
  ],
  controllers: [
    TransfersController,
    BranchesController,
    TransferSettingsController,
  ],
  providers: [
    TransferCommands,
    TransferQueries,
    TransferReceiver,
    TenantContextGuard,
  ],
})
export class TransfersModule {}
