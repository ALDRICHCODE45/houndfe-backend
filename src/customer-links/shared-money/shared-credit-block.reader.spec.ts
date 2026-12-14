/**
 * linked-customers / T12 (S6, doc 76 §9.6) — `credit.shared` of GET
 * /customers/:id: only with the switch on and a real group; totals always;
 * breakdown only of sucursales where the person has read:CustomerCredit or
 * read:Sale (BranchAuthority), the rest in «Otras sucursales».
 */
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { ClsService } from 'nestjs-cls';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { toCreditBlock } from '../../customers/credit/customer-credit';
import type { BranchAuthority } from '../../product-links/branch-authority';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import type { SharedCredit } from './shared-credit';
import { SharedCreditBlockReader } from './shared-credit-block.reader';

const ability = (grants: Array<[string, string]>): AppAbility => {
  const b = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [a, s] of grants) b.can(a as never, s as never);
  return b.build();
};

const CUTOFF = new Date('2026-12-12T06:00:00.000Z');
const NORTE = { tenantId: 't-norte', customerId: 'c-n' };
const CENTRO = { tenantId: 't-centro', customerId: 'c-c' };
const SUR = { tenantId: 't-sur', customerId: 'c-s' };
const ESTE = { tenantId: 't-este', customerId: 'c-e' };

function harness(options: {
  group: Array<{ tenantId: string; customerId: string }> | null;
  userId?: string;
  access?: Record<
    string,
    'NOT_A_MEMBER' | 'TENANT_INACTIVE' | Array<[string, string]>
  >;
}) {
  const debts: Record<string, [number, number]> = {
    't-norte': [50000, 0],
    't-centro': [100000, 20000],
    't-sur': [7000, 0],
    't-este': [3000, 1000],
  };
  const shared = {
    groupFor: jest.fn(() => Promise.resolve(options.group)),
    debtOf: jest.fn((_c: unknown, members: typeof options.group) => {
      const rows = (members ?? []).map((m) => ({
        ...m,
        openDebtCents: debts[m.tenantId][0],
        overdueDebtCents: debts[m.tenantId][1],
      }));
      return Promise.resolve({
        openDebtCents: rows.reduce((s, r) => s + r.openDebtCents, 0),
        overdueDebtCents: rows.reduce((s, r) => s + r.overdueDebtCents, 0),
        members: rows,
      });
    }),
  };
  const prisma = {
    tenant: {
      findMany: jest.fn(() =>
        Promise.resolve([
          { id: 't-centro', name: 'Centro' },
          { id: 't-sur', name: 'Sur' },
          { id: 't-este', name: 'Este' },
          { id: 't-norte', name: 'Norte' },
        ]),
      ),
    },
  };
  const access = options.access ?? {};
  const authority = {
    accessIn: jest.fn((_u: string, tenantId: string) => {
      const entry = access[tenantId] ?? 'NOT_A_MEMBER';
      if (typeof entry === 'string') return Promise.resolve({ kind: entry });
      return Promise.resolve({ kind: 'OK', ability: ability(entry) });
    }),
  };
  const cls = {
    isActive: () => true,
    get: (key: string) => (key === 'userId' ? options.userId : undefined),
  } as unknown as ClsService<TenantClsStore>;
  const reader = new SharedCreditBlockReader(
    shared as unknown as SharedCredit,
    prisma as unknown as PrismaService,
    authority as unknown as BranchAuthority,
    cls,
  );
  const block = toCreditBlock(
    {
      enabled: true,
      limitCents: 200000,
      days: 15,
      note: null,
      source: 'BRANCH',
    },
    { openDebtCents: 50000, overdueDebtCents: 0 },
  );
  const read = () =>
    reader.read({
      tenantId: NORTE.tenantId,
      customerId: NORTE.customerId,
      overdueBefore: CUTOFF,
      block,
    });
  return { read, shared, authority, prisma };
}

describe('SharedCreditBlockReader', () => {
  it('no shared credit (switch off or no real group) → null, nothing else read', async () => {
    const h = harness({ group: null, userId: 'u-1' });
    await expect(h.read()).resolves.toBeNull();
    expect(h.shared.debtOf).not.toHaveBeenCalled();
    expect(h.authority.accessIn).not.toHaveBeenCalled();
  });

  it('doc 76 §9.6 example: totals of the group, availableCents vs THIS limit, Centro readable with read:CustomerCredit', async () => {
    const h = harness({
      group: [CENTRO, NORTE],
      userId: 'u-1',
      access: { 't-centro': [['read', 'CustomerCredit']] },
    });
    await expect(h.read()).resolves.toEqual({
      openDebtCents: 150000,
      overdueDebtCents: 20000,
      availableCents: 50000,
      branches: [
        {
          tenantId: 't-centro',
          name: 'Centro',
          openDebtCents: 100000,
          overdueDebtCents: 20000,
        },
      ],
    });
    // the session sucursal is not in the breakdown (its numbers are the block)
    expect(h.authority.accessIn.mock.calls.map((c) => c[1])).toEqual([
      't-centro',
    ]);
  });

  it('read:Sale also opens the breakdown; no access / member without the grant / inactive → «Otras sucursales»', async () => {
    const h = harness({
      group: [CENTRO, ESTE, NORTE, SUR],
      userId: 'u-1',
      access: {
        't-centro': [['read', 'Sale']],
        't-sur': [['read', 'Customer']],
        't-este': 'TENANT_INACTIVE',
      },
    });
    const shared = await h.read();
    expect(shared).toEqual({
      openDebtCents: 160000,
      overdueDebtCents: 21000,
      availableCents: 40000,
      branches: [
        {
          tenantId: 't-centro',
          name: 'Centro',
          openDebtCents: 100000,
          overdueDebtCents: 20000,
        },
        {
          tenantId: null,
          name: 'Otras sucursales',
          openDebtCents: 10000,
          overdueDebtCents: 1000,
        },
      ],
    });
  });

  it('without a person in context every other sucursal is hidden (totals still shown)', async () => {
    const h = harness({ group: [CENTRO, NORTE], userId: undefined });
    await expect(h.read()).resolves.toEqual({
      openDebtCents: 150000,
      overdueDebtCents: 20000,
      availableCents: 50000,
      branches: [
        {
          tenantId: null,
          name: 'Otras sucursales',
          openDebtCents: 100000,
          overdueDebtCents: 20000,
        },
      ],
    });
    expect(h.authority.accessIn).not.toHaveBeenCalled();
  });
});
