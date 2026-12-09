/**
 * pos-manager-approval / verify fix L8 (fail closed) — SalesService resolved
 * from the REAL SalesModule DI graph gets the MANAGER_APPROVAL port wired
 * (PosSettingsModule → ManagerApprovalService). A missing binding must never
 * silently disable the manual price gate.
 *
 * Compiles the module graph only (no app.init, no HTTP); a PostgreSQL URL is
 * needed by the providers' constructors, hence the integration suite.
 */
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { ClsModule } from 'nestjs-cls';
import { MANAGER_APPROVAL } from '../pos-settings/application/manager-approval.port';
import { ManagerApprovalService } from '../pos-settings/application/manager-approval.service';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import { SalesModule } from './sales.module';
import { SalesService } from './sales.service';
import { SaleCreditService } from './credit/sale-credit.service';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;

d('SalesModule DI graph — manager approval port (L8)', () => {
  let moduleRef: TestingModule | undefined;

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('resolves SalesService with the MANAGER_APPROVAL port bound to ManagerApprovalService', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
              JWT_SECRET: 'sales-module-di-secret-of-some-length',
              JWT_REFRESH_SECRET: 'sales-module-di-refresh-secret',
              SPACES_BUCKET: 'unused',
              SPACES_ENDPOINT: 'https://unused.invalid',
              SPACES_REGION: 'unused',
              SPACES_ACCESS_KEY_ID: 'unused',
              SPACES_SECRET_ACCESS_KEY: 'unused',
              SPACES_PUBLIC_BASE_URL: 'https://unused.invalid',
              SPACES_UPLOAD_MAX_MB: '5',
            }),
          ],
        }),
        EventEmitterModule.forRoot(),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
        SalesModule,
      ],
    }).compile();

    const sales = moduleRef.get(SalesService);
    const port: unknown = moduleRef.get(MANAGER_APPROVAL, { strict: false });
    expect(port).toBeInstanceOf(ManagerApprovalService);
    // SAFETY: reads the private constructor field to prove the injection.
    expect(
      (sales as unknown as { managerApproval?: unknown }).managerApproval,
    ).toBe(port);
    // customer-credit / T1 (S4) — the optional credit collaborator must be
    // wired in the real graph, or the charge credit check silently disappears.
    expect(
      (sales as unknown as { saleCredit?: unknown }).saleCredit,
    ).toBeInstanceOf(SaleCreditService);
  });
});
