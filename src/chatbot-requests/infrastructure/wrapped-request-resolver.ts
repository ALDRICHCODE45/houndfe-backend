/**
 * Adapter from the common `resolve` command to the existing resolve use cases
 * (unit 3; contract §2.1, §12.6). Each one runs inside the caller's READ
 * COMMITTED transaction with its own `expectedVersion = 1` (R4) and the staff
 * Idempotency-Key as its `resolutionRequestId`, under `suppressLegacyClose`
 * because the application already closed the common requests.
 *
 * The old use cases' typed errors become the staff error envelope; anything
 * unknown is rethrown (500), never disguised.
 *
 * shipping-support-policy / T5b: SHIPPING_CHARGE resolves through the same T5
 * repository `resolve` as `POST /shipping-charge-decisions/:id/resolve`
 * (re-priced, signed quote, approved cost/support, `resolutionRequestHash`),
 * so `GET /chatbot-api/human-decisions/:id` reads the same status, version,
 * resolution and `applyBefore`. Its approval is signed by `prepare`, before
 * the command's transaction; the quote engine's codes keep their status and
 * details (`SHIPPING_CHARGE_OUT_OF_RANGE {costCents}`, …).
 *
 * bot-sale-cancel / T2 (S9): CANCELLATION resolves through
 * `SalesService.resolveBotCancellation` (APPROVE runs the cancellation,
 * REJECT keeps the order); its refusals (a sale shipped meanwhile, a refused
 * deduction list) become the staff envelope with the same codes as the POS.
 * T2 verifier follow-up: a CANCELLATION of a sale already CANCELED is not
 * resolved: `closeIfStale` closes it CANCELLED (SALE_CANCELED) instead.
 */
import { HttpException, Inject, Injectable } from '@nestjs/common';
import {
  BusinessRuleViolationError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  DeliveryZoneError,
  type DeliveryZoneErrorCode,
} from '../../delivery-zones/domain/delivery-zone.repository';
import {
  APPROVE_DELIVERY_ZONE,
  DELIVERY_ZONE_VALIDATION_REPOSITORY,
  REJECT_DELIVERY_ZONE,
  type IDeliveryZoneValidationRepository,
} from '../../delivery-zones/domain/delivery-zone-validation.repository';
import {
  HUMAN_DECISION_REVIEW_RESOLVE_REPOSITORY,
  HumanDecisionReviewResolveError,
  type HumanDecisionReviewResolveErrorCode,
  type HumanDecisionReviewResolveResult,
  type ResolveHumanDecisionCommand,
} from '../../human-decisions/domain/human-decision-review-resolve.repository';
import {
  SHIPPING_CHARGE_REPOSITORY,
  type IShippingChargeRepository,
  type PreparedShippingChargeApproval,
  ShippingChargeError,
} from '../../human-decisions/domain/shipping-charge.repository';
import {
  APPROVE_SHIPPING_CHARGE,
  REJECT_SHIPPING_CHARGE,
  type ShippingChargeResolveRequest,
} from '../../human-decisions/domain/shipping-charge-resolve.request';
import { ReceiptReviewService } from '../../sales/review/receipt-review.service';
import { SalesService } from '../../sales/sales.service';
import { RefundDeductionError } from '../../sales/domain/refund-deductions';
import { deductionErrorStatus } from '../../sales/refunds/cancel-refund-policy';
import {
  ChatbotRequestCommandError,
  type ChatbotRequestResolver,
  type ChatbotRequestRow,
  type WrappedResolveInput,
} from '../application/chatbot-request-commands.service';
import type { StaffActor } from '../domain/chatbot-request.commands';
import { lockRequestRow } from './chatbot-request-writes';
import { ChatbotRequestWrapper } from './chatbot-request-wrapper';
import { shippingChargeCommandError } from './shipping-charge-command-error';

/** The ambient-transaction entry point of the human-decision resolve use case. */
export interface AmbientHumanDecisionResolver {
  resolveInAmbientTransaction(
    command: ResolveHumanDecisionCommand,
  ): Promise<HumanDecisionReviewResolveResult>;
}

type SharedCode =
  | HumanDecisionReviewResolveErrorCode
  | DeliveryZoneErrorCode
  | 'DELIVERY_ZONE_VALIDATION_NOT_FOUND';

/** Shared mapping of the old error codes; `undefined` means "not mine". */
function mapCode(code: string): ChatbotRequestCommandError | undefined {
  switch (code as SharedCode) {
    case 'NOT_FOUND':
    case 'DELIVERY_ZONE_VALIDATION_NOT_FOUND':
      return new ChatbotRequestCommandError('NOT_FOUND', 404);
    case 'UNAUTHORIZED':
      return new ChatbotRequestCommandError('UNAUTHORIZED', 401);
    case 'FORBIDDEN':
      return new ChatbotRequestCommandError('FORBIDDEN', 403);
    case 'VERSION_CONFLICT':
      return new ChatbotRequestCommandError('VERSION_CONFLICT', 409);
    case 'IDEMPOTENCY_CONFLICT':
      return new ChatbotRequestCommandError('IDEMPOTENCY_CONFLICT', 409);
    case 'ALREADY_RESOLVED':
      return new ChatbotRequestCommandError('REQUEST_CLOSED', 409);
    default:
      return undefined;
  }
}

function translate(error: unknown): Error {
  if (
    error instanceof HumanDecisionReviewResolveError ||
    error instanceof DeliveryZoneError ||
    error instanceof ShippingChargeError
  ) {
    return mapCode(error.code) ?? error;
  }
  // bot-sale-cancel / T2 — APPROVE_CANCELLATION refusals.
  if (error instanceof RefundDeductionError) {
    return new ChatbotRequestCommandError(
      error.code === 'REFUND_DEDUCTION_INVALID'
        ? 'VALIDATION_ERROR'
        : error.code,
      deductionErrorStatus(error) as 400 | 403 | 422,
      undefined,
      error.details,
    );
  }
  if (error instanceof HttpException) {
    const body = error.getResponse() as {
      error?: unknown;
      details?: { shipmentId?: unknown };
    };
    if (body?.error === 'SHIPMENT_ACTIVE') {
      return new ChatbotRequestCommandError('SHIPMENT_ACTIVE', 409, undefined, {
        shipmentId: body.details?.shipmentId ?? null,
      });
    }
  }
  if (error instanceof BusinessRuleViolationError) {
    if (
      error.code === 'SALE_NOT_CANCELLABLE' ||
      error.code === 'SALE_DELIVERED_CANNOT_CANCEL'
    ) {
      return new ChatbotRequestCommandError(error.code, 409);
    }
    if (error.code === 'RECEIPT_NOT_ACTIONABLE') {
      return new ChatbotRequestCommandError('REQUEST_CLOSED', 409);
    }
    if (error.code === 'SALE_NOT_REVIEWABLE') {
      return new ChatbotRequestCommandError('ACTION_NOT_ALLOWED', 422);
    }
  }
  if (error instanceof InvalidArgumentError) {
    return new ChatbotRequestCommandError('VALIDATION_ERROR', 400);
  }
  return error instanceof Error ? error : new Error('resolve failed');
}

@Injectable()
export class WrappedRequestResolver implements ChatbotRequestResolver {
  constructor(
    @Inject(HUMAN_DECISION_REVIEW_RESOLVE_REPOSITORY)
    private readonly decisions: AmbientHumanDecisionResolver,
    @Inject(DELIVERY_ZONE_VALIDATION_REPOSITORY)
    private readonly validations: IDeliveryZoneValidationRepository,
    private readonly receipts: ReceiptReviewService,
    private readonly wrapper: ChatbotRequestWrapper,
    private readonly tenantPrisma: TenantPrismaService,
    @Inject(SHIPPING_CHARGE_REPOSITORY)
    private readonly shippingCharges: IShippingChargeRepository,
    private readonly sales: SalesService,
  ) {}

  async resolve(input: WrappedResolveInput): Promise<void> {
    try {
      await this.wrapper.suppressLegacyClose(() => this.dispatch(input));
    } catch (error) {
      if (
        input.action.type === 'APPROVE_SHIPPING_CHARGE' ||
        input.action.type === 'REJECT_SHIPPING_CHARGE'
      ) {
        const shipping = shippingChargeCommandError(error);
        if (shipping) throw shipping;
      }
      throw translate(error);
    }
  }

  /**
   * T5b: signs a SHIPPING_CHARGE approval before the command's transaction
   * (the re-pricing opens its own snapshot transaction and may call carriers,
   * so it cannot run inside it). Unlocked read of the link; a row that is not
   * a PENDING SHIPPING_CHARGE review yields nothing (the transaction then
   * answers its own 404 / 409 / 422). Typed failures leave in the staff
   * envelope, like those of `resolve`.
   */
  async prepare(input: {
    requestId: string;
    action: WrappedResolveInput['action'];
    resolutionKey: string;
  }): Promise<PreparedShippingChargeApproval | null> {
    try {
      return await this.prepareShippingCharge(input);
    } catch (error) {
      throw shippingChargeCommandError(error) ?? translate(error);
    }
  }

  /**
   * bot-sale-cancel / T2 verifier follow-up — a CANCELLATION request whose
   * sale is already CANCELED (left open by a legacy race) is neither
   * approved (it would 409 forever) nor rejected (a wrong
   * `sale.cancel_rejected`): it closes CANCELLED (`SALE_CANCELED`) by the
   * system and the command answers the closed request. The caller holds the
   * sale's cancel lock and the request row. Null for anything else.
   */
  async closeIfStale(input: {
    row: ChatbotRequestRow;
    actor: StaffActor;
  }): Promise<ChatbotRequestRow | null> {
    const { row, actor } = input;
    if (row.subtype !== 'CANCELLATION' || !row.saleCancellationRequestId) {
      return null;
    }
    const tx = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const wrapped = await tx.saleCancellationRequest.findFirst({
      where: { tenantId, id: row.saleCancellationRequestId },
      select: { saleId: true },
    });
    if (!wrapped) return null;
    const closed = await this.sales.closeCancellationRequestsOfCanceled(
      wrapped.saleId,
      [row],
      actor.userId,
    );
    return closed ? lockRequestRow(tx, tenantId, row.id) : null;
  }

  private async prepareShippingCharge(input: {
    requestId: string;
    action: WrappedResolveInput['action'];
    resolutionKey: string;
  }): Promise<PreparedShippingChargeApproval | null> {
    if (input.action.type !== 'APPROVE_SHIPPING_CHARGE') return null;
    const row = await this.tenantPrisma.getClient().chatbotRequest.findFirst({
      where: {
        id: input.requestId,
        tenantId: this.tenantPrisma.getTenantId(),
        subtype: 'SHIPPING_CHARGE',
      },
      select: { shippingChargeRequestId: true },
    });
    if (!row?.shippingChargeRequestId) return null;
    return this.shippingCharges.prepareApproval(
      row.shippingChargeRequestId,
      shippingChargeRequest(input.action, input.resolutionKey),
    );
  }

  private async dispatch({
    row,
    action,
    actor,
    actorIsSuperAdmin,
    resolutionKey,
    prepared,
    actorCanEditRefundDeductions,
  }: WrappedResolveInput): Promise<void> {
    const who = { actorUserId: actor.userId, actorIsSuperAdmin };
    switch (action.type) {
      case 'PROVIDE_RESTOCK_ESTIMATE':
      case 'REPORT_RESTOCK_ESTIMATE_UNAVAILABLE':
      case 'PROVIDE_EXPIRATION_TEXT':
      case 'REPORT_EXPIRATION_UNAVAILABLE': {
        const base = {
          decisionId: this.required(row.humanDecisionId),
          expectedVersion: 1,
          resolutionRequestId: resolutionKey,
          ...who,
        };
        const { type, ...fields } = action;
        await this.decisions.resolveInAmbientTransaction({
          ...base,
          action: type,
          ...fields,
        } as ResolveHumanDecisionCommand);
        return;
      }
      case 'APPROVE_DELIVERY_ZONE':
      case 'REJECT_DELIVERY_ZONE': {
        const base = {
          validationId: await this.validationOf(row.deliveryZoneRequestId),
          expectedVersion: 1,
          resolutionRequestId: resolutionKey,
          ...who,
        };
        await this.validations.resolve(
          action.type === 'APPROVE_DELIVERY_ZONE'
            ? {
                ...base,
                action: APPROVE_DELIVERY_ZONE,
                settings: action.settings,
              }
            : { ...base, action: REJECT_DELIVERY_ZONE },
        );
        return;
      }
      case 'APPROVE_SHIPPING_CHARGE':
      case 'REJECT_SHIPPING_CHARGE': {
        await this.shippingCharges.resolve(
          {
            id: this.required(row.shippingChargeRequestId ?? null),
            request: shippingChargeRequest(action, resolutionKey),
            actorUserId: actor.userId,
          },
          (prepared as PreparedShippingChargeApproval | null | undefined) ??
            null,
        );
        return;
      }
      case 'APPROVE_CANCELLATION':
      case 'REJECT_CANCELLATION': {
        const base = {
          requestId: row.id,
          requestFolio: row.folio,
          saleCancellationRequestId: this.required(
            row.saleCancellationRequestId ?? null,
          ),
        };
        await this.sales.resolveBotCancellation(
          action.type === 'APPROVE_CANCELLATION'
            ? {
                ...base,
                action: 'APPROVE',
                actorUserId: actor.userId,
                canEditDeductions: actorCanEditRefundDeductions === true,
                ...(action.deductions !== undefined
                  ? { deductions: action.deductions }
                  : {}),
                ...(action.removedDeductions !== undefined
                  ? { removedDeductions: action.removedDeductions }
                  : {}),
              }
            : {
                ...base,
                action: 'REJECT',
                customerReason: action.customerReason,
              },
        );
        return;
      }
      case 'CONFIRM_RECEIPT':
      case 'REJECT_RECEIPT': {
        const receiptId = this.required(row.receiptEvidenceId);
        const saleId = await this.saleOf(receiptId);
        if (action.type === 'CONFIRM_RECEIPT') {
          await this.receipts.confirm(
            saleId,
            receiptId,
            actor.userId,
            { amountCents: action.amountCents },
            resolutionKey,
          );
        } else {
          await this.receipts.reject(saleId, receiptId, actor.userId, {
            reason: action.reason,
            customerReason: action.customerReason,
          });
        }
        return;
      }
    }
  }

  private required(id: string | null): string {
    if (id === null) throw new Error('wrapped request without its wrapped row');
    return id;
  }

  private async validationOf(requestId: string | null): Promise<string> {
    const row = await this.tenantPrisma
      .getClient()
      .deliveryZoneRequest.findFirst({
        where: {
          id: this.required(requestId),
          tenantId: this.tenantPrisma.getTenantId(),
        },
        select: { validationId: true },
      });
    if (!row?.validationId) {
      throw new ChatbotRequestCommandError('NOT_FOUND', 404);
    }
    return row.validationId;
  }

  private async saleOf(receiptId: string): Promise<string> {
    const row = await this.tenantPrisma.getClient().receiptEvidence.findFirst({
      where: { id: receiptId, tenantId: this.tenantPrisma.getTenantId() },
      select: { saleId: true },
    });
    if (!row) throw new ChatbotRequestCommandError('NOT_FOUND', 404);
    return row.saleId;
  }
}

/**
 * The T5 resolve request of an inbox action: `expectedVersion = 1` of the
 * review (R4) and the staff Idempotency-Key as its `resolutionRequestId`.
 */
function shippingChargeRequest(
  action: Extract<
    WrappedResolveInput['action'],
    { type: 'APPROVE_SHIPPING_CHARGE' | 'REJECT_SHIPPING_CHARGE' }
  >,
  resolutionKey: string,
): ShippingChargeResolveRequest {
  const base = { expectedVersion: 1, resolutionRequestId: resolutionKey };
  return action.type === 'APPROVE_SHIPPING_CHARGE'
    ? { ...base, action: APPROVE_SHIPPING_CHARGE, approval: action.approval }
    : { ...base, action: REJECT_SHIPPING_CHARGE };
}
