import type { AppAbility } from '../auth/authorization/domain/permission';
import { AdminRoleService } from './admin-role.service';

describe('AdminRoleService', () => {
  it('findOne should use tenant-scoped prisma client for role detail', async () => {
    const prisma = {
      role: {
        findMany: jest.fn(),
        findUnique: jest.fn().mockResolvedValue({
          id: 'role-1',
          name: 'Manager',
          description: null,
          isSystem: false,
          tenantId: 'tenant-1',
          createdAt: new Date(),
          updatedAt: new Date(),
          permissions: [],
        }),
        create: jest.fn(),
      },
    } as any;

    const service = new AdminRoleService(
      { findById: jest.fn() } as any,
      {} as any,
      { getClient: jest.fn().mockReturnValue(prisma) } as any,
      {
        get: jest
          .fn()
          .mockReturnValue({ tenantId: 'tenant-1', isSuperAdmin: false }),
      } as any,
    );

    await service.findOne('role-1');

    expect(prisma.role.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'role-1' } }),
    );
  });

  it('findAll should filter roles by current tenant', async () => {
    const prisma = {
      role: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        create: jest.fn(),
      },
    } as any;

    const service = new AdminRoleService(
      {} as any,
      {} as any,
      { getClient: jest.fn().mockReturnValue(prisma) } as any,
      {
        get: jest
          .fn()
          .mockReturnValue({ tenantId: 'tenant-1', isSuperAdmin: false }),
      } as any,
    );

    await service.findAll();

    expect(prisma.role.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: 'tenant-1' } }),
    );
  });

  it('create should assign tenantId from CLS context', async () => {
    const prisma = {
      role: {
        findMany: jest.fn(),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'role-1',
          name: 'Manager',
          description: null,
          isSystem: false,
          createdAt: new Date(),
          updatedAt: new Date(),
          permissions: [],
        }),
      },
    } as any;

    const service = new AdminRoleService(
      {} as any,
      {} as any,
      { getClient: jest.fn().mockReturnValue(prisma) } as any,
      {
        get: jest
          .fn()
          .mockReturnValue({ tenantId: 'tenant-1', isSuperAdmin: false }),
      } as any,
    );

    await service.create({ name: 'Manager' });

    expect(prisma.role.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tenantId: 'tenant-1' }),
      }),
    );
  });
});

describe('AdminRoleService — tenant scope and rank (re-verification #3)', () => {
  type Grant = { subject: string; action: string };
  const k = (g: Grant) => `${g.action}:${g.subject}`;

  function setup(opts: {
    roleTenantId?: string | null;
    rolePerms?: Grant[];
    isSuperAdmin?: boolean;
    actorHolds?: Grant[];
    duplicateName?: boolean;
    isSystem?: boolean;
    holders?: Array<{ userId: string; grants: Grant[] }>;
  }) {
    const row = {
      id: 'role-1',
      name: 'Cajero',
      description: null,
      isSystem: opts.isSystem ?? false,
      tenantId:
        opts.roleTenantId === undefined ? 'tenant-1' : opts.roleTenantId,
      createdAt: new Date(),
      updatedAt: new Date(),
      permissions: (opts.rolePerms ?? []).map((p) => ({
        permission: { id: `${p.action}:${p.subject}`, ...p, description: null },
      })),
    };
    const client = {
      role: {
        findUnique: jest.fn().mockResolvedValue(row),
        findFirst: jest
          .fn()
          .mockResolvedValue(opts.duplicateName ? { id: 'role-2' } : null),
      },
      tenantMembership: {
        findMany: jest
          .fn()
          .mockResolvedValue(
            (opts.holders ?? []).map((h) => ({ userId: h.userId })),
          ),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      rolePermission: {
        findMany: jest.fn(
          ({
            where,
          }: {
            where: {
              role: { tenantMemberships: { some: { userId: string } } };
            };
          }) => {
            const uid = where.role.tenantMemberships.some.userId;
            const grants =
              uid === 'actor'
                ? (opts.actorHolds ?? [])
                : (opts.holders?.find((h) => h.userId === uid)?.grants ?? []);
            return Promise.resolve(
              grants.map((permission) => ({ permission })),
            );
          },
        ),
      },
    };
    const roleRepo = {
      findById: jest.fn().mockResolvedValue({
        ...row,
        permissions: [],
      }),
      save: jest.fn((r: unknown) => Promise.resolve({ toResponse: () => r })),
      assignPermissions: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      findByName: jest.fn().mockResolvedValue(null),
    };
    const permissionRepo = {
      findByIds: jest.fn((ids: string[]) =>
        Promise.resolve(
          ids.map((id) => ({
            id,
            subject: id.split(':')[1],
            action: id.split(':')[0],
            description: null,
          })),
        ),
      ),
    };
    const held = new Set((opts.actorHolds ?? []).map(k));
    const ability = {
      can: (action: string, subject: string) =>
        held.has(`${action}:${subject}`),
    } as unknown as AppAbility;
    type Deps = ConstructorParameters<typeof AdminRoleService>;
    const service = new AdminRoleService(
      roleRepo as unknown as Deps[0],
      permissionRepo as unknown as Deps[1],
      {
        getClient: jest.fn().mockReturnValue(client),
      } as unknown as Deps[2],
      {
        get: jest.fn().mockReturnValue({
          userId: 'actor',
          tenantId: 'tenant-1',
          isSuperAdmin: opts.isSuperAdmin ?? false,
        }),
      } as unknown as Deps[3],
    );
    return { service, roleRepo, ability, client };
  }

  it.each([
    ['another tenant', 'tenant-2'],
    ['the global scope', null],
  ])('findOne of a role in %s is 404 for a tenant actor', async (_l, t) => {
    const { service } = setup({ roleTenantId: t });
    await expect(service.findOne('role-1')).rejects.toThrow(
      'Role with id "role-1" not found',
    );
  });

  it('a super admin can read a global role', async () => {
    const { service } = setup({ roleTenantId: null, isSuperAdmin: true });
    await expect(service.findOne('role-1')).resolves.toMatchObject({
      id: 'role-1',
    });
  });

  it.each(['update', 'assignPermissions', 'delete'] as const)(
    '%s on another tenant role is 404 without writes',
    async (op) => {
      const { service, roleRepo, ability } = setup({
        roleTenantId: 'tenant-2',
      });
      const call =
        op === 'update'
          ? service.update('role-1', { name: 'X' }, ability)
          : op === 'assignPermissions'
            ? service.assignPermissions(
                'role-1',
                { permissionIds: [] },
                ability,
              )
            : service.delete('role-1', ability);
      await expect(call).rejects.toThrow('Role with id "role-1" not found');
      expect(roleRepo.save).not.toHaveBeenCalled();
      expect(roleRepo.assignPermissions).not.toHaveBeenCalled();
      expect(roleRepo.delete).not.toHaveBeenCalled();
    },
  );

  it('assignPermissions refuses granting a permission the actor lacks (403 INSUFFICIENT_RANK)', async () => {
    const { service, roleRepo, ability } = setup({
      actorHolds: [{ subject: 'Sale', action: 'read' }],
    });
    await expect(
      service.assignPermissions(
        'role-1',
        { permissionIds: ['read:Sale', 'update:Role'] },
        ability,
      ),
    ).rejects.toMatchObject({ status: 403, message: 'INSUFFICIENT_RANK' });
    expect(roleRepo.assignPermissions).not.toHaveBeenCalled();
  });

  it('assignPermissions refuses editing a role that holds permissions the actor lacks', async () => {
    const { service, roleRepo, ability } = setup({
      rolePerms: [{ subject: 'Role', action: 'update' }],
      actorHolds: [{ subject: 'Sale', action: 'read' }],
    });
    await expect(
      service.assignPermissions(
        'role-1',
        { permissionIds: ['read:Sale'] },
        ability,
      ),
    ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
    expect(roleRepo.assignPermissions).not.toHaveBeenCalled();
  });

  it('assignPermissions within the actor permissions succeeds', async () => {
    const { service, roleRepo, ability } = setup({
      actorHolds: [{ subject: 'Sale', action: 'read' }],
    });
    await service.assignPermissions(
      'role-1',
      { permissionIds: ['read:Sale'] },
      ability,
    );
    expect(roleRepo.assignPermissions).toHaveBeenCalledWith('role-1', [
      'read:Sale',
    ]);
  });

  it('update checks name uniqueness inside the role tenant only', async () => {
    const { service, client, ability } = setup({ duplicateName: true });
    await expect(
      service.update('role-1', { name: 'Gerente' }, ability),
    ).rejects.toMatchObject({ code: 'ENTITY_ALREADY_EXISTS' });
    expect(client.role.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: 'tenant-1', name: 'Gerente', NOT: { id: 'role-1' } },
      }),
    );
  });

  it('system roles stay protected from deletion', async () => {
    const { service, roleRepo, ability } = setup({ isSystem: true });
    await expect(service.delete('role-1', ability)).rejects.toBeDefined();
    expect(roleRepo.delete).not.toHaveBeenCalled();
  });

  describe('demote-then-takeover through the role editor (L9 #1)', () => {
    const manager: Grant[] = [
      { subject: 'Sale', action: 'read' },
      { subject: 'Role', action: 'update' },
    ];
    const peerHolder = { userId: 'peer', grants: manager };
    const cashierHolder = {
      userId: 'cashier',
      grants: [{ subject: 'Sale', action: 'read' }],
    };

    it('removing a permission from a role held by a peer is 403 INSUFFICIENT_RANK', async () => {
      const { service, roleRepo, ability } = setup({
        rolePerms: [{ subject: 'Sale', action: 'read' }],
        actorHolds: manager,
        holders: [peerHolder],
      });
      await expect(
        service.assignPermissions('role-1', { permissionIds: [] }, ability),
      ).rejects.toMatchObject({ status: 403, message: 'INSUFFICIENT_RANK' });
      expect(roleRepo.assignPermissions).not.toHaveBeenCalled();
    });

    it('deleting a role held by a peer is 403 INSUFFICIENT_RANK', async () => {
      const { service, roleRepo, ability } = setup({
        actorHolds: manager,
        holders: [peerHolder],
      });
      await expect(service.delete('role-1', ability)).rejects.toMatchObject({
        message: 'INSUFFICIENT_RANK',
      });
      expect(roleRepo.delete).not.toHaveBeenCalled();
    });

    it('renaming a role held by a peer is 403 INSUFFICIENT_RANK', async () => {
      const { service, roleRepo, ability } = setup({
        actorHolds: manager,
        holders: [peerHolder],
      });
      await expect(
        service.update('role-1', { name: 'Otro' }, ability),
      ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
      expect(roleRepo.save).not.toHaveBeenCalled();
    });

    it('adding a permission the actor holds to a role held by a peer stays allowed', async () => {
      const { service, roleRepo, ability } = setup({
        rolePerms: [{ subject: 'Sale', action: 'read' }],
        actorHolds: manager,
        holders: [peerHolder],
      });
      await service.assignPermissions(
        'role-1',
        { permissionIds: ['read:Sale', 'update:Role'] },
        ability,
      );
      expect(roleRepo.assignPermissions).toHaveBeenCalled();
    });

    it('removing from / deleting a role held only by outranked users is allowed', async () => {
      const { service, roleRepo, ability } = setup({
        rolePerms: [{ subject: 'Sale', action: 'read' }],
        actorHolds: manager,
        holders: [cashierHolder],
      });
      await service.assignPermissions('role-1', { permissionIds: [] }, ability);
      await service.delete('role-1', ability);
      expect(roleRepo.assignPermissions).toHaveBeenCalled();
      expect(roleRepo.delete).toHaveBeenCalled();
    });
  });
});
