/**
 * DOMAIN POLICY: cash-register movements (T1/S6,S8).
 *
 * Sign and source are derived from the movement kind, never from the caller:
 *   - SALE_PAYMENT      positive, source PAYMENT (one per payment id)
 *   - SALE_CHANGE       negative CASH, source SALE (one per sale id)
 *   - REFUND_SETTLEMENT negative, source REFUND (actual settlement only)
 *   - CASH_IN           positive CASH, source MANUAL, reason required
 *   - CASH_OUT          negative CASH, source MANUAL, reason required
 *   - DRIVER_HANDOVER   positive CASH, source DRIVER_HANDOVER (one per
 *                       received driver handover; audit-decisions-r2 S9)
 *   - SALE_MOVED_OUT    negative, any non-CREDIT method, source SALE_MOVE_OUT
 *   - SALE_MOVED_IN     positive, any non-CREDIT method, source SALE_MOVE_IN
 *                       (move-sale doc 79 §6: unlike CASH_IN / CASH_OUT they
 *                       are not cash-only; CREDIT never reaches a CashMethod)
 *
 * move-sale / T3 — `afterClose` (a correction booked after the cut was
 * frozen or closed) only on a SALE_MOVED_OUT (`assertValidCashMovement`,
 * mirrored by the DB CHECK "cash_movements_after_close_kind") and only into a
 * frozen / closed session (`assertAfterCloseSession`).
 *
 * This blocks arbitrary credit/source injection through manual endpoints and
 * gives `sourceType` + `sourceId` as the replay/idempotency key (the adapter
 * scopes it per tenant; `kind` is derived, never part of the key).
 */
import {
  addCents,
  assertNonNegativeCents,
  assertStorageRangeCents,
} from './cash-money';
import { CASH_RULE_CODES, cashRuleViolation } from './cash-register.errors';
import type {
  CashChannel,
  CashMethod,
  CashMovement,
  CashMovementKind,
  CashSession,
  CashSourceType,
} from './cash-register.types';
import { assertNonEmptyText, isNonEmptyText } from './cash-guards';
import { assertOperationalWriteAllowed, isFrozen } from './cash-session.policy';

export type CashMovementSign = 'POSITIVE' | 'NEGATIVE';

export const CASH_MOVEMENT_SIGNS: Readonly<
  Record<CashMovementKind, CashMovementSign>
> = {
  SALE_PAYMENT: 'POSITIVE',
  SALE_CHANGE: 'NEGATIVE',
  REFUND_SETTLEMENT: 'NEGATIVE',
  CASH_IN: 'POSITIVE',
  CASH_OUT: 'NEGATIVE',
  DRIVER_HANDOVER: 'POSITIVE',
  SALE_MOVED_OUT: 'NEGATIVE',
  SALE_MOVED_IN: 'POSITIVE',
};

export const CASH_MOVEMENT_SOURCES: Readonly<
  Record<CashMovementKind, CashSourceType>
> = {
  SALE_PAYMENT: 'PAYMENT',
  SALE_CHANGE: 'SALE',
  REFUND_SETTLEMENT: 'REFUND',
  CASH_IN: 'MANUAL',
  CASH_OUT: 'MANUAL',
  DRIVER_HANDOVER: 'DRIVER_HANDOVER',
  SALE_MOVED_OUT: 'SALE_MOVE_OUT',
  SALE_MOVED_IN: 'SALE_MOVE_IN',
};

export function assertValidCashMovement(movement: CashMovement): void {
  assertNonEmptyText(movement.sessionId, 'sessionId');
  assertNonEmptyText(movement.sourceId, 'sourceId');
  assertNonEmptyText(movement.channelKey, 'channelKey');
  assertNonEmptyText(movement.channelLabel, 'channelLabel');
  assertStorageRangeCents(movement.deltaCents, 'deltaCents');
  if (movement.deltaCents === 0) {
    throw cashRuleViolation(
      CASH_RULE_CODES.MOVEMENT_ZERO_DELTA,
      'a cash movement must change the balance',
      { kind: movement.kind, sourceId: movement.sourceId },
    );
  }
  const sign = CASH_MOVEMENT_SIGNS[movement.kind];
  const signViolated =
    sign === 'POSITIVE' ? movement.deltaCents < 0 : movement.deltaCents > 0;
  if (signViolated) {
    throw cashRuleViolation(
      CASH_RULE_CODES.MOVEMENT_SIGN_INVALID,
      `${movement.kind} must be ${sign.toLowerCase()}`,
      { kind: movement.kind, deltaCents: movement.deltaCents },
    );
  }
  const expectedSource = CASH_MOVEMENT_SOURCES[movement.kind];
  if (movement.sourceType !== expectedSource) {
    throw cashRuleViolation(
      CASH_RULE_CODES.MOVEMENT_SOURCE_MISMATCH,
      `${movement.kind} cannot be sourced from ${movement.sourceType}`,
      {
        kind: movement.kind,
        sourceType: movement.sourceType,
        expectedSource,
      },
    );
  }
  if (movement.afterClose === true && movement.kind !== 'SALE_MOVED_OUT') {
    throw cashRuleViolation(
      CASH_RULE_CODES.AFTER_CLOSE_NOT_ALLOWED,
      'only a moved sale leaving a closed till is a post-close correction',
      { kind: movement.kind },
    );
  }
  if (movement.kind === 'SALE_CHANGE' && movement.method !== 'CASH') {
    throw cashRuleViolation(
      CASH_RULE_CODES.CHANGE_NOT_CASH,
      'customer change is always physical cash',
      { method: movement.method },
    );
  }
  if (movement.kind === 'DRIVER_HANDOVER' && movement.method !== 'CASH') {
    throw cashRuleViolation(
      CASH_RULE_CODES.MANUAL_MOVEMENT_NOT_CASH,
      'a driver cash handover is always physical cash',
      { kind: movement.kind, method: movement.method },
    );
  }
  if (expectedSource === 'MANUAL') {
    if (movement.method !== 'CASH') {
      throw cashRuleViolation(
        CASH_RULE_CODES.MANUAL_MOVEMENT_NOT_CASH,
        'manual cash movements must be physical cash',
        { kind: movement.kind, method: movement.method },
      );
    }
    if (!isNonEmptyText(movement.reason)) {
      throw cashRuleViolation(
        CASH_RULE_CODES.MOVEMENT_REASON_REQUIRED,
        'manual cash movements require a reason',
        { kind: movement.kind },
      );
    }
  }
}

/**
 * move-sale / T3 (doc 79 §6) — where a movement may be written: a post-close
 * correction (`afterClose`) only into a frozen (counting / submitted) or
 * closed session, never an operational one; any other movement only into an
 * operational session (OPEN, not frozen). The closing snapshot of that
 * session is never rewritten: the correction is read beside it.
 */
export function assertAfterCloseSession(
  movement: CashMovement,
  session: CashSession,
): void {
  if (movement.afterClose !== true) {
    assertOperationalWriteAllowed(session);
    return;
  }
  if (movement.kind !== 'SALE_MOVED_OUT' || !isFrozen(session)) {
    throw cashRuleViolation(
      CASH_RULE_CODES.AFTER_CLOSE_NOT_ALLOWED,
      'a post-close correction goes only into a counted or closed till',
      {
        kind: movement.kind,
        sessionId: session.id,
        status: session.status,
      },
    );
  }
}

/** Movements are bound by session identity, never by an effective timestamp. */
export function assertMovementBelongsToSession(
  movement: CashMovement,
  sessionId: string,
): void {
  assertNonEmptyText(sessionId, 'sessionId');
  if (movement.sessionId !== sessionId) {
    throw cashRuleViolation(
      CASH_RULE_CODES.MOVEMENT_SESSION_MISMATCH,
      'cash movement does not belong to the target session',
      { movementSessionId: movement.sessionId, sessionId },
    );
  }
}

export function assertMovementSourceUnique(input: {
  readonly existing: readonly CashMovement[];
  readonly candidate: CashMovement;
}): void {
  for (const existing of input.existing) {
    if (
      existing.sourceType === input.candidate.sourceType &&
      existing.sourceId === input.candidate.sourceId
    ) {
      throw cashRuleViolation(
        CASH_RULE_CODES.MOVEMENT_DUPLICATE_SOURCE,
        'cash movement source already recorded',
        {
          sourceType: input.candidate.sourceType,
          sourceId: input.candidate.sourceId,
        },
      );
    }
  }
}

export interface PlanChangeMovementInput {
  readonly sessionId: string;
  readonly saleId: string;
  readonly changeDueCents: number;
  readonly channel: CashChannel;
}

/**
 * Plan the single negative CASH change movement for one charge. Returns
 * `null` when there is no change. `sourceId` is the sale id, so replaying the
 * same charge cannot produce two change events.
 */
export function planChangeMovement(
  input: PlanChangeMovementInput,
): CashMovement | null {
  assertNonEmptyText(input.sessionId, 'sessionId');
  assertNonEmptyText(input.saleId, 'saleId');
  assertNonNegativeCents(input.changeDueCents, 'changeDueCents');
  assertStorageRangeCents(input.changeDueCents, 'changeDueCents');
  if (input.changeDueCents === 0) {
    return null;
  }
  if (input.channel.method !== 'CASH') {
    throw cashRuleViolation(
      CASH_RULE_CODES.CHANGE_NOT_CASH,
      'customer change is always physical cash',
      { method: input.channel.method },
    );
  }
  const change: CashMovement = {
    sessionId: input.sessionId,
    deltaCents: -input.changeDueCents,
    method: 'CASH',
    channelKey: input.channel.channelKey,
    channelLabel: input.channel.channelLabel,
    kind: 'SALE_CHANGE',
    sourceType: 'SALE',
    sourceId: input.saleId,
  };
  assertValidCashMovement(change);
  return change;
}

export interface PlanDriverHandoverMovementInput {
  readonly sessionId: string;
  readonly handoverId: string;
  readonly receivedCents: number;
  /** The pooled cash channel (`POOLED_CASH_CHANNEL`). */
  readonly cashChannel: CashChannel;
}

/**
 * audit-decisions-r2 / T7 (S9) — the single positive CASH movement of a
 * received driver handover (pooled cash channel). `sourceId` is the handover
 * id, so a replayed receipt can never count the money twice. A zero receipt
 * moves no money and returns `null` (the CHECK forbids a zero delta).
 */
export function planDriverHandoverMovement(
  input: PlanDriverHandoverMovementInput,
): CashMovement | null {
  assertNonEmptyText(input.sessionId, 'sessionId');
  assertNonEmptyText(input.handoverId, 'handoverId');
  assertNonNegativeCents(input.receivedCents, 'receivedCents');
  assertStorageRangeCents(input.receivedCents, 'receivedCents');
  if (input.receivedCents === 0) {
    return null;
  }
  const movement: CashMovement = {
    sessionId: input.sessionId,
    deltaCents: input.receivedCents,
    method: 'CASH',
    channelKey: input.cashChannel.channelKey,
    channelLabel: input.cashChannel.channelLabel,
    kind: 'DRIVER_HANDOVER',
    sourceType: 'DRIVER_HANDOVER',
    sourceId: input.handoverId,
  };
  assertValidCashMovement(movement);
  return movement;
}

export interface CashChargePaymentInput {
  readonly paymentId: string;
  readonly method: CashMethod;
  readonly amountCents: number;
  readonly channel: CashChannel;
}

export interface PlanChargeMovementsInput {
  readonly sessionId: string;
  readonly saleId: string;
  readonly payments: readonly CashChargePaymentInput[];
  readonly changeDueCents: number;
  readonly cashChannel: CashChannel;
}

/**
 * Plan the tender movements and the single change movement for one charge.
 * Tender uses the payment id as source so each payment records once.
 */
export function planChargeMovements(
  input: PlanChargeMovementsInput,
): readonly CashMovement[] {
  assertNonEmptyText(input.sessionId, 'sessionId');
  assertNonEmptyText(input.saleId, 'saleId');
  const movements: CashMovement[] = [];
  for (const payment of input.payments) {
    assertNonEmptyText(payment.paymentId, 'paymentId');
    assertNonNegativeCents(payment.amountCents, 'amountCents');
    assertStorageRangeCents(payment.amountCents, 'amountCents');
    if (payment.channel.method !== payment.method) {
      throw cashRuleViolation(
        CASH_RULE_CODES.CHANNEL_METHOD_MISMATCH,
        'payment channel does not match the payment method',
        { method: payment.method, channelMethod: payment.channel.method },
      );
    }
    const tender: CashMovement = {
      sessionId: input.sessionId,
      deltaCents: payment.amountCents,
      method: payment.method,
      channelKey: payment.channel.channelKey,
      channelLabel: payment.channel.channelLabel,
      kind: 'SALE_PAYMENT',
      sourceType: 'PAYMENT',
      sourceId: payment.paymentId,
    };
    assertValidCashMovement(tender);
    movements.push(tender);
  }
  const change = planChangeMovement({
    sessionId: input.sessionId,
    saleId: input.saleId,
    changeDueCents: input.changeDueCents,
    channel: input.cashChannel,
  });
  if (change) {
    movements.push(change);
  }
  return movements;
}

export interface ExpectedCashInput {
  readonly openingCents: number;
  readonly movements: readonly CashMovement[];
}

/**
 * Expected cash = opening fund once + every physical CASH delta. Opening is
 * only ever an attribute of the session (there is no OPENING movement kind),
 * so it cannot be counted twice. Non-cash channels never affect the drawer.
 *
 * move-sale (doc 79 §6): SALE_MOVED_OUT / SALE_MOVED_IN cash of an OPEN
 * session counts (the record of the money moves with the sale; the person
 * makes the physical cash follow it). A correction booked after the close
 * (`afterClose`) never changes the expected cash of that cut.
 */
export function expectedCashCents(input: ExpectedCashInput): number {
  assertNonNegativeCents(input.openingCents, 'openingCents');
  assertStorageRangeCents(input.openingCents, 'openingCents');
  let cashDelta = 0;
  for (const movement of input.movements) {
    assertValidCashMovement(movement);
    if (movement.method !== 'CASH' || movement.afterClose === true) {
      continue;
    }
    cashDelta = addCents(cashDelta, movement.deltaCents, 'cashDeltaCents');
  }
  return addCents(input.openingCents, cashDelta, 'expectedCashCents');
}
