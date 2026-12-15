import { Prisma } from '@prisma/client';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { TenantsMembershipService } from './tenants-membership.service';

describe('TenantsMembershipService', () => {
  const tenantId = 'tenant-b';
  const userId = 'user-1';

  const createService = (options?: {
    isSuperAdmin?: boolean;
    memberships?: Array<{ id: string }>;
    can?: boolean | ((action: string, subject: string) => boolean);
    elsewhere?: boolean;
    /** doc 80 §7.2 — the editor's `update:TenantMembership` in that branch. */
    elsewhereCan?: boolean;
    actorGrants?: Array<{ subject: string; action: string }>;
    targetGrants?: Array<{ subject: string; action: string }>;
    roleGrants?: Array<{ subject: string; action: string }>;
    targetMemberships?: number;
  }) => {
    const membershipRepo = {
      findByUserAndTenant: jest
        .fn()
        .mockResolvedValue(options?.memberships ?? [{ id: 'm-1' }]),
      create: jest.fn().mockResolvedValue({ id: 'created-membership' }),
      findByTenant: jest
        .fn()
        .mockResolvedValue([{ id: 'membership-1', userId: 'u-2' }]),
      update: jest.fn().mockResolvedValue({ id: 'membership-1' }),
      delete: jest.fn().mockResolvedValue(undefined),
    };

    const cls = {
      get: jest.fn().mockReturnValue({
        userId,
        isSuperAdmin: options?.isSuperAdmin ?? false,
      }),
    } as any;

    const canOpt = options?.can ?? true;
    const ability = {
      can: jest.fn(typeof canOpt === 'function' ? canOpt : () => canOpt),
    };
    let roleTenantId = tenantId;
    const roleTenant = () => roleTenantId;
    const setRoleTenant = (id: string) => {
      roleTenantId = id;
    };
    const rank = (grants: Array<{ subject: string; action: string }>) =>
      Promise.resolve(grants.map((permission) => ({ permission })));
    const prisma = {
      $queryRaw: jest
        .fn<Promise<unknown[]>, [Prisma.Sql]>()
        .mockResolvedValue([]),
      $transaction: jest.fn(),
      role: {
        findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
          Promise.resolve(
            where.id.in.map((id) => ({ id, tenantId: roleTenant() })),
          ),
        ),
      },
      tenantMembership: {
        findFirst: jest
          .fn()
          .mockResolvedValue(options?.elsewhere ? { id: 'other' } : null),
        // ACCOUNT_UNASSIGNED counts every tenant; D6 409 counts this tenant.
        count: jest.fn(({ where }: { where: { tenantId?: string } }) =>
          Promise.resolve(
            where.tenantId ? 0 : (options?.targetMemberships ?? 1),
          ),
        ),
        // doc 80 §7.2 — the target's OTHER branches (`tenantId: { not }`).
        findMany: jest.fn(({ where }: { where: { tenantId?: unknown } }) =>
          Promise.resolve(
            typeof where.tenantId === 'object'
              ? options?.elsewhere
                ? [{ tenantId: 'tenant-other' }]
                : []
              : [
                  {
                    id: 'membership-1',
                    userId: 'u-2',
                    tenantId,
                    roleId: 'r-old',
                    createdAt: new Date(0),
                    role: { id: 'r-old', name: 'Old' },
                  },
                ],
          ),
        ),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ id: 'membership-1' }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      rolePermission: {
        findMany: jest.fn(
          ({
            where,
          }: {
            where: {
              roleId?: unknown;
              role?: { tenantMemberships: { some: { userId: string } } };
            };
          }) =>
            rank(
              where.roleId
                ? (options?.roleGrants ?? [])
                : where.role?.tenantMemberships.some.userId === userId
                  ? (options?.actorGrants ?? [
                      { subject: 'TenantMembership', action: 'update' },
                    ])
                  : (options?.targetGrants ?? []),
            ),
        ),
      },
    };
    prisma.$transaction.mockImplementation(
      (work: (tx: typeof prisma) => Promise<unknown>) => work(prisma),
    );

    const caslAbilityFactory = {
      createForUser: jest.fn(
        (_user: string, context: { tenantId: string | null }) =>
          Promise.resolve(
            context.tenantId === 'tenant-other'
              ? { can: () => options?.elsewhereCan ?? false }
              : ability,
          ),
      ),
    } as any;

    const findMany = jest.fn().mockResolvedValue([]);
    const userFindMany = jest.fn().mockResolvedValue([]);
    const userCount = jest.fn().mockResolvedValue(0);
    const tenantPrisma = {
      getClient: jest.fn().mockReturnValue({
        tenantMembership: {
          findMany,
        },
        user: {
          findMany: userFindMany,
          count: userCount,
        },
      }),
    } as unknown as TenantPrismaService;

    const service = new TenantsMembershipService(
      membershipRepo as never,
      cls,
      caslAbilityFactory,
      tenantPrisma,
      prisma as never,
    );

    return {
      service,
      membershipRepo,
      caslAbilityFactory,
      ability,
      tenantPrisma,
      findMany,
      userFindMany,
      userCount,
      prisma,
      setRoleTenant,
    };
  };

  it('bypasses CASL checks for super-admin across all public methods', async () => {
    const { service, caslAbilityFactory, membershipRepo } = createService({
      isSuperAdmin: true,
    });

    await service.create(tenantId, { userId: 'u-2', roleId: 'r-2' });
    await service.findByTenant(tenantId);
    await service.update(tenantId, 'membership-1', { roleId: 'r-3' });
    await service.remove(tenantId, 'membership-1');

    expect(caslAbilityFactory.createForUser).not.toHaveBeenCalled();
    expect(membershipRepo.findByUserAndTenant).not.toHaveBeenCalled();
  });

  it('throws TENANT_ACCESS_DENIED when user has no membership in target tenant', async () => {
    const { service, membershipRepo, caslAbilityFactory } = createService({
      memberships: [],
    });

    await expect(
      service.create(tenantId, { userId: 'u-2', roleId: 'r-2' }),
    ).rejects.toThrow(new ForbiddenException('TENANT_ACCESS_DENIED'));

    expect(membershipRepo.create).not.toHaveBeenCalled();
    expect(caslAbilityFactory.createForUser).not.toHaveBeenCalled();
  });

  it('blocks cross-tenant escalation when ability denies action', async () => {
    const { service, membershipRepo } = createService({ can: false });

    await expect(
      service.create(tenantId, { userId: 'u-2', roleId: 'r-2' }),
    ).rejects.toThrow(
      new ForbiddenException('INSUFFICIENT_PERMISSIONS_IN_TARGET_TENANT'),
    );

    expect(membershipRepo.create).not.toHaveBeenCalled();
  });

  it('allows operation when user has required target-tenant permission', async () => {
    const { service, prisma } = createService({ can: true });

    await service.create(tenantId, { userId: 'u-2', roleId: 'r-2' });

    expect(prisma.tenantMembership.createMany).toHaveBeenCalledWith({
      data: [{ userId: 'u-2', roleId: 'r-2', tenantId }],
    });
  });

  it("maps create() to ability.can('create', 'TenantMembership')", async () => {
    const { service, ability } = createService({ can: true });
    await service.create(tenantId, { userId: 'u-2', roleId: 'r-2' });
    expect(ability.can).toHaveBeenCalledWith('create', 'TenantMembership');
  });

  it("maps findByTenant() to ability.can('read', 'TenantMembership')", async () => {
    const { service, ability } = createService({ can: true });
    await service.findByTenant(tenantId);
    expect(ability.can).toHaveBeenCalledWith('read', 'TenantMembership');
  });

  it("maps update() to ability.can('update', 'TenantMembership')", async () => {
    const { service, ability } = createService({ can: true });
    await service.update(tenantId, 'membership-1', { roleId: 'r-2' });
    expect(ability.can).toHaveBeenCalledWith('update', 'TenantMembership');
  });

  it("maps remove() to ability.can('delete', 'TenantMembership')", async () => {
    const { service, ability } = createService({ can: true });
    await service.remove(tenantId, 'membership-1');
    expect(ability.can).toHaveBeenCalledWith('delete', 'TenantMembership');
  });

  it("findByTenantDetailed() calls assert gate with ('read', 'TenantMembership')", async () => {
    const { service, ability } = createService({ can: true });

    await service.findByTenantDetailed(tenantId);

    expect(ability.can).toHaveBeenCalledWith('read', 'TenantMembership');
  });

  it('findByTenantDetailed() uses include(user, role) and orderBy createdAt desc', async () => {
    const { service, findMany } = createService({ can: true });

    await service.findByTenantDetailed(tenantId);

    expect(findMany).toHaveBeenCalledWith({
      where: { tenantId },
      include: {
        user: {
          select: { id: true, email: true, name: true, isActive: true },
        },
        role: {
          select: { id: true, name: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  });

  it("findEligibleUsers() checks tenant permission with ('create', 'TenantMembership')", async () => {
    const { service, ability } = createService({ can: true });

    await service.findEligibleUsers(tenantId, {});

    expect(ability.can).toHaveBeenCalledWith('create', 'TenantMembership');
  });

  it('findEligibleUsers() throws SEARCH_QUERY_TOO_SHORT for 1-char search', async () => {
    const { service } = createService({ can: true });

    await expect(
      service.findEligibleUsers(tenantId, { search: 'j' }),
    ).rejects.toThrow(new BadRequestException('SEARCH_QUERY_TOO_SHORT'));
  });

  it('findEligibleUsers() does not apply search filter when search is undefined', async () => {
    const { service, userFindMany } = createService({
      can: true,
      isSuperAdmin: true,
    });

    await service.findEligibleUsers(tenantId, {});

    expect(userFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          isActive: true,
          tenantMemberships: { none: { tenantId } },
        },
      }),
    );
  });

  it('findEligibleUsers() applies OR filter for 2+ char search', async () => {
    const { service, userFindMany } = createService({
      can: true,
      isSuperAdmin: true,
    });

    await service.findEligibleUsers(tenantId, { search: 'ju' });

    expect(userFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          isActive: true,
          tenantMemberships: { none: { tenantId } },
          OR: [
            { email: { contains: 'ju', mode: 'insensitive' } },
            { name: { contains: 'ju', mode: 'insensitive' } },
          ],
        },
      }),
    );
  });

  it('findEligibleUsers() defaults to active users only', async () => {
    const { service, userFindMany } = createService({
      can: true,
      isSuperAdmin: true,
    });

    await service.findEligibleUsers(tenantId, {});

    expect(userFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ isActive: true }),
      }),
    );
  });

  it('findEligibleUsers() removes isActive filter when includeInactive=true', async () => {
    const { service, userFindMany } = createService({
      can: true,
      isSuperAdmin: true,
    });

    await service.findEligibleUsers(tenantId, { includeInactive: true });

    const whereArg = userFindMany.mock.calls[0][0].where;
    expect(whereArg).not.toHaveProperty('isActive');
  });

  it('findEligibleUsers() paginates with skip/take from page and limit', async () => {
    const { service, userFindMany } = createService({
      can: true,
      isSuperAdmin: true,
    });

    await service.findEligibleUsers(tenantId, { page: 2, limit: 10 });

    expect(userFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 10, take: 10 }),
    );
  });

  it('findEligibleUsers() returns pagination meta with totalPages ceil', async () => {
    const { service, userCount } = createService({
      can: true,
      isSuperAdmin: true,
    });
    userCount.mockResolvedValue(21);

    const result = await service.findEligibleUsers(tenantId, {
      page: 2,
      limit: 10,
    });

    expect(result.meta).toEqual({
      total: 21,
      page: 2,
      limit: 10,
      totalPages: 3,
    });
  });

  it('findEligibleUsers() returns empty shape when no results', async () => {
    const { service, userFindMany, userCount } = createService({
      can: true,
      isSuperAdmin: true,
    });
    userFindMany.mockResolvedValue([]);
    userCount.mockResolvedValue(0);

    const result = await service.findEligibleUsers(tenantId, {});

    expect(result).toEqual({
      data: [],
      meta: { total: 0, page: 1, limit: 20, totalPages: 0 },
    });
  });

  describe('escalation and takeover guards', () => {
    const lacksRoleUpdate = (action: string, subject: string) =>
      !(action === 'update' && subject === 'Role');

    it('create: a role with permissions the actor lacks is 403 INSUFFICIENT_RANK', async () => {
      const { service, prisma } = createService({
        can: lacksRoleUpdate,
        roleGrants: [{ subject: 'Role', action: 'update' }],
      });
      await expect(
        service.create(tenantId, { userId: 'u-2', roleId: 'r-strong' }),
      ).rejects.toMatchObject({ status: 403, message: 'INSUFFICIENT_RANK' });
      expect(prisma.tenantMembership.createMany).not.toHaveBeenCalled();
    });

    it('update: assigning a stronger role is 403 INSUFFICIENT_RANK', async () => {
      const { service, prisma } = createService({
        can: lacksRoleUpdate,
        roleGrants: [{ subject: 'Role', action: 'update' }],
      });
      await expect(
        service.update(tenantId, 'membership-1', { roleId: 'r-strong' }),
      ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
      expect(prisma.tenantMembership.update).not.toHaveBeenCalled();
      expect(prisma.tenantMembership.createMany).not.toHaveBeenCalled();
    });

    it.each(['update', 'remove'] as const)(
      'demote-then-takeover: %s on a peer (same permissions) is 403 INSUFFICIENT_RANK',
      async (op) => {
        const peer = [{ subject: 'TenantMembership', action: 'update' }];
        const { service, membershipRepo } = createService({
          actorGrants: peer,
          targetGrants: peer,
        });
        const call =
          op === 'update'
            ? service.update(tenantId, 'membership-1', { roleId: 'r-2' })
            : service.remove(tenantId, 'membership-1');
        await expect(call).rejects.toMatchObject({
          message: 'INSUFFICIENT_RANK',
        });
        expect(membershipRepo.update).not.toHaveBeenCalled();
        expect(membershipRepo.delete).not.toHaveBeenCalled();
      },
    );

    it.each(['update', 'remove'] as const)(
      '%s on a person who also works in another sucursal is 403 ACCOUNT_MANAGED_ELSEWHERE',
      async (op) => {
        const { service } = createService({ elsewhere: true });
        const call =
          op === 'update'
            ? service.update(tenantId, 'membership-1', { roleId: 'r-2' })
            : service.remove(tenantId, 'membership-1');
        await expect(call).rejects.toMatchObject({
          message: 'ACCOUNT_MANAGED_ELSEWHERE',
        });
      },
    );

    it.each(['update', 'remove'] as const)(
      'doc 80 §7.2 — %s is allowed when the editor also has update:TenantMembership in that other sucursal',
      async (op) => {
        const { service, prisma } = createService({
          elsewhere: true,
          elsewhereCan: true,
        });
        const call =
          op === 'update'
            ? service.update(tenantId, 'membership-1', { roleId: 'r-2' })
            : service.remove(tenantId, 'membership-1');
        await expect(call).resolves.not.toThrow();
        if (op === 'remove')
          expect(prisma.tenantMembership.deleteMany).toHaveBeenCalled();
      },
    );

    it('doc 80 §7.2 — the relaxed rule keeps INSUFFICIENT_RANK for a peer', async () => {
      const peer = [{ subject: 'TenantMembership', action: 'update' }];
      const { service } = createService({
        elsewhere: true,
        elsewhereCan: true,
        actorGrants: peer,
        targetGrants: peer,
      });
      await expect(
        service.update(tenantId, 'membership-1', { roleId: 'r-2' }),
      ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
    });
  });

  describe('L9 — orphan accounts, enumeration and lock', () => {
    it('create: attaching an account with NO memberships is 403 ACCOUNT_UNASSIGNED', async () => {
      const { service, prisma } = createService({
        targetMemberships: 0,
      });
      await expect(
        service.create(tenantId, { userId: 'u-orphan', roleId: 'r-2' }),
      ).rejects.toMatchObject({ status: 403, message: 'ACCOUNT_UNASSIGNED' });
      expect(prisma.tenantMembership.createMany).not.toHaveBeenCalled();
    });

    it('create: a super admin may attach an unassigned account', async () => {
      const { service, prisma } = createService({
        isSuperAdmin: true,
        targetMemberships: 0,
      });
      await service.create(tenantId, { userId: 'u-orphan', roleId: 'r-2' });
      expect(prisma.tenantMembership.createMany).toHaveBeenCalled();
    });

    it('eligible users: a tenant admin gets nothing for a partial search', async () => {
      const { service, userFindMany } = createService({});
      await expect(
        service.findEligibleUsers(tenantId, { search: 'ana' }),
      ).resolves.toMatchObject({ data: [], meta: { total: 0 } });
      await expect(
        service.findEligibleUsers(tenantId, {}),
      ).resolves.toMatchObject({ data: [] });
      expect(userFindMany).not.toHaveBeenCalled();
    });

    it('eligible users: a tenant admin finds an exact (case-insensitive) email', async () => {
      const { service, userFindMany } = createService({});
      await service.findEligibleUsers(tenantId, {
        search: ' Ana@Example.com ',
      });
      expect(userFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            email: { equals: 'ana@example.com', mode: 'insensitive' },
          }),
        }),
      );
    });

    it.each(['update', 'remove'] as const)(
      '%s locks the target user row before the rank check and writes in the same transaction',
      async (op) => {
        const { service, prisma, membershipRepo } = createService({});
        if (op === 'update') {
          await service.update(tenantId, 'membership-1', { roleId: 'r-2' });
        } else {
          await service.remove(tenantId, 'membership-1');
        }
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        const sql = prisma.$queryRaw.mock.calls[0][0];
        expect(sql.strings.join('?')).toBe(
          'SELECT "id" FROM "users" WHERE "id" = ? FOR UPDATE',
        );
        expect(sql.values).toEqual(['u-2']);
        // D6: update swaps the role on the same row; remove drops every
        // role row of the member in this tenant.
        if (op === 'update') {
          expect(prisma.tenantMembership.update).toHaveBeenCalledWith({
            where: { id: 'membership-1' },
            data: { roleId: 'r-2' },
          });
        } else {
          expect(prisma.tenantMembership.deleteMany).toHaveBeenCalledWith({
            where: { userId: 'u-2', tenantId },
          });
        }
        expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
          prisma.rolePermission.findMany.mock.invocationCallOrder[0],
        );
        expect(membershipRepo.update).not.toHaveBeenCalled();
        expect(membershipRepo.delete).not.toHaveBeenCalled();
      },
    );

    it('update: a role from another tenant is 400 ROLE_TENANT_MISMATCH', async () => {
      const { service, prisma, setRoleTenant } = createService({});
      setRoleTenant('other');
      await expect(
        service.update(tenantId, 'membership-1', { roleId: 'r-x' }),
      ).rejects.toMatchObject({ status: 400 });
      expect(prisma.tenantMembership.update).not.toHaveBeenCalled();
    });
  });
});
