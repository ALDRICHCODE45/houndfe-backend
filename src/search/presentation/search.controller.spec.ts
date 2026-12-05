import { createMongoAbility } from '@casl/ability';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import type { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import {
  allowedScopes,
  type SearchService,
} from '../application/search.service';
import { SearchController } from './search.controller';

const abilityWith = (subjects: string[]): AppAbility =>
  createMongoAbility(
    subjects.map((subject) => ({ action: 'read', subject })),
  ) as unknown as AppAbility;

describe('SearchController', () => {
  it('runs Jwt → TenantContext → Permissions with NO route permission', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, SearchController)).toEqual([
      JwtAuthGuard,
      TenantContextGuard,
      PermissionsGuard,
    ]);
    const handler = Object.getOwnPropertyDescriptor(
      SearchController.prototype,
      'find',
    )?.value as object;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toBeUndefined();
  });

  it('builds the ability for the caller when the guard did not attach one', async () => {
    const ability = abilityWith(['Product']);
    const createForUser = jest.fn().mockResolvedValue(ability);
    const search = jest.fn().mockResolvedValue({ groups: [], exact: null });
    const controller = new SearchController(
      { search } as unknown as SearchService,
      { createForUser } as unknown as CaslAbilityFactory,
    );
    await controller.find(
      { q: 'x', limit: 3 } as never,
      {
        user: {
          userId: 'u1',
          tenantId: 't1',
          isSuperAdmin: false,
          email: 'a@b.c',
          tenantSlug: 's',
        },
      } as never,
    );
    expect(createForUser).toHaveBeenCalledWith('u1', {
      tenantId: 't1',
      isSuperAdmin: false,
    });
    expect(search).toHaveBeenCalledWith(
      { q: 'x', scopes: undefined, limit: 3 },
      ability,
    );
  });

  it('reuses request.ability when present', async () => {
    const ability = abilityWith([]);
    const createForUser = jest.fn();
    const search = jest.fn().mockResolvedValue({ groups: [], exact: null });
    const controller = new SearchController(
      { search } as unknown as SearchService,
      { createForUser } as unknown as CaslAbilityFactory,
    );
    await controller.find(
      { q: 'x', scopes: ['products'], limit: 5 } as never,
      { ability } as never,
    );
    expect(createForUser).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledWith(
      { q: 'x', scopes: ['products'], limit: 5 },
      ability,
    );
  });
});

describe('allowedScopes (permission gating)', () => {
  it('default = every scope the caller can read, canonical order', () => {
    expect(
      allowedScopes(undefined, abilityWith(['Shipment', 'Product', 'Sale'])),
    ).toEqual(['products', 'sales', 'orders', 'shipments']);
  });

  it('sales and orders share read:Sale; quotations need read:Quotation', () => {
    expect(
      allowedScopes(['orders', 'quotations'], abilityWith(['Sale'])),
    ).toEqual(['orders']);
  });

  it('requested scopes without permission are omitted', () => {
    expect(allowedScopes(['customers'], abilityWith(['Product']))).toEqual([]);
    expect(
      allowedScopes(
        ['customers', 'products'],
        abilityWith(['Customer', 'Product', 'Quotation']),
      ),
    ).toEqual(['products', 'customers']);
  });

  it('manage:all sees every scope', () => {
    const admin = createMongoAbility([
      { action: 'manage', subject: 'all' },
    ]) as unknown as AppAbility;
    expect(allowedScopes(undefined, admin)).toHaveLength(6);
  });
});
