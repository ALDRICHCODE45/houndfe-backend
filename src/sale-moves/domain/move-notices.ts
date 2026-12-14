/**
 * move-sale / T4 (doc 79 §7) — the SALE_MOVED notices a committed move
 * writes (pure). One per branch, both with the move's facts; the origin one
 * names the owner of each origin till the money left (open or closed),
 * `postClose` when that till was already counted / closed (the money left as
 * a post-close correction). The target names none: its money entered the
 * mover's own OPEN till.
 */
import type {
  SaleMovedNotice,
  SaleMovedTillOwner,
} from '../../notifications/domain/sale-moved-notice';

export type SaleMovedNoticeInput = Omit<SaleMovedNotice, 'type' | 'dedupKey'>;

export function movedNotices(input: {
  originTenantId: string;
  originSaleId: string;
  originFolio: string | null;
  targetTenantId: string;
  targetSaleId: string;
  targetFolio: string | null;
  movedByUserId: string;
  movedByName: string | null;
  reason: string;
  originSessions: ReadonlyArray<{ id: string; cashierUserId: string }>;
  postCloseSessionIds: readonly string[];
}): { origin: SaleMovedNoticeInput; target: SaleMovedNoticeInput } {
  const facts = {
    moveOriginSaleId: input.originSaleId,
    originTenantId: input.originTenantId,
    originFolio: input.originFolio,
    targetTenantId: input.targetTenantId,
    targetFolio: input.targetFolio,
    movedByUserId: input.movedByUserId,
    movedByName: input.movedByName,
    reason: input.reason,
  };
  const closed = new Set(input.postCloseSessionIds);
  const tillOwners: SaleMovedTillOwner[] = input.originSessions.map((s) => ({
    userId: s.cashierUserId,
    postClose: closed.has(s.id),
  }));
  return {
    origin: {
      side: 'ORIGIN',
      ...facts,
      saleId: input.originSaleId,
      tillOwners,
    },
    target: {
      side: 'TARGET',
      ...facts,
      saleId: input.targetSaleId,
      tillOwners: [],
    },
  };
}
