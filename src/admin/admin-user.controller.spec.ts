import { createMongoAbility } from '@casl/ability';
import { AdminUserController } from './admin-user.controller';
import { AdminUserService } from './admin-user.service';
import type { AppAbility } from '../auth/authorization/domain/permission';

it('passes the actual pre-mutation guard ability and trusted request actor', () => {
  const service = { update: jest.fn().mockReturnValue({ id: 'target' }) };
  const controller = new AdminUserController(
    service as unknown as AdminUserService,
  );
  const request = {
    user: {
      userId: 'actor',
      email: 'actor@example.com',
      tenantId: 'tenant',
      tenantSlug: 'tenant',
      isSuperAdmin: false,
    },
    ability: createMongoAbility<AppAbility>([
      { action: 'update', subject: 'User' },
    ]),
  };
  const dto = { name: 'Name' };
  const result = controller.update('target', dto, request);
  expect(result).toEqual({ id: 'target' });
  expect(service.update).toHaveBeenCalledWith(
    'target',
    dto,
    request.user,
    request.ability,
  );
});

it('D-2 — DELETE passes the trusted actor and ability to deactivate', async () => {
  const service = { deactivate: jest.fn().mockResolvedValue(undefined) };
  const controller = new AdminUserController(
    service as unknown as AdminUserService,
  );
  const request = {
    user: {
      userId: 'actor',
      email: 'actor@example.com',
      tenantId: 'tenant',
      tenantSlug: 'tenant',
      isSuperAdmin: false,
    },
    ability: createMongoAbility<AppAbility>([
      { action: 'delete', subject: 'User' },
    ]),
  };
  await controller.remove('target', request);
  expect(service.deactivate).toHaveBeenCalledWith(
    'target',
    request.user,
    request.ability,
  );
});

/**
 * move-user-customer / T5 (S8; doc 80 §5.1) — GET /admin/users/create-options
 * has the same guard as POST /admin/users (create:User) and is declared
 * before GET /:id so the literal path is never parsed as an id.
 */
describe('GET /admin/users/create-options', () => {
  const proto = AdminUserController.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;

  it('asks create:User, like POST /admin/users', () => {
    expect(
      Reflect.getMetadata('required_permissions', proto.createOptions),
    ).toEqual([['create', 'User']]);
    expect(Reflect.getMetadata('required_permissions', proto.create)).toEqual([
      ['create', 'User'],
    ]);
    expect(Reflect.getMetadata('path', proto.createOptions)).toBe(
      'create-options',
    );
  });

  it('is declared before GET /:id', () => {
    const names = Object.getOwnPropertyNames(AdminUserController.prototype);
    expect(names.indexOf('createOptions')).toBeGreaterThan(-1);
    expect(names.indexOf('createOptions')).toBeLessThan(
      names.indexOf('findOne'),
    );
  });

  it('delegates to the service', async () => {
    const options = { branches: [] };
    const service = { createOptions: jest.fn().mockResolvedValue(options) };
    const controller = new AdminUserController(
      service as unknown as AdminUserService,
    );
    await expect(controller.createOptions()).resolves.toBe(options);
  });
});
