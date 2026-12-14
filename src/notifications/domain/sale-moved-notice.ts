/**
 * move-sale / T4 (doc 79 §7) — the `SALE_MOVED` staff notice.
 *
 * The move writes, in ITS transaction (so a rollback leaves none), one
 * `chatbot_request.notify` outbox row per branch: the origin (`side:
 * ORIGIN`, its sale now MOVED) and the target (`side: TARGET`, the new sale),
 * next to the `sale.moved` event of that branch and with the same facts.
 * Recipients are resolved at delivery from the permissions held then:
 *
 *   - every active member holding `move:Sale` in that branch (by default the
 *     managers);
 *   - origin only: the cashier owning each origin till the money left (open
 *     or closed) — still an active member there — with an extra line when
 *     their till was already counted / closed (post-close correction).
 *
 * In-app only (no email); `requestId` null; one notice per move and branch
 * (`dedupKey` = the move's origin sale, unique per move), so a replayed row
 * never notifies twice. The payload stays small: this branch's sale id and
 * folio, both folios, both branch names (resolved at delivery), who and why.
 */
export const SALE_MOVED_NOTICE = 'SALE_MOVED';

/** The grant of the base audience, in the row's branch. */
export const SALE_MOVED_GRANTS: ReadonlyArray<readonly [string, string]> = [
  ['move', 'Sale'],
];

export type SaleMovedSide = 'ORIGIN' | 'TARGET';

export interface SaleMovedTillOwner {
  userId: string;
  /** Their till was counted / closed: the money left as a correction. */
  postClose: boolean;
}

/** What the producer writes (outbox payload). */
export interface SaleMovedNotice {
  type: typeof SALE_MOVED_NOTICE;
  side: SaleMovedSide;
  /** The move's origin sale (its identity; unique per move). */
  moveOriginSaleId: string;
  /** The sale of THIS row's branch (origin sale or new target sale). */
  saleId: string;
  originTenantId: string;
  originFolio: string | null;
  targetTenantId: string;
  targetFolio: string | null;
  movedByUserId: string;
  movedByName: string | null;
  reason: string;
  /** Origin only (empty for the target). */
  tillOwners: SaleMovedTillOwner[];
  dedupKey: string;
}

/** `payload` of the in-app notification (per person). */
export interface SaleMovedPayload {
  side: SaleMovedSide;
  saleId: string;
  saleFolio: string | null;
  originFolio: string | null;
  originBranchName: string | null;
  targetFolio: string | null;
  targetBranchName: string | null;
  movedByName: string | null;
  reason: string;
  tillOwner?: true;
  postCloseCorrection?: true;
}

export const saleMovedDedupKey = (moveOriginSaleId: string) =>
  `sale-moved:${moveOriginSaleId}`;

const isText = (value: unknown): value is string => typeof value === 'string';
const isTextOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

/** The outbox payload when it is a SALE_MOVED notice, else `null`. */
export function asSaleMovedNotice(payload: unknown): SaleMovedNotice | null {
  const notice = payload as Partial<SaleMovedNotice> | null;
  if (!notice || notice.type !== SALE_MOVED_NOTICE) return null;
  if (
    (notice.side !== 'ORIGIN' && notice.side !== 'TARGET') ||
    !isText(notice.moveOriginSaleId) ||
    !isText(notice.saleId) ||
    !isText(notice.originTenantId) ||
    !isTextOrNull(notice.originFolio) ||
    !isText(notice.targetTenantId) ||
    !isTextOrNull(notice.targetFolio) ||
    !isText(notice.movedByUserId) ||
    !isTextOrNull(notice.movedByName) ||
    !isText(notice.reason) ||
    !Array.isArray(notice.tillOwners) ||
    !notice.tillOwners.every(
      (owner) =>
        owner !== null &&
        typeof owner === 'object' &&
        isText((owner as SaleMovedTillOwner).userId) &&
        typeof (owner as SaleMovedTillOwner).postClose === 'boolean',
    ) ||
    !isText(notice.dedupKey)
  ) {
    throw new Error('malformed sale moved notice payload');
  }
  return notice as SaleMovedNotice;
}

export interface SaleMovedRecipient {
  userId: string;
  tillOwner: boolean;
  postClose: boolean;
}

/**
 * The people to notify: the grant holders, then the till owners who are
 * still active members (`members`), one entry per person (an owner of two
 * tills gets the correction line if either was closed).
 */
export function saleMovedRecipients(
  grantHolders: readonly string[],
  owners: readonly SaleMovedTillOwner[],
  members: ReadonlySet<string>,
): SaleMovedRecipient[] {
  const byUser = new Map<string, SaleMovedRecipient>();
  for (const userId of grantHolders)
    byUser.set(userId, { userId, tillOwner: false, postClose: false });
  for (const owner of owners) {
    if (!members.has(owner.userId)) continue;
    const current = byUser.get(owner.userId);
    byUser.set(owner.userId, {
      userId: owner.userId,
      tillOwner: true,
      postClose: (current?.postClose ?? false) || owner.postClose,
    });
  }
  return [...byUser.values()];
}

const part = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value : '—';

/** `title` / `body` of the in-app notice; an odd payload never throws. */
export function saleMovedNoticeText(payload: Partial<SaleMovedPayload>): {
  title: string;
  body: string;
} {
  const newFolio =
    typeof payload.targetFolio === 'string' && payload.targetFolio
      ? ` (folio nuevo ${payload.targetFolio})`
      : '';
  const parts = [
    `Venta ${part(payload.originFolio)} movida de ${part(payload.originBranchName)} a ${part(payload.targetBranchName)}${newFolio} por ${part(payload.movedByName)}`,
  ];
  if (typeof payload.reason === 'string' && payload.reason)
    parts.push(`Motivo: ${payload.reason}`);
  if (payload.tillOwner === true)
    parts.push(
      payload.postCloseCorrection === true
        ? 'El dinero salió de tu caja ya cortada: corrección posterior al corte (el corte no cambia).'
        : 'El dinero salió de tu caja.',
    );
  return {
    title:
      payload.side === 'TARGET'
        ? 'Venta movida desde otra sucursal'
        : 'Venta movida a otra sucursal',
    body: parts.join(' · '),
  };
}
