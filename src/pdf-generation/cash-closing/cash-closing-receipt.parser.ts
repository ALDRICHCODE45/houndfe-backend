/**
 * cash-register-closing / T5 — fail-closed parser for the closing envelope.
 *
 * The `CASH_APPLICATION` query returns `unknown`-ish JSON (`CashJson`). Before
 * a single peso reaches the PDF we prove EVERY field the frozen snapshot
 * contract requires, using explicit guards instead of `any` casts or
 * `?? 0` fallbacks:
 *
 *   - a missing/invalid amount fails closed (it is NEVER coerced to zero);
 *   - `null` stays `null` (an unverified cut is not a verified `0`);
 *   - ISO timestamp strings are kept verbatim (never re-parsed into `Date`);
 *   - negative differences are preserved as-is;
 *   - the envelope `sessionId`/`folio` must agree with the snapshot, so an
 *     adapter cannot mix one cut's header with another cut's body.
 *
 * On any violation the parser throws `CashClosingSnapshotParseError` with the
 * stable code `CASH_CLOSING_SNAPSHOT_INVALID`; the service maps that to a 500
 * (the cut exists but its frozen payload is corrupt — never render a guess).
 */
import {
  CASH_METHODS,
  type CashMethod,
  type CashHandoverKind,
} from '../../cash-register/domain/cash-register.types';
import type {
  CashClosingSnapshot,
  CashSnapshotChannelLine,
} from '../../cash-register/domain/cash-snapshot';
import type {
  CashClosingReceipt,
  CashClosingReceiptCorrectedChannel,
  CashClosingReceiptCorrection,
  CashClosingReceiptDeclarationNote,
  CashClosingReceiptDifferenceWithCorrections,
  CashClosingReceiptHandover,
  CashClosingReceiptManualMovement,
  CashClosingReceiptDriverHandover,
  CashClosingReceiptSale,
  CashClosingReceiptSaleStatus,
  CashClosingReceiptSnapshot,
} from './cash-closing-receipt.types';

export const CASH_CLOSING_SNAPSHOT_INVALID =
  'CASH_CLOSING_SNAPSHOT_INVALID' as const;

/** Raised when the frozen closing payload cannot be trusted. */
export class CashClosingSnapshotParseError extends Error {
  readonly code = CASH_CLOSING_SNAPSHOT_INVALID;

  constructor(
    readonly field: string,
    message = `Invalid cash closing snapshot at "${field}"`,
  ) {
    super(message);
    this.name = 'CashClosingSnapshotParseError';
  }
}

const HANDOVER_KINDS: readonly CashHandoverKind[] = ['WITHDRAWAL', 'FLOAT'];

function fail(field: string): never {
  throw new CashClosingSnapshotParseError(field);
}

function readObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return fail(field);
}

function readNonEmptyString(value: unknown, field: string): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }
  return fail(field);
}

/** Required domain field that may be `null` but never missing/invalid. */
function readNullableNonEmptyString(
  value: unknown,
  field: string,
): string | null {
  if (value === null) {
    return null;
  }
  return readNonEmptyString(value, field);
}

/** Optional presentation extra: absent/empty → `null`, never a guess. */
function readOptionalText(value: unknown, field: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0 ? value : null;
  }
  return fail(field);
}

function readInteger(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value;
  }
  return fail(field);
}

function readNullableInteger(value: unknown, field: string): number | null {
  if (value === null) {
    return null;
  }
  return readInteger(value, field);
}

function readIsoString(value: unknown, field: string): string {
  const text = readNonEmptyString(value, field);
  if (Number.isNaN(Date.parse(text))) {
    return fail(field);
  }
  return text;
}

function readNullableIsoString(value: unknown, field: string): string | null {
  if (value === null) {
    return null;
  }
  return readIsoString(value, field);
}

function readArray(value: unknown, field: string): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  return fail(field);
}

function readCashMethod(value: unknown, field: string): CashMethod {
  if (typeof value === 'string' && CASH_METHODS.includes(value as CashMethod)) {
    return value as CashMethod;
  }
  return fail(field);
}

function readHandoverKind(value: unknown, field: string): CashHandoverKind {
  if (
    typeof value === 'string' &&
    HANDOVER_KINDS.includes(value as CashHandoverKind)
  ) {
    return value as CashHandoverKind;
  }
  return fail(field);
}

function readJsonObject(value: string, field: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return fail(field);
  }
  return readObject(parsed, field);
}

function parseChannel(value: unknown, field: string): CashSnapshotChannelLine {
  const raw = readObject(value, field);
  return {
    channelKey: readNonEmptyString(raw.channelKey, `${field}.channelKey`),
    channelLabel: readNonEmptyString(raw.channelLabel, `${field}.channelLabel`),
    method: readCashMethod(raw.method, `${field}.method`),
    expectedCents: readInteger(raw.expectedCents, `${field}.expectedCents`),
    declaredCents: readInteger(raw.declaredCents, `${field}.declaredCents`),
    verifiedCents: readNullableInteger(
      raw.verifiedCents,
      `${field}.verifiedCents`,
    ),
    differenceCents: readInteger(
      raw.differenceCents,
      `${field}.differenceCents`,
    ),
  };
}

function parseHandover(
  value: unknown,
  field: string,
): CashClosingReceiptHandover {
  const raw = readObject(value, field);
  return {
    handoverId: readNonEmptyString(raw.handoverId, `${field}.handoverId`),
    kind: readHandoverKind(raw.kind, `${field}.kind`),
    declaredCents: readInteger(raw.declaredCents, `${field}.declaredCents`),
    receivedCents: readNullableInteger(
      raw.receivedCents,
      `${field}.receivedCents`,
    ),
    senderUserId: readNonEmptyString(raw.senderUserId, `${field}.senderUserId`),
    receiverUserId: readNullableNonEmptyString(
      raw.receiverUserId,
      `${field}.receiverUserId`,
    ),
    receiptActorUserId: readNullableNonEmptyString(
      raw.receiptActorUserId,
      `${field}.receiptActorUserId`,
    ),
    declaredAt: readIsoString(raw.declaredAt, `${field}.declaredAt`),
    receivedAt: readNullableIsoString(raw.receivedAt, `${field}.receivedAt`),
    // pdf-a4-redesign T2 — optional frozen display names; absent on
    // snapshots frozen before it (old snapshots still parse).
    senderName: readOptionalText(raw.senderName, `${field}.senderName`),
    receiverName: readOptionalText(raw.receiverName, `${field}.receiverName`),
    receiptActorName: readOptionalText(
      raw.receiptActorName,
      `${field}.receiptActorName`,
    ),
  };
}

/** Optional list frozen by a later version: absent → `[]`, malformed → fail. */
function readOptionalList<T>(
  value: unknown,
  field: string,
  parseItem: (item: unknown, itemField: string) => T,
): T[] {
  if (value === undefined || value === null) {
    return [];
  }
  return readArray(value, field).map((item, i) =>
    parseItem(item, `${field}[${i}]`),
  );
}

function parseDeclarationNote(
  value: unknown,
  field: string,
): CashClosingReceiptDeclarationNote {
  const raw = readObject(value, field);
  return {
    revision: readInteger(raw.revision, `${field}.revision`),
    notes: readNonEmptyString(raw.notes, `${field}.notes`),
    actorUserId: readNonEmptyString(raw.actorUserId, `${field}.actorUserId`),
    actorName: readOptionalText(raw.actorName, `${field}.actorName`),
    createdAt: readIsoString(raw.createdAt, `${field}.createdAt`),
  };
}

function parseSale(value: unknown, field: string): CashClosingReceiptSale {
  const raw = readObject(value, field);
  return {
    saleId: readNonEmptyString(raw.saleId, `${field}.saleId`),
    saleFolio: readOptionalText(raw.saleFolio, `${field}.saleFolio`),
    paymentsCents: readInteger(raw.paymentsCents, `${field}.paymentsCents`),
    changeCents: readInteger(raw.changeCents, `${field}.changeCents`),
    refundsCents: readInteger(raw.refundsCents, `${field}.refundsCents`),
    cashNetCents: readInteger(raw.cashNetCents, `${field}.cashNetCents`),
    firstOccurredAt: readIsoString(
      raw.firstOccurredAt,
      `${field}.firstOccurredAt`,
    ),
    // smoke SMOKE-03 — absent on lines frozen before it.
    saleStatus:
      raw.saleStatus === undefined
        ? null
        : readSaleStatus(raw.saleStatus, `${field}.saleStatus`),
    pendingRefundCents:
      raw.pendingRefundCents === undefined
        ? null
        : readInteger(raw.pendingRefundCents, `${field}.pendingRefundCents`),
    // move-sale / T2 — only on lines of a moved sale.
    ...(raw.movedOutCents === undefined
      ? {}
      : {
          movedOutCents: readInteger(
            raw.movedOutCents,
            `${field}.movedOutCents`,
          ),
        }),
    ...(raw.movedInCents === undefined
      ? {}
      : {
          movedInCents: readInteger(raw.movedInCents, `${field}.movedInCents`),
        }),
  };
}

function readSaleStatus(
  value: unknown,
  field: string,
): CashClosingReceiptSaleStatus {
  if (
    value === 'DRAFT' ||
    value === 'CONFIRMED' ||
    value === 'CANCELED' ||
    value === 'MOVED'
  ) {
    return value;
  }
  return fail(field);
}

function parseManualMovement(
  value: unknown,
  field: string,
): CashClosingReceiptManualMovement {
  const raw = readObject(value, field);
  if (raw.kind !== 'CASH_IN' && raw.kind !== 'CASH_OUT') {
    return fail(`${field}.kind`);
  }
  return {
    movementId: readNonEmptyString(raw.movementId, `${field}.movementId`),
    kind: raw.kind,
    deltaCents: readInteger(raw.deltaCents, `${field}.deltaCents`),
    reason: readOptionalText(raw.reason, `${field}.reason`),
    actorUserId: readNonEmptyString(raw.actorUserId, `${field}.actorUserId`),
    actorName: readOptionalText(raw.actorName, `${field}.actorName`),
    occurredAt: readIsoString(raw.occurredAt, `${field}.occurredAt`),
  };
}

function parseDriverHandover(
  value: unknown,
  field: string,
): CashClosingReceiptDriverHandover {
  const raw = readObject(value, field);
  return {
    movementId: readNonEmptyString(raw.movementId, `${field}.movementId`),
    handoverId: readNonEmptyString(raw.handoverId, `${field}.handoverId`),
    driverUserId: readNullableNonEmptyString(
      raw.driverUserId,
      `${field}.driverUserId`,
    ),
    driverName: readOptionalText(raw.driverName, `${field}.driverName`),
    receivedByUserId: readNonEmptyString(
      raw.receivedByUserId,
      `${field}.receivedByUserId`,
    ),
    receivedByName: readOptionalText(
      raw.receivedByName,
      `${field}.receivedByName`,
    ),
    expectedCents: readNullableInteger(
      raw.expectedCents,
      `${field}.expectedCents`,
    ),
    declaredCents: readNullableInteger(
      raw.declaredCents,
      `${field}.declaredCents`,
    ),
    receivedCents: readInteger(raw.receivedCents, `${field}.receivedCents`),
    occurredAt: readIsoString(raw.occurredAt, `${field}.occurredAt`),
  };
}

/** move-sale / T3 — one post-close correction (outside the snapshot). */
function parseCorrection(
  value: unknown,
  field: string,
): CashClosingReceiptCorrection {
  const raw = readObject(value, field);
  if (raw.kind !== 'SALE_MOVED_OUT') {
    return fail(`${field}.kind`);
  }
  const by = readObject(raw.by, `${field}.by`);
  const target =
    raw.target === null ? null : readObject(raw.target, `${field}.target`);
  return {
    movementId: readNonEmptyString(raw.movementId, `${field}.movementId`),
    kind: raw.kind,
    saleId: readNullableNonEmptyString(raw.saleId, `${field}.saleId`),
    saleFolio: readOptionalText(raw.saleFolio, `${field}.saleFolio`),
    target:
      target === null
        ? null
        : {
            tenantId: readNonEmptyString(
              target.tenantId,
              `${field}.target.tenantId`,
            ),
            branchName: readOptionalText(
              target.branchName,
              `${field}.target.branchName`,
            ),
            saleFolio: readOptionalText(
              target.saleFolio,
              `${field}.target.saleFolio`,
            ),
          },
    method: readCashMethod(raw.method, `${field}.method`),
    channelKey: readNonEmptyString(raw.channelKey, `${field}.channelKey`),
    channelLabel: readNonEmptyString(raw.channelLabel, `${field}.channelLabel`),
    amountCents: readInteger(raw.amountCents, `${field}.amountCents`),
    deltaCents: readInteger(raw.deltaCents, `${field}.deltaCents`),
    by: {
      userId: readNonEmptyString(by.userId, `${field}.by.userId`),
      name: readOptionalText(by.name, `${field}.by.name`),
    },
    at: readIsoString(raw.at, `${field}.at`),
    reason: readOptionalText(raw.reason, `${field}.reason`),
  };
}

function parseCorrectedChannel(
  value: unknown,
  field: string,
): CashClosingReceiptCorrectedChannel {
  const raw = readObject(value, field);
  return {
    channelKey: readNonEmptyString(raw.channelKey, `${field}.channelKey`),
    channelLabel: readNonEmptyString(raw.channelLabel, `${field}.channelLabel`),
    method: readCashMethod(raw.method, `${field}.method`),
    differenceCents: readInteger(
      raw.differenceCents,
      `${field}.differenceCents`,
    ),
    correctionsCents: readInteger(
      raw.correctionsCents,
      `${field}.correctionsCents`,
    ),
    differenceWithCorrectionsCents: readInteger(
      raw.differenceWithCorrectionsCents,
      `${field}.differenceWithCorrectionsCents`,
    ),
  };
}

/** move-sale / T3 — absent / null → null; malformed → fail closed. */
function parseDifferenceWithCorrections(
  value: unknown,
): CashClosingReceiptDifferenceWithCorrections | null {
  if (value === undefined || value === null) {
    return null;
  }
  const field = 'differenceWithCorrections';
  const raw = readObject(value, field);
  if (raw.informative !== true) {
    return fail(`${field}.informative`);
  }
  return {
    informative: true,
    expectedCashCents: readInteger(
      raw.expectedCashCents,
      `${field}.expectedCashCents`,
    ),
    correctionsCashCents: readInteger(
      raw.correctionsCashCents,
      `${field}.correctionsCashCents`,
    ),
    expectedCashWithCorrectionsCents: readInteger(
      raw.expectedCashWithCorrectionsCents,
      `${field}.expectedCashWithCorrectionsCents`,
    ),
    differenceCents: readInteger(
      raw.differenceCents,
      `${field}.differenceCents`,
    ),
    differenceWithCorrectionsCents: readInteger(
      raw.differenceWithCorrectionsCents,
      `${field}.differenceWithCorrectionsCents`,
    ),
    channels: readArray(raw.channels, `${field}.channels`).map((item, i) =>
      parseCorrectedChannel(item, `${field}.channels[${i}]`),
    ),
  };
}

function parseSnapshot(
  raw: Record<string, unknown>,
): CashClosingReceiptSnapshot {
  const core: Omit<CashClosingSnapshot, 'handovers'> & {
    handovers: CashClosingReceiptHandover[];
  } = {
    sessionId: readNonEmptyString(raw.sessionId, 'snapshot.sessionId'),
    tenantId: readNonEmptyString(raw.tenantId, 'snapshot.tenantId'),
    registerId: readNonEmptyString(raw.registerId, 'snapshot.registerId'),
    folio: readNonEmptyString(raw.folio, 'snapshot.folio'),
    cashierUserId: readNonEmptyString(
      raw.cashierUserId,
      'snapshot.cashierUserId',
    ),
    openingCents: readInteger(raw.openingCents, 'snapshot.openingCents'),
    expectedCents: readInteger(raw.expectedCents, 'snapshot.expectedCents'),
    declaredCents: readInteger(raw.declaredCents, 'snapshot.declaredCents'),
    verifiedCents: readNullableInteger(
      raw.verifiedCents,
      'snapshot.verifiedCents',
    ),
    verifierUserId: readNullableNonEmptyString(
      raw.verifierUserId,
      'snapshot.verifierUserId',
    ),
    channels: readArray(raw.channels, 'snapshot.channels').map((channel, i) =>
      parseChannel(channel, `snapshot.channels[${i}]`),
    ),
    handovers: readArray(raw.handovers, 'snapshot.handovers').map(
      (handover, i) => parseHandover(handover, `snapshot.handovers[${i}]`),
    ),
    countedAt: readIsoString(raw.countedAt, 'snapshot.countedAt'),
    verifiedAt: readNullableIsoString(raw.verifiedAt, 'snapshot.verifiedAt'),
    closedAt: readIsoString(raw.closedAt, 'snapshot.closedAt'),
    closedByUserId: readNonEmptyString(
      raw.closedByUserId,
      'snapshot.closedByUserId',
    ),
  };

  // A verified amount without an owning identity is contradictory — fail
  // closed instead of rendering an anonymous verification.
  if (core.verifiedCents !== null && core.verifierUserId === null) {
    return fail('snapshot.verifierUserId');
  }

  return {
    ...core,
    registerName: readOptionalText(raw.registerName, 'snapshot.registerName'),
    cashierName: readOptionalText(raw.cashierName, 'snapshot.cashierName'),
    verifierName: readOptionalText(raw.verifierName, 'snapshot.verifierName'),
    closedByName: readOptionalText(raw.closedByName, 'snapshot.closedByName'),
    declarationNotes: readOptionalText(
      raw.declarationNotes,
      'snapshot.declarationNotes',
    ),
    // audit-fixes CAJA-08 / CAJA-11 — absent on older snapshots.
    declarationNoteHistory: readOptionalList(
      raw.declarationNoteHistory,
      'snapshot.declarationNoteHistory',
      parseDeclarationNote,
    ),
    sales:
      raw.sales === undefined
        ? null
        : readOptionalList(raw.sales, 'snapshot.sales', parseSale),
    manualMovements:
      raw.manualMovements === undefined
        ? null
        : readOptionalList(
            raw.manualMovements,
            'snapshot.manualMovements',
            parseManualMovement,
          ),
    // audit-decisions-r2 S9 — absent on snapshots frozen before it.
    driverHandovers:
      raw.driverHandovers === undefined
        ? null
        : readOptionalList(
            raw.driverHandovers,
            'snapshot.driverHandovers',
            parseDriverHandover,
          ),
    verificationNotes: readOptionalText(
      raw.verificationNotes,
      'snapshot.verificationNotes',
    ),
    closingNotes: readOptionalText(raw.closingNotes, 'snapshot.closingNotes'),
    // cash-redesign-reads T2 — absent on snapshots frozen before it.
    openedAt:
      raw.openedAt === undefined
        ? null
        : readNullableIsoString(raw.openedAt, 'snapshot.openedAt'),
  };
}

/**
 * Validate the `{ id, sessionId, folio, createdAt, snapshot }` envelope into a
 * trusted `CashClosingReceipt`. `snapshot` may arrive as a JSON object or as a
 * JSON-encoded string; both are validated identically.
 */
export function parseCashClosingReceipt(value: unknown): CashClosingReceipt {
  const root = readObject(value, 'closing');
  const id = readNonEmptyString(root.id, 'id');
  const sessionId = readNonEmptyString(root.sessionId, 'sessionId');
  const folio = readNonEmptyString(root.folio, 'folio');
  const createdAt = readIsoString(root.createdAt, 'createdAt');

  const rawSnapshot = root.snapshot;
  const snapshotObject =
    typeof rawSnapshot === 'string'
      ? readJsonObject(rawSnapshot, 'snapshot')
      : readObject(rawSnapshot, 'snapshot');

  const snapshot = parseSnapshot(snapshotObject);

  if (snapshot.sessionId !== sessionId) {
    return fail('sessionId');
  }
  if (snapshot.folio !== folio) {
    return fail('folio');
  }

  return {
    id,
    sessionId,
    folio,
    createdAt,
    snapshot,
    // move-sale / T3 — outside the frozen snapshot; absent on older reads.
    postCloseCorrections: readOptionalList(
      root.postCloseCorrections,
      'postCloseCorrections',
      parseCorrection,
    ),
    differenceWithCorrections: parseDifferenceWithCorrections(
      root.differenceWithCorrections,
    ),
  };
}
