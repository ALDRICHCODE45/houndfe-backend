import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { InventoryModule } from '../../inventory/inventory.module';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { StockAlertsModule } from '../../stock-alerts/stock-alerts.module';
import { GoodsReceiptsController } from './goods-receipts.controller';
import { PurchaseOrderClosureController } from './purchase-order-closure.controller';
import { ReceivingCommands } from './receiving-commands';
import { ReceivingQueries } from './receiving-queries';
import { ReceivingSettingsController } from './receiving-settings.controller';

/**
 * po-receiving (O4 / D27, doc 69): goods receipts against purchase orders and
 * direct purchases, close-short and the per-sucursal settings. Stock goes
 * through the single journal writer exported by InventoryModule (the same
 * instance the backorder allocator listens on).
 */
@Module({
  imports: [AuthModule, DatabaseModule, InventoryModule, StockAlertsModule],
  controllers: [
    GoodsReceiptsController,
    PurchaseOrderClosureController,
    ReceivingSettingsController,
  ],
  providers: [ReceivingCommands, ReceivingQueries, TenantContextGuard],
})
export class ReceivingModule {}
