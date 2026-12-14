/**
 * move-sale / T4 (doc 79 §7) — `movedTo` / `movedFrom` of GET /sales/:id.
 *
 * The trail comes from THIS branch's `sale_moves` rows (origin side →
 * `movedTo`, target side → `movedFrom`), naming the other branch only by id,
 * name and the other sale's folio. The other sale's id is shown only when the
 * viewer is a member of that branch with `read:Sale` there; never any other
 * detail of the other sale.
 */
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type { RoleGrant } from '../../auth/authorization/domain/default-roles';
import {
  SaleMoveTrailReader,
  type SaleMoveTrailRow,
} from './sale-move-trail.reader';

const abilityOf = (grants: Array<[string, string]>): AppAbility => {
  const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [action, subject] of grants)
    can(action as RoleGrant['action'], subject as RoleGrant['subject']);
  return build();
};

const AT = new Date('2026-12-14T16:16:00.000Z');

const row = (over: Partial<SaleMoveTrailRow>): SaleMoveTrailRow => ({
  direction: 'TO',
  tenantId: 'norte',
  branchName: 'Norte',
  saleId: 'sale-norte',
  folio: 'A-202612-000045',
  movedById: 'u-ana',
  movedByName: 'Ana',
  movedAt: AT,
  reason: 'Se registró en Centro por error',
  ...over,
});

function build(
  rows: SaleMoveTrailRow[],
  access: Record<string, Array<[string, string]> | 'NOT_A_MEMBER'>,
) {
  const queryRaw = jest.fn().mockResolvedValue(rows);
  const findFirst = jest.fn(({ where }: { where: { tenantId: string } }) =>
    Promise.resolve(
      access[where.tenantId] && access[where.tenantId] !== 'NOT_A_MEMBER'
        ? { tenantId: where.tenantId }
        : null,
    ),
  );
  const createForUser = jest.fn(
    (_userId: string, ctx: { tenantId: string }) => {
      const grants = access[ctx.tenantId];
      return Promise.resolve(abilityOf(Array.isArray(grants) ? grants : []));
    },
  );
  const reader = new SaleMoveTrailReader(
    {
      $queryRaw: queryRaw,
      tenantMembership: { findFirst },
    } as never,
    { createForUser } as never,
  );
  return { reader, queryRaw, findFirst, createForUser };
}

describe('SaleMoveTrailReader (move-sale T4, doc 79 §7)', () => {
  it('null / null for a sale that never moved (no other read)', async () => {
    const { reader, findFirst } = build([], {});
    await expect(reader.read('centro', 'sale-1', 'u-ana')).resolves.toEqual({
      movedTo: null,
      movedFrom: null,
    });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('movedTo on a MOVED origin: other branch id/name, new folio, by, at, reason; saleId with read:Sale there', async () => {
    const { reader } = build([row({})], { norte: [['read', 'Sale']] });
    await expect(reader.read('centro', 'sale-1', 'u-ana')).resolves.toEqual({
      movedTo: {
        tenantId: 'norte',
        branchName: 'Norte',
        saleId: 'sale-norte',
        folio: 'A-202612-000045',
        by: { userId: 'u-ana', name: 'Ana' },
        at: AT.toISOString(),
        reason: 'Se registró en Centro por error',
      },
      movedFrom: null,
    });
  });

  it('movedFrom on a target sale (the origin branch and folio)', async () => {
    const { reader } = build(
      [
        row({
          direction: 'FROM',
          tenantId: 'centro',
          branchName: 'Centro',
          saleId: 'sale-1',
          folio: 'A-202612-000010',
        }),
      ],
      { centro: [['read', 'Sale']] },
    );
    const trail = await reader.read('norte', 'sale-norte', 'u-ana');
    expect(trail.movedTo).toBeNull();
    expect(trail.movedFrom).toEqual(
      expect.objectContaining({
        tenantId: 'centro',
        branchName: 'Centro',
        saleId: 'sale-1',
        folio: 'A-202612-000010',
      }),
    );
  });

  it('a chain A→B→C: B is both a target (movedFrom A) and MOVED (movedTo C)', async () => {
    const { reader } = build(
      [
        row({ direction: 'TO', tenantId: 'sur', branchName: 'Sur' }),
        row({ direction: 'FROM', tenantId: 'centro', branchName: 'Centro' }),
      ],
      { sur: [['read', 'Sale']], centro: [['read', 'Sale']] },
    );
    const trail = await reader.read('norte', 'sale-norte', 'u-ana');
    expect(trail.movedTo?.tenantId).toBe('sur');
    expect(trail.movedFrom?.tenantId).toBe('centro');
  });

  it.each([
    ['not a member there', 'NOT_A_MEMBER' as const],
    [
      'a member without read:Sale there',
      [['move', 'Sale']] as Array<[string, string]>,
    ],
  ])(
    'saleId is null when the viewer is %s (names and folio still shown)',
    async (_label, access) => {
      const { reader } = build([row({})], { norte: access });
      const trail = await reader.read('centro', 'sale-1', 'u-ana');
      expect(trail.movedTo).toEqual(
        expect.objectContaining({
          saleId: null,
          tenantId: 'norte',
          branchName: 'Norte',
          folio: 'A-202612-000045',
        }),
      );
    },
  );

  it('without a viewer (no request) saleId is null — fail closed', async () => {
    const { reader, createForUser } = build([row({})], {
      norte: [['read', 'Sale']],
    });
    const trail = await reader.read('centro', 'sale-1', null);
    expect(trail.movedTo?.saleId).toBeNull();
    expect(createForUser).not.toHaveBeenCalled();
  });

  it('asks the ability of the OTHER branch, never a global one', async () => {
    const { reader, createForUser, findFirst } = build([row({})], {
      norte: [['read', 'Sale']],
    });
    await reader.read('centro', 'sale-1', 'u-ana');
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'u-ana', tenantId: 'norte' }),
      }),
    );
    expect(createForUser).toHaveBeenCalledWith('u-ana', {
      tenantId: 'norte',
      isSuperAdmin: false,
    });
  });
});
