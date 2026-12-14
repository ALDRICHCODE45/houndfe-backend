/* eslint-disable @typescript-eslint/unbound-method -- handler references read decorator metadata only. */
/**
 * pos-manager-approval / T1 (S1, S3) — HTTP adapters.
 *
 *   GET /tenants/:tenantId/pos-settings      read:PosSettings
 *   PUT /tenants/:tenantId/pos-settings      update:PosSettings
 *   GET /pos-settings/approval-pin           validate:PriceOverride
 *   PUT /pos-settings/approval-pin           validate:PriceOverride
 *
 * Tenant path scope mirrors catalog-settings: a JWT/path mismatch is a
 * non-oracle 404 before any service call unless the ability has manage:all.
 */
import { NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA, HEADERS_METADATA } from '@nestjs/common/constants';
import { ANY_PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-any-permission.decorator';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import type { ApprovalPinService } from '../application/approval-pin.service';
import type { PosSettingsService } from '../application/pos-settings.service';
import { ApprovalPinController } from './approval-pin.controller';
import { PosSettingsController } from './pos-settings.controller';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const user = (tenantId: string): AuthenticatedUser => ({
  userId: 'u1',
  email: 'u1@x.invalid',
  tenantId,
  tenantSlug: 'centro',
  isSuperAdmin: false,
});
const ability = (manageAll: boolean) => ({
  ability: { can: () => manageAll },
});

describe('PosSettingsController (S1)', () => {
  const service = {
    get: jest.fn().mockResolvedValue({ manualPriceManagerApprovalPercent: 5 }),
    put: jest.fn().mockResolvedValue({ manualPriceManagerApprovalPercent: 7 }),
  };
  const controller = new PosSettingsController(
    service as unknown as PosSettingsService,
  );
  beforeEach(() => jest.clearAllMocks());

  it('is guarded by JWT, tenant context and permissions', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, PosSettingsController)).toEqual(
      [JwtAuthGuard, TenantContextGuard, PermissionsGuard],
    );
  });

  it('requires read:PosSettings on GET and update:PosSettings on PUT', () => {
    const proto = PosSettingsController.prototype;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.get)).toEqual([
      ['read', 'PosSettings'],
    ]);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.put)).toEqual([
      ['update', 'PosSettings'],
    ]);
    expect(Reflect.getMetadata(HEADERS_METADATA, proto.put)).toEqual([
      { name: 'Cache-Control', value: 'no-store' },
    ]);
  });

  it('reads and writes the own tenant', async () => {
    await expect(
      controller.get(T1, user(T1), ability(false) as never),
    ).resolves.toEqual({ manualPriceManagerApprovalPercent: 5 });
    expect(service.get).toHaveBeenCalledWith(T1);
    await controller.put(
      T1,
      { manualPriceManagerApprovalPercent: 7 },
      user(T1),
      ability(false) as never,
    );
    expect(service.put).toHaveBeenCalledWith(T1, 'u1', {
      manualPriceManagerApprovalPercent: 7,
    });
  });

  it('move-sale L23: passes saleMoveClosedTillCorrectionMaxDays through (null too); omitted stays omitted', async () => {
    await controller.put(
      T1,
      {
        manualPriceManagerApprovalPercent: 7,
        saleMoveClosedTillCorrectionMaxDays: null,
      },
      user(T1),
      ability(false) as never,
    );
    expect(service.put).toHaveBeenLastCalledWith(T1, 'u1', {
      manualPriceManagerApprovalPercent: 7,
      saleMoveClosedTillCorrectionMaxDays: null,
    });
    await controller.put(
      T1,
      { manualPriceManagerApprovalPercent: 7 },
      user(T1),
      ability(false) as never,
    );
    expect(service.put).toHaveBeenLastCalledWith(T1, 'u1', {
      manualPriceManagerApprovalPercent: 7,
    });
  });

  it('answers a foreign tenant path with 404 before the service', () => {
    expect(() => controller.get(T2, user(T1), ability(false) as never)).toThrow(
      NotFoundException,
    );
    expect(() =>
      controller.put(
        T2,
        { manualPriceManagerApprovalPercent: 7 },
        user(T1),
        ability(false) as never,
      ),
    ).toThrow(NotFoundException);
    expect(service.get).not.toHaveBeenCalled();
    expect(service.put).not.toHaveBeenCalled();
  });

  it('lets manage:all cross tenants', async () => {
    await controller.get(T2, user(T1), ability(true) as never);
    expect(service.get).toHaveBeenCalledWith(T2);
  });
});

describe('ApprovalPinController (S3)', () => {
  const pins = {
    status: jest
      .fn()
      .mockResolvedValue({ hasPin: true, lockedUntil: null, updatedAt: null }),
    setPin: jest
      .fn()
      .mockResolvedValue({ hasPin: true, lockedUntil: null, updatedAt: null }),
  };
  const controller = new ApprovalPinController(
    pins as unknown as ApprovalPinService,
  );

  // reserved-stock / T2 (S6) — any approver permission opens the PIN routes
  // (customer-credit / T1 adds approve:CreditLimitOverride).
  it('requires validate:PriceOverride, approve:ReservedStockOverride or approve:CreditLimitOverride on both routes, no-store on PUT', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ApprovalPinController)).toEqual(
      [JwtAuthGuard, TenantContextGuard, PermissionsGuard],
    );
    const proto = ApprovalPinController.prototype;
    for (const handler of [proto.status, proto.setPin]) {
      expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(ANY_PERMISSIONS_KEY, handler)).toEqual([
        ['validate', 'PriceOverride'],
        ['approve', 'ReservedStockOverride'],
        ['approve', 'CreditLimitOverride'],
      ]);
    }
    expect(Reflect.getMetadata(HEADERS_METADATA, proto.setPin)).toEqual([
      { name: 'Cache-Control', value: 'no-store' },
    ]);
  });

  it('works on the caller only (self-service)', async () => {
    await controller.status(user(T1));
    expect(pins.status).toHaveBeenCalledWith('u1');
    await controller.setPin(
      { currentPassword: 'secret-pass', pin: '1234' },
      user(T1),
    );
    expect(pins.setPin).toHaveBeenCalledWith('u1', 'secret-pass', '1234');
  });
});
