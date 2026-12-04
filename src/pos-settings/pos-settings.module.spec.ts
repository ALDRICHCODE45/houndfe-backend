/**
 * pos-manager-approval / T1 — module wiring: routes, the MANAGER_APPROVAL
 * port binding, its import by SalesModule and registration in AppModule.
 */
import { MODULE_METADATA } from '@nestjs/common/constants';
import { AppModule } from '../app.module';
import { SalesModule } from '../sales/sales.module';
import { MANAGER_APPROVAL } from './application/manager-approval.port';
import { ManagerApprovalService } from './application/manager-approval.service';
import { PosSettingsModule } from './pos-settings.module';
import { ApprovalPinController } from './presentation/approval-pin.controller';
import { ApproversController } from './presentation/approvers.controller';
import { PosSettingsController } from './presentation/pos-settings.controller';

const meta = (key: string, target: object) =>
  Reflect.getMetadata(key, target) as unknown[];

describe('PosSettingsModule wiring', () => {
  it('registers the controllers (settings, approval PIN, approvers S8)', () => {
    expect(meta(MODULE_METADATA.CONTROLLERS, PosSettingsModule)).toEqual([
      PosSettingsController,
      ApprovalPinController,
      ApproversController,
    ]);
  });

  it('binds and exports the MANAGER_APPROVAL port', () => {
    expect(meta(MODULE_METADATA.PROVIDERS, PosSettingsModule)).toContainEqual({
      provide: MANAGER_APPROVAL,
      useExisting: ManagerApprovalService,
    });
    expect(meta(MODULE_METADATA.EXPORTS, PosSettingsModule)).toContain(
      MANAGER_APPROVAL,
    );
  });

  it('is imported by SalesModule and registered in AppModule', () => {
    expect(meta(MODULE_METADATA.IMPORTS, SalesModule)).toContain(
      PosSettingsModule,
    );
    expect(meta(MODULE_METADATA.IMPORTS, AppModule)).toContain(
      PosSettingsModule,
    );
  });
});
