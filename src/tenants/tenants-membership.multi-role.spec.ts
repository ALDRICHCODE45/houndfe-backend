/**
 * D6 (ADMIN-SISTEMA-16) — «¿Un miembro de sucursal puede tener varios roles?»
 * → «Sí, igual que en Usuarios.» One TenantMembership row per role
 * (@@unique([userId, tenantId, roleId])); every existing rule applies to
 * each role. In-memory fake of the Prisma surface the service touches.
 */
import { Prisma } from '@prisma/client';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { TenantsMembershipService } from './tenants-membership.service';

type Grant = { subject: string; action: string };
type Row = {
  id: string;
  userId: string;
  tenantId: string;
  roleId: string;
  createdAt: Date;
};

const T = 't1';
const ACTOR = 'actor';

const ROLES: Record<string, { tenantId: string | null; name: string }> = {
  rManager: { tenantId: T, name: 'Manager' },
  rCashier: { tenantId: T, name: 'Cashier' },
  rVend: { tenantId: T, name: 'Vendedor' },
  rStrong: { tenantId: T, name: 'Dueño' },
  rForeign: { tenantId: 't2', name: 'Cashier' },
  rOther: { tenantId: 't3', name: 'Cashier' },
};

const GRANTS: Record<string, Grant[]> = {
  rManager: [
    { subject: 'TenantMembership', action: 'create' },
    { subject: 'TenantMembership', action: 'update' },
    { subject: 'TenantMembership', action: 'delete' },
    { subject: 'TenantMembership', action: 'read' },
    { subject: 'Sale', action: 'create' },
    { subject: 'Sale', action: 'read' },
  ],
  rCashier: [{ subject: 'Sale', action: 'read' }],
  rVend: [{ subject: 'Sale', action: 'create' }],
  rStrong: [{ subject: 'Role', action: 'update' }],
  rForeign: [],
  rOther: [],
};

function setup(opts: { superAdmin?: boolean; rows?: Partial<Row>[] } = {}) {
  let seq = 0;
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));
  const rows: Row[] = [
    {
      id: 'm-actor',
      userId: ACTOR,
      tenantId: T,
      roleId: 'rManager',
      createdAt: at(0),
    },
    ...(opts.rows ?? []).map((r) => ({
      id: r.id ?? `seed-${++seq}`,
      userId: r.userId!,
      tenantId: r.tenantId ?? T,
      roleId: r.roleId!,
      createdAt: r.createdAt ?? at(++seq),
    })),
  ];
  const match = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      const value = row[k as keyof Row];
      if (v && typeof v === 'object' && 'not' in v) return value !== v.not;
      if (v && typeof v === 'object' && 'in' in v)
        return (v.in as unknown[]).includes(value);
      if (v && typeof v === 'object' && 'notIn' in v)
        return !(v.notIn as unknown[]).includes(value);
      return value === v;
    });
  const withRole = (row: Row, include?: { role?: unknown }) =>
    include?.role
      ? { ...row, role: { id: row.roleId, name: ROLES[row.roleId].name } }
      : { ...row };
  const writes: string[] = [];

  const tx = {
    $queryRaw: jest
      .fn<Promise<unknown[]>, [Prisma.Sql]>()
      .mockResolvedValue([]),
    role: {
      findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in
            .filter((id) => ROLES[id])
            .map((id) => ({ id, ...ROLES[id] })),
        ),
      ),
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(
          ROLES[where.id] ? { id: where.id, ...ROLES[where.id] } : null,
        ),
      ),
    },
    tenantMembership: {
      findFirst: jest.fn(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(rows.find((r) => match(r, where)) ?? null),
      ),
      findMany: jest.fn(
        ({
          where,
          include,
        }: {
          where: Record<string, unknown>;
          include?: { role?: unknown };
        }) =>
          Promise.resolve(
            rows
              .filter((r) => match(r, where))
              .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
              .map((r) => withRole(r, include)),
          ),
      ),
      count: jest.fn(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(rows.filter((r) => match(r, where)).length),
      ),
      createMany: jest.fn(
        ({ data }: { data: Omit<Row, 'id' | 'createdAt'>[] }) => {
          writes.push('createMany');
          for (const d of data) {
            if (
              rows.some(
                (r) =>
                  r.userId === d.userId &&
                  r.tenantId === d.tenantId &&
                  r.roleId === d.roleId,
              )
            )
              throw new Error('P2002');
            rows.push({ ...d, id: `new-${++seq}`, createdAt: at(100) });
          }
          return Promise.resolve({ count: data.length });
        },
      ),
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: { roleId: string };
        }) => {
          writes.push('update');
          const row = rows.find((r) => r.id === where.id)!;
          row.roleId = data.roleId;
          return Promise.resolve({ ...row });
        },
      ),
      deleteMany: jest.fn(({ where }: { where: Record<string, unknown> }) => {
        writes.push('deleteMany');
        const doomed = rows.filter((r) => match(r, where));
        for (const d of doomed) rows.splice(rows.indexOf(d), 1);
        return Promise.resolve({ count: doomed.length });
      }),
      delete: jest.fn(),
    },
    rolePermission: {
      findMany: jest.fn(
        ({
          where,
        }: {
          where: {
            roleId?: { in: string[] };
            role?: {
              tenantMemberships: {
                some: { userId: string; tenantId: string };
              };
            };
          };
        }) => {
          let roleIds: string[];
          if (where.roleId) roleIds = where.roleId.in;
          else {
            const { userId, tenantId } = where.role!.tenantMemberships.some;
            roleIds = rows
              .filter((r) => r.userId === userId && r.tenantId === tenantId)
              .map((r) => r.roleId);
          }
          return Promise.resolve(
            roleIds.flatMap((id) =>
              (GRANTS[id] ?? []).map((permission) => ({ permission })),
            ),
          );
        },
      ),
    },
    $transaction: jest.fn(),
  };
  tx.$transaction.mockImplementation((work: (t: typeof tx) => unknown) =>
    work(tx),
  );

  const membershipRepo = {
    findByUserAndTenant: jest.fn((userId: string, tenantId: string) =>
      Promise.resolve(rows.filter((r) => match(r, { userId, tenantId }))),
    ),
    findByTenant: jest.fn((tenantId: string) =>
      Promise.resolve(rows.filter((r) => r.tenantId === tenantId)),
    ),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    findByUserId: jest.fn(),
  };
  const ability = {
    can: jest.fn((action: string, subject: string) =>
      GRANTS.rManager.some((g) => g.action === action && g.subject === subject),
    ),
  };
  const cls = {
    get: () => ({ userId: ACTOR, isSuperAdmin: opts.superAdmin ?? false }),
  };
  const tenantPrisma = {
    getClient: () => tx,
  } as unknown as TenantPrismaService;
  const service = new TenantsMembershipService(
    membershipRepo as never,
    cls as never,
    { createForUser: jest.fn().mockResolvedValue(ability) } as never,
    tenantPrisma,
    tx as never,
  );
  const rolesOf = (userId: string) =>
    rows
      .filter((r) => r.userId === userId && r.tenantId === T)
      .map((r) => r.roleId)
      .sort();
  return { service, rows, tx, writes, rolesOf };
}

describe('TenantsMembershipService — D6 multi-role members', () => {
  describe('create', () => {
    const elsewhere = { userId: 'u-2', tenantId: 't3', roleId: 'rOther' };

    it('roleIds creates one row per role and returns roles [{id, name}] plus role = first', async () => {
      const { service, rolesOf } = setup({ rows: [elsewhere] });
      const res = await service.create(T, {
        userId: 'u-2',
        roleIds: ['rVend', 'rCashier'],
      });
      expect(rolesOf('u-2')).toEqual(['rCashier', 'rVend']);
      expect(res.roles).toEqual([
        { id: 'rCashier', name: 'Cashier' },
        { id: 'rVend', name: 'Vendedor' },
      ]);
      expect(res.role).toEqual(res.roles[0]);
      expect(res.roleId).toBe('rCashier');
      expect(res).toMatchObject({ userId: 'u-2', tenantId: T });
    });

    it('the legacy single roleId still works (roles has one entry)', async () => {
      const { service, rolesOf } = setup({ rows: [elsewhere] });
      const res = await service.create(T, { userId: 'u-2', roleId: 'rVend' });
      expect(rolesOf('u-2')).toEqual(['rVend']);
      expect(res.roles).toEqual([{ id: 'rVend', name: 'Vendedor' }]);
    });

    it.each([
      ['both roleId and roleIds', { roleId: 'rVend', roleIds: ['rVend'] }],
      ['neither', {}],
      ['an empty roleIds', { roleIds: [] }],
      ['duplicated roleIds', { roleIds: ['rVend', 'rVend'] }],
    ])('%s is 400 INVALID_TENANT_ROLE_SET', async (_n, body) => {
      const { service, writes } = setup({ rows: [elsewhere] });
      await expect(
        service.create(T, { userId: 'u-2', ...body }),
      ).rejects.toMatchObject({
        status: 400,
        message: 'INVALID_TENANT_ROLE_SET',
      });
      expect(writes).toEqual([]);
    });

    it.each(['rForeign', 'rMissing'])(
      'a role that is not of this sucursal (%s) is 400 ROLE_TENANT_MISMATCH and writes nothing',
      async (bad) => {
        const { service, rolesOf } = setup({ rows: [elsewhere] });
        await expect(
          service.create(T, { userId: 'u-2', roleIds: ['rVend', bad] }),
        ).rejects.toMatchObject({
          status: 400,
          message: 'ROLE_TENANT_MISMATCH',
        });
        expect(rolesOf('u-2')).toEqual([]);
      },
    );

    it('any role carrying a permission the actor lacks is 403 INSUFFICIENT_RANK', async () => {
      const { service, rolesOf } = setup({ rows: [elsewhere] });
      await expect(
        service.create(T, { userId: 'u-2', roleIds: ['rVend', 'rStrong'] }),
      ).rejects.toMatchObject({ status: 403, message: 'INSUFFICIENT_RANK' });
      expect(rolesOf('u-2')).toEqual([]);
    });

    it('an account with no membership anywhere is 403 ACCOUNT_UNASSIGNED', async () => {
      const { service, rolesOf } = setup();
      await expect(
        service.create(T, { userId: 'u-orphan', roleIds: ['rVend'] }),
      ).rejects.toMatchObject({ status: 403, message: 'ACCOUNT_UNASSIGNED' });
      expect(rolesOf('u-orphan')).toEqual([]);
    });

    it('a person already member of this sucursal is 409 TENANT_MEMBERSHIP_EXISTS (use PATCH)', async () => {
      const { service, rolesOf } = setup({
        rows: [{ userId: 'u-3', roleId: 'rCashier' }],
      });
      await expect(
        service.create(T, { userId: 'u-3', roleIds: ['rVend'] }),
      ).rejects.toMatchObject({
        status: 409,
        message: 'TENANT_MEMBERSHIP_EXISTS',
      });
      expect(rolesOf('u-3')).toEqual(['rCashier']);
    });

    it('runs under the target user row lock, before the checks and the write', async () => {
      const { service, tx } = setup({ rows: [elsewhere] });
      await service.create(T, { userId: 'u-2', roleIds: ['rVend'] });
      expect(tx.$transaction).toHaveBeenCalledTimes(1);
      const sql = tx.$queryRaw.mock.calls[0][0];
      expect(sql.strings.join('?')).toBe(
        'SELECT "id" FROM "users" WHERE "id" = ? FOR UPDATE',
      );
      expect(sql.values).toEqual(['u-2']);
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.rolePermission.findMany.mock.invocationCallOrder[0],
      );
    });

    it('a super admin may attach an unassigned account with any tenant roles', async () => {
      const { service, rolesOf } = setup({ superAdmin: true });
      await service.create(T, {
        userId: 'u-orphan',
        roleIds: ['rStrong', 'rVend'],
      });
      expect(rolesOf('u-orphan')).toEqual(['rStrong', 'rVend']);
    });
  });

  describe('update — replaces the role set atomically', () => {
    it('adds a role and keeps the existing row (stable id)', async () => {
      const { service, rolesOf, rows } = setup({
        rows: [{ id: 'm-u3', userId: 'u-3', roleId: 'rCashier' }],
      });
      const res = await service.update(T, 'm-u3', {
        roleIds: ['rCashier', 'rVend'],
      });
      expect(rolesOf('u-3')).toEqual(['rCashier', 'rVend']);
      expect(rows.some((r) => r.id === 'm-u3')).toBe(true);
      expect(res.id).toBe('m-u3');
      expect(res.roles.map((r) => r.id)).toEqual(['rCashier', 'rVend']);
    });

    it('removes roles that are not in the new set', async () => {
      const { service, rolesOf } = setup({
        rows: [
          { id: 'm-a', userId: 'u-3', roleId: 'rCashier' },
          { id: 'm-b', userId: 'u-3', roleId: 'rVend' },
        ],
      });
      const res = await service.update(T, 'm-a', { roleIds: ['rVend'] });
      expect(rolesOf('u-3')).toEqual(['rVend']);
      expect(res).toMatchObject({
        id: 'm-b',
        roleId: 'rVend',
        role: { id: 'rVend', name: 'Vendedor' },
        roles: [{ id: 'rVend', name: 'Vendedor' }],
      });
    });

    it('a swap reuses the row (same membership id)', async () => {
      const { service, rolesOf } = setup({
        rows: [{ id: 'm-u3', userId: 'u-3', roleId: 'rCashier' }],
      });
      const res = await service.update(T, 'm-u3', { roleIds: ['rVend'] });
      expect(rolesOf('u-3')).toEqual(['rVend']);
      expect(res.id).toBe('m-u3');
    });

    it('the legacy single roleId replaces the whole set', async () => {
      const { service, rolesOf } = setup({
        rows: [
          { id: 'm-a', userId: 'u-3', roleId: 'rCashier' },
          { id: 'm-b', userId: 'u-3', roleId: 'rVend' },
        ],
      });
      await service.update(T, 'm-b', { roleId: 'rCashier' });
      expect(rolesOf('u-3')).toEqual(['rCashier']);
    });

    it.each([
      ['a stronger role', ['rVend', 'rStrong'], 'INSUFFICIENT_RANK'],
      ['a foreign role', ['rVend', 'rForeign'], 'ROLE_TENANT_MISMATCH'],
      ['duplicates', ['rVend', 'rVend'], 'INVALID_TENANT_ROLE_SET'],
    ])('%s writes nothing (%j → %s)', async (_n, roleIds, message) => {
      const { service, rolesOf, writes } = setup({
        rows: [{ id: 'm-u3', userId: 'u-3', roleId: 'rCashier' }],
      });
      await expect(
        service.update(T, 'm-u3', { roleIds }),
      ).rejects.toMatchObject({ message });
      expect(rolesOf('u-3')).toEqual(['rCashier']);
      expect(writes).toEqual([]);
    });

    it('a peer (same permissions) is 403 INSUFFICIENT_RANK; roles untouched', async () => {
      const { service, rolesOf } = setup({
        rows: [{ id: 'm-peer', userId: 'u-peer', roleId: 'rManager' }],
      });
      await expect(
        service.update(T, 'm-peer', { roleIds: ['rCashier'] }),
      ).rejects.toMatchObject({ message: 'INSUFFICIENT_RANK' });
      expect(rolesOf('u-peer')).toEqual(['rManager']);
    });

    it('a person who also works elsewhere is 403 ACCOUNT_MANAGED_ELSEWHERE', async () => {
      const { service, rolesOf } = setup({
        rows: [
          { id: 'm-u3', userId: 'u-3', roleId: 'rCashier' },
          { userId: 'u-3', tenantId: 't3', roleId: 'rOther' },
        ],
      });
      await expect(
        service.update(T, 'm-u3', { roleIds: ['rCashier', 'rVend'] }),
      ).rejects.toMatchObject({ message: 'ACCOUNT_MANAGED_ELSEWHERE' });
      expect(rolesOf('u-3')).toEqual(['rCashier']);
    });

    it('locks the target row before the rank check and the writes', async () => {
      const { service, tx } = setup({
        rows: [{ id: 'm-u3', userId: 'u-3', roleId: 'rCashier' }],
      });
      await service.update(T, 'm-u3', { roleIds: ['rCashier', 'rVend'] });
      expect(tx.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.$queryRaw.mock.calls[0][0].values).toEqual(['u-3']);
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.tenantMembership.createMany.mock.invocationCallOrder[0],
      );
    });
  });

  it('remove deletes every role row of that member in this sucursal only', async () => {
    const { service, rows } = setup({
      superAdmin: true,
      rows: [
        { id: 'm-a', userId: 'u-3', roleId: 'rCashier' },
        { id: 'm-b', userId: 'u-3', roleId: 'rVend' },
        { id: 'm-c', userId: 'u-3', tenantId: 't3', roleId: 'rOther' },
      ],
    });
    await service.remove(T, 'm-b');
    expect(rows.filter((r) => r.userId === 'u-3').map((r) => r.id)).toEqual([
      'm-c',
    ]);
  });

  it('the member list shows each person once with all their roles', async () => {
    const { service } = setup({
      rows: [
        { id: 'm-a', userId: 'u-3', roleId: 'rVend' },
        { id: 'm-b', userId: 'u-3', roleId: 'rCashier' },
      ],
    });
    const list = await service.findByTenantDetailed(T);
    const u3 = list.filter((m) => m.userId === 'u-3');
    expect(u3).toHaveLength(1);
    expect(u3[0]).toMatchObject({
      id: 'm-a',
      roleId: 'rVend',
      role: { id: 'rVend', name: 'Vendedor' },
      roles: [
        { id: 'rVend', name: 'Vendedor' },
        { id: 'rCashier', name: 'Cashier' },
      ],
    });
    expect(list).toHaveLength(2);
  });
});
