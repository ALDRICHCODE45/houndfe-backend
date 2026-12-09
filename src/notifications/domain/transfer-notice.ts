/**
 * branch-transfers / T2 (S10, doc 71 §10.4) — the staff notices of a branch
 * transfer:
 *
 * - `TRANSFER_SENT`: a transfer left the source; written for the DESTINATION
 *   sucursal, recipients = holders of `receive:BranchTransfer` there;
 * - `TRANSFER_RECEIVED_WITH_DIFFERENCES`: the destination received less than
 *   was sent; written for the SOURCE sucursal, recipients = holders of
 *   `send:BranchTransfer` there.
 *
 * They ride the request-notice pipeline like the backorder notices: the
 * producer writes one `chatbot_request.notify` outbox row with an explicit
 * tenantId on its own transaction, the consumer resolves recipients from the
 * permissions held at that moment. In-app only (no email); no request
 * (`requestId` null); small payload (folio, branch name, quantities).
 */
export const TRANSFER_SENT_NOTICE = 'TRANSFER_SENT';
export const TRANSFER_DIFFERENCES_NOTICE = 'TRANSFER_RECEIVED_WITH_DIFFERENCES';

export const TRANSFER_NOTICE_TYPES = [
  TRANSFER_SENT_NOTICE,
  TRANSFER_DIFFERENCES_NOTICE,
] as const;
export type TransferNoticeType = (typeof TRANSFER_NOTICE_TYPES)[number];

/** Grants of the recipients per type (all of them). */
export const TRANSFER_NOTICE_GRANTS: Readonly<
  Record<TransferNoticeType, ReadonlyArray<readonly [string, string]>>
> = {
  TRANSFER_SENT: [['receive', 'BranchTransfer']],
  TRANSFER_RECEIVED_WITH_DIFFERENCES: [['send', 'BranchTransfer']],
};

/** What the producer writes (outbox payload). */
export interface TransferNotice {
  type: TransferNoticeType;
  transferId: string;
  folio: string;
  /** The other sucursal (the source for SENT, the destination otherwise). */
  branchName: string;
  /** Units sent (SENT) or missing (differences). */
  quantity: number;
  dedupKey: string;
}

/** `payload` of the in-app notification. */
export type TransferNoticePayload = Omit<TransferNotice, 'type' | 'dedupKey'>;

/** One notice per transfer and type (both happen at most once). */
export const transferNoticeDedupKey = (
  type: TransferNoticeType,
  transferId: string,
) =>
  `${type === TRANSFER_SENT_NOTICE ? 'transfer-sent' : 'transfer-differences'}:${transferId}`;

export const isTransferNoticeType = (
  value: unknown,
): value is TransferNoticeType =>
  (TRANSFER_NOTICE_TYPES as readonly unknown[]).includes(value);

/** The outbox payload when it is a transfer notice, else `null`. */
export function asTransferNotice(payload: unknown): TransferNotice | null {
  const notice = payload as Partial<TransferNotice> | null;
  if (!notice || !isTransferNoticeType(notice.type)) return null;
  if (
    typeof notice.transferId !== 'string' ||
    typeof notice.folio !== 'string' ||
    typeof notice.branchName !== 'string' ||
    typeof notice.quantity !== 'number' ||
    typeof notice.dedupKey !== 'string'
  ) {
    throw new Error('malformed transfer notice payload');
  }
  return notice as TransferNotice;
}

/** Spanish number agreement: «1 unidad» / «Falta 1 unidad», plural otherwise. */
function quantityText(type: TransferNoticeType, quantity: number): string {
  const units = quantity === 1 ? '1 unidad' : `${quantity} unidades`;
  if (type === TRANSFER_SENT_NOTICE) return units;
  return `${quantity === 1 ? 'Falta' : 'Faltan'} ${units}`;
}

/** `title` / `body` of the in-app notice; an odd payload reads as empty parts. */
export function transferNoticeText(
  type: TransferNoticeType,
  payload: Partial<TransferNoticePayload>,
): { title: string; body: string } {
  const folio =
    typeof payload.folio === 'string' ? `Traspaso ${payload.folio}` : null;
  const branch =
    typeof payload.branchName === 'string' && payload.branchName
      ? type === TRANSFER_SENT_NOTICE
        ? `De ${payload.branchName}`
        : `En ${payload.branchName}`
      : null;
  const quantity =
    typeof payload.quantity === 'number'
      ? quantityText(type, payload.quantity)
      : null;
  return {
    title:
      type === TRANSFER_SENT_NOTICE
        ? 'Traspaso por recibir'
        : 'Traspaso recibido con diferencias',
    body: [folio, branch, quantity]
      .filter((part): part is string => part !== null)
      .join(' · '),
  };
}
