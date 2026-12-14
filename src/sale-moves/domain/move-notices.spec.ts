/**
 * move-sale / T4 (doc 79 §7) — the SALE_MOVED notices a move writes: one for
 * each branch, the origin one naming the owner of every origin till the money
 * left (flagged when that till was already counted / closed).
 */
import { movedNotices } from './move-notices';

describe('movedNotices (move-sale T4)', () => {
  const input = {
    originTenantId: 'centro',
    originSaleId: 'sale-c',
    originFolio: 'A-202612-000010',
    targetTenantId: 'norte',
    targetSaleId: 'sale-n',
    targetFolio: 'A-202612-000045',
    movedByUserId: 'u-ana',
    movedByName: 'Ana',
    reason: 'Se registró por error',
    originSessions: [
      { id: 'cs-open', cashierUserId: 'u-ana' },
      { id: 'cs-closed', cashierUserId: 'u-cajera' },
    ],
    postCloseSessionIds: ['cs-closed'],
  };

  it('origin: its sale, every origin till owner, closed ones flagged', () => {
    const { origin } = movedNotices(input);
    expect(origin).toEqual({
      side: 'ORIGIN',
      moveOriginSaleId: 'sale-c',
      saleId: 'sale-c',
      originTenantId: 'centro',
      originFolio: 'A-202612-000010',
      targetTenantId: 'norte',
      targetFolio: 'A-202612-000045',
      movedByUserId: 'u-ana',
      movedByName: 'Ana',
      reason: 'Se registró por error',
      tillOwners: [
        { userId: 'u-ana', postClose: false },
        { userId: 'u-cajera', postClose: true },
      ],
    });
  });

  it('target: the new sale, no till owners (the money entered the mover own open till)', () => {
    const { target } = movedNotices(input);
    expect(target).toMatchObject({
      side: 'TARGET',
      moveOriginSaleId: 'sale-c',
      saleId: 'sale-n',
      tillOwners: [],
    });
  });

  it('a sale without till movements names no owner', () => {
    expect(
      movedNotices({ ...input, originSessions: [], postCloseSessionIds: [] })
        .origin.tillOwners,
    ).toEqual([]);
  });
});
