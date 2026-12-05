import { ForbiddenException } from '@nestjs/common';
import {
  assertAccountManageable,
  assertGrantsHeld,
  assertRolesGrantable,
  type RankClient,
} from './account-rank';
import type { AppAbility } from './domain/permission';

type Grant = { subject: string; action: string };
const k = (g: Grant) => `${g.action}:${g.subject}`;

function setup(opts: {
  actorGrants: Grant[];
  targetGrants: Grant[];
  elsewhere?: boolean;
  roleGrants?: Grant[];
}) {
  const held = new Set(opts.actorGrants.map(k));
  const ability = {
    can: (action: string, subject: string) => held.has(`${action}:${subject}`),
  } as unknown as AppAbility;
  const client: RankClient = {
    tenantMembership: {
      findFirst: jest
        .fn()
        .mockResolvedValue(opts.elsewhere ? { id: 'other' } : null),
    },
    rolePermission: {
      findMany: jest.fn(
        ({ where }: { where: { roleId?: unknown; role?: unknown } }) => {
          if (where.roleId) {
            return Promise.resolve(
              (opts.roleGrants ?? []).map((permission) => ({ permission })),
            );
          }
          const userId = (
            where.role as {
              tenantMemberships: { some: { userId: string } };
            }
          ).tenantMemberships.some.userId;
          const grants =
            userId === 'actor' ? opts.actorGrants : opts.targetGrants;
          return Promise.resolve(grants.map((permission) => ({ permission })));
        },
      ),
    } as unknown as RankClient['rolePermission'],
  };
  return { ability, client };
}

const actor = { userId: 'actor', tenantId: 't-1', isSuperAdmin: false };
const manager: Grant[] = [
  { subject: 'User', action: 'update' },
  { subject: 'Sale', action: 'read' },
  { subject: 'Sale', action: 'create' },
];

describe('account rank (strict)', () => {
  it('allows a target whose permissions are a strict subset of the actor', async () => {
    const { ability, client } = setup({
      actorGrants: manager,
      targetGrants: [{ subject: 'Sale', action: 'read' }],
    });
    await expect(
      assertAccountManageable(client, actor, ability, 'target', {
        elsewhere: true,
        rank: true,
      }),
    ).resolves.toBeUndefined();
  });

  it('refuses a peer with the SAME permissions (INSUFFICIENT_RANK)', async () => {
    const { ability, client } = setup({
      actorGrants: manager,
      targetGrants: manager,
    });
    await expect(
      assertAccountManageable(client, actor, ability, 'target', {
        rank: true,
      }),
    ).rejects.toMatchObject({ status: 403, message: 'INSUFFICIENT_RANK' });
  });

  it('refuses a target holding a permission the actor lacks', async () => {
    const { ability, client } = setup({
      actorGrants: manager,
      targetGrants: [{ subject: 'Role', action: 'update' }],
    });
    await expect(
      assertAccountManageable(client, actor, ability, 'target', {
        rank: true,
      }),
    ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
  });

  it('refuses a person who also works in another sucursal', async () => {
    const { ability, client } = setup({
      actorGrants: manager,
      targetGrants: [],
      elsewhere: true,
    });
    await expect(
      assertAccountManageable(client, actor, ability, 'target', {
        elsewhere: true,
        rank: true,
      }),
    ).rejects.toMatchObject({ message: 'ACCOUNT_MANAGED_ELSEWHERE' });
  });

  it('exempts self and super admins', async () => {
    const { ability, client } = setup({
      actorGrants: [],
      targetGrants: manager,
      elsewhere: true,
    });
    await expect(
      assertAccountManageable(client, actor, ability, 'actor', {
        elsewhere: true,
        rank: true,
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertAccountManageable(
        client,
        { ...actor, isSuperAdmin: true },
        ability,
        'target',
        { elsewhere: true, rank: true },
      ),
    ).resolves.toBeUndefined();
  });

  it('assertGrantsHeld / assertRolesGrantable refuse a stronger role', async () => {
    const { ability, client } = setup({
      actorGrants: manager,
      targetGrants: [],
      roleGrants: [{ subject: 'Role', action: 'update' }],
    });
    expect(() =>
      assertGrantsHeld(actor, ability, [{ subject: 'Role', action: 'update' }]),
    ).toThrow(ForbiddenException);
    await expect(
      assertRolesGrantable(client, actor, ability, ['r-1']),
    ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
    await expect(
      assertRolesGrantable(client, { ...actor, isSuperAdmin: true }, ability, [
        'r-1',
      ]),
    ).resolves.toBeUndefined();
  });
});
