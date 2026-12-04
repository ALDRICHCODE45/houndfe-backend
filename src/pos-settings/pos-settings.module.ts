/**
 * PosSettingsModule — pos-manager-approval / T1 (S1, S3).
 *
 *   - Per-sucursal POS settings (manual price approval threshold).
 *   - Personal manager approval PIN (self-service, per user).
 *   - `MANAGER_APPROVAL` port consumed by SalesModule to gate manual price
 *     reductions beyond the threshold.
 *
 * Imports `DatabaseModule` (global Prisma) and `AuthModule` for the guards and
 * `CaslAbilityFactory` (approver permission check). Registered once in
 * `src/app.module.ts` and imported by `SalesModule`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import { ApprovalPinService } from './application/approval-pin.service';
import { MANAGER_APPROVAL } from './application/manager-approval.port';
import { ManagerApprovalService } from './application/manager-approval.service';
import { PosSettingsService } from './application/pos-settings.service';
import { ApprovalPinController } from './presentation/approval-pin.controller';
import { PosSettingsController } from './presentation/pos-settings.controller';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [PosSettingsController, ApprovalPinController],
  providers: [
    PosSettingsService,
    ApprovalPinService,
    ManagerApprovalService,
    { provide: MANAGER_APPROVAL, useExisting: ManagerApprovalService },
  ],
  exports: [MANAGER_APPROVAL, PosSettingsService],
})
export class PosSettingsModule {}
