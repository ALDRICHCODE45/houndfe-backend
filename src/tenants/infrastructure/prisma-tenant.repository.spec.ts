/**
 * ADMIN-SISTEMA-02 — a new sucursal is born with the default roles
 * (src/auth/authorization/domain/default-roles.ts), atomically with the
 * tenant row, so it can be staffed right away.
 */
import { ConflictException } from '@nestjs/common';
import { PrismaTenantRepository } from './prisma-tenant.repository';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import {
  DEFAULT_TENANT_ROLES,
  grantKey,
} from '../../auth/authorization/domain/default-roles';
import { PERMISSION_REGISTRY } from '../../auth/authorization/domain/permission';

function setup(opts: { tenantError?: unknown; dropPermission?: string } = {}) {
  const permissions = PERMISSION_REGISTRY.filter(
    (p) => grantKey(p) !== opts.dropPermission,
  ).map((p) => ({
    id: `perm-${grantKey(p)}`,
    subject: p.subject,
    action: p.action,
  }));
  const tx = {
    tenant: {
      create: opts.tenantError
        ? jest.fn().mockRejectedValue(opts.tenantError)
        : jest
            .fn()
            .mockResolvedValue({ id: 't-new', name: 'Nueva', slug: 'nueva' }),
    },
    permission: { findMany: jest.fn().mockResolvedValue(permissions) },
    role: {
      create: jest.fn(({ data }: { data: { name: string } }) =>
        Promise.resolve({ id: `role-${data.name}` }),
      ),
    },
    rolePermission: {
      createMany: jest
        .fn<
          Promise<{ count: number }>,
          [{ data: Array<{ roleId: string; permissionId: string }> }]
        >()
        .mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    $transaction: jest.fn((work: (t: typeof tx) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as PrismaService;
  return { repo: new PrismaTenantRepository(prisma), tx };
}

describe('PrismaTenantRepository.create — default roles (ADMIN-SISTEMA-02)', () => {
  it('creates the tenant and the four default system roles with their grants', async () => {
    const { repo, tx } = setup();
    await expect(
      repo.create({ name: 'Nueva', slug: 'nueva' }),
    ).resolves.toEqual(expect.objectContaining({ id: 't-new' }));
    expect(tx.role.create.mock.calls.map(([arg]) => arg.data)).toEqual(
      DEFAULT_TENANT_ROLES.map((role) => ({
        tenantId: 't-new',
        name: role.name,
        description: role.description,
        isSystem: true,
      })),
    );
    for (const role of DEFAULT_TENANT_ROLES) {
      const call = tx.rolePermission.createMany.mock.calls.find(
        ([arg]) => arg.data[0]?.roleId === `role-${role.name}`,
      );
      expect(call).toBeDefined();
      expect(call![0].data.map((row) => row.permissionId).sort()).toEqual(
        role.grants.map((gr) => `perm-${grantKey(gr)}`).sort(),
      );
    }
  });

  it('keeps the slug/name conflict as 409 TENANT_ALREADY_EXISTS', async () => {
    const { repo, tx } = setup({ tenantError: { code: 'P2002' } });
    await expect(
      repo.create({ name: 'Nueva', slug: 'nueva' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.role.create).not.toHaveBeenCalled();
  });

  it('fails closed (rolls back) when a default permission row is missing', async () => {
    const { repo } = setup({ dropPermission: 'Analytics:read' });
    await expect(repo.create({ name: 'Nueva', slug: 'nueva' })).rejects.toThrow(
      /Analytics:read/,
    );
  });
});
