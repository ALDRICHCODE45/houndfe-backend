/**
 * shipping-support-policy / T5 (S6; contract §10) — PORT: bot `SHIPPING_CHARGE`
 * requester cycle and its staff review. Mirror of
 * `delivery-zones/domain/delivery-zone-bot.repository.ts`.
 *
 * One requester row per bot `sourceRequestId`, served through the existing
 * bot routes (`POST /chatbot-api/human-decisions`, `GET .../:id`,
 * `POST .../:id/application-outcome`) where `:id` is the requester id.
 *
 *   - Same `sourceRequestId` + same canonical hash: replay (200). Same id +
 *     different hash: `IDEMPOTENCY_CONFLICT` (409).
 *   - Another PENDING requester with the same pins (a saved address with
 *     its place read now): 200 with that one.
 *   - Otherwise the pins are re-priced (`assessShippingCharge`) and must
 *     still cross a limit; the row stores the intake pricing for the staff.
 *
 * Tenant always comes from CLS (ServiceAuthGuard / TenantContextGuard).
 */
import { DomainError } from '../../shared/domain/domain-error';
import type { QuoteLine } from '../../shipping/quotes/domain/shipping-quote-binding';
import type { ShippingChargeDestination } from '../../shipping/support/domain/shipping-charge-review';
import type { ShippingChargeReasonCode } from '../../shipping/support/domain/shipping-charge-review';
import type { SignedShippingChargeQuote } from '../../chatbot-api/application/shipping-quote.service';
import type {
  BotApplicationOutcomeResult,
  RecordBotApplicationOutcomeCommand,
} from './bot-application-outcome.repository';
import type { ShippingChargeIntakeRequest } from './shipping-charge-intake.request';
import type { ShippingChargeResolveRequest } from './shipping-charge-resolve.request';

export type ShippingChargeErrorCode =
  | 'IDEMPOTENCY_CONFLICT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_RESOLVED';

/** Value-free failure; mapped to the shipping envelope by the routes. */
export class ShippingChargeError extends DomainError {
  constructor(code: ShippingChargeErrorCode, message: string) {
    super(message, code);
  }
}

export type ShippingChargeOutcome = 'APPROVED' | 'REJECTED';

/** Full requester row as the projections need it (never phone / ref out). */
export interface ShippingChargeRequestRecord {
  id: string;
  sourceRequestId: string;
  branchName: string | null;
  reasonCode: ShippingChargeReasonCode;
  expectedTotalCents: number;
  items: QuoteLine[];
  destination: ShippingChargeDestination;
  zoneType: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY';
  costCents: number;
  computedSupportCents: number;
  supportPolicyVersion: number | null;
  lastCustomerMessageAt: Date;
  status: 'PENDING' | 'RESOLVED';
  version: number;
  createdAt: Date;
  outcome: ShippingChargeOutcome | null;
  approvedChargeCents: number | null;
  /** Bounds of the same-pin reuse (T5 verify); null unless APPROVED. */
  approvedCostCents: number | null;
  approvedSupportCents: number | null;
  approvedQuote: SignedShippingChargeQuote | null;
  resolvedAt: Date | null;
  resolvedByActorId: string | null;
  resolvedByDisplayName: string | null;
  applicationOutcome: string | null;
}

export interface SubmitShippingChargeIntakeCommand {
  request: ShippingChargeIntakeRequest;
  submittedCredentialId: string;
}

export interface ShippingChargeIntakeResult {
  /** `created` → 201; `replayed` / `existing` → 200. */
  status: 'created' | 'replayed' | 'existing';
  record: ShippingChargeRequestRecord;
}

export interface ResolveShippingChargeCommand {
  id: string;
  request: ShippingChargeResolveRequest;
  actorUserId: string;
}

/**
 * T5b: an approval signed before the resolve transaction (the staff inbox
 * signs it first so no carrier call runs while rows are locked). Only used
 * when it was signed for the same review and the same decision and amount.
 */
export interface PreparedShippingChargeApproval {
  id: string;
  /** `hashShippingChargeResolve` of the request it was signed for. */
  requestHash: string;
  signed: {
    quote: SignedShippingChargeQuote;
    approvedChargeCents: number;
    approvedCostCents: number;
    approvedSupportCents: number;
  };
}

export interface ListShippingChargeQuery {
  status: 'PENDING' | 'RESOLVED';
  page: number;
  limit: number;
}

export interface IShippingChargeRepository {
  submit(
    command: SubmitShippingChargeIntakeCommand,
  ): Promise<ShippingChargeIntakeResult>;
  /** Tenant-scoped requester by id, or `null` (missing or foreign). */
  findById(id: string): Promise<ShippingChargeRequestRecord | null>;
  /** Same ACK contract and 24 h window as DELIVERY_ZONE. */
  recordOutcome(
    command: RecordBotApplicationOutcomeCommand,
  ): Promise<BotApplicationOutcomeResult>;
  list(query: ListShippingChargeQuery): Promise<{
    items: ShippingChargeRequestRecord[];
    totalCount: number;
  }>;
  /**
   * Resolves the review and closes its inbox request (T5b) in one
   * transaction; joins the caller's when one is open (the staff inbox).
   */
  resolve(
    command: ResolveShippingChargeCommand,
    prepared?: PreparedShippingChargeApproval | null,
  ): Promise<ShippingChargeRequestRecord>;
  /** Signs an approval of a PENDING review ahead of `resolve` (T5b). */
  prepareApproval(
    id: string,
    request: ShippingChargeResolveRequest,
  ): Promise<PreparedShippingChargeApproval | null>;
}

export const SHIPPING_CHARGE_REPOSITORY = Symbol('SHIPPING_CHARGE_REPOSITORY');
