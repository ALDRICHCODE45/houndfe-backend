import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CashRegisterModule } from '../cash-register/cash-register.module';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import { DriverCashService } from './application/driver-cash.service';
import { DriverCashController } from './presentation/driver-cash.controller';

/**
 * audit-decisions-r2 / T7 (S9, owner L4) — driver cash custody and the
 * driver → cashier handover. Consumes the cash ledger port (DRIVER_HANDOVER
 * movement); DeliveryRoutesModule imports it to record custody inside the
 * stop-payment transaction. No reverse import.
 */
@Module({
  imports: [AuthModule, DatabaseModule, CashRegisterModule],
  controllers: [DriverCashController],
  providers: [DriverCashService],
  exports: [DriverCashService],
})
export class DriverCashModule {}
