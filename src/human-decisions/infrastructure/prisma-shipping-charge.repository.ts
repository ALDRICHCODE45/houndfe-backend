/**
 * shipping-support-policy / T5 (S6; contract §10) — ADAPTER:
 * PrismaShippingChargeRepository. Mirror of
 * `PrismaDeliveryZoneBotRepository` for `SHIPPING_CHARGE`.
 *
 * Intake:
 *   1. replay or 409 by `(tenantId, source, sourceRequestId)`;
 *   2. the pins (`shippingChargePinsOf`: a saved address with its place
 *      read now) — another PENDING requester with them → that one (200);
 *   3. re-price the pins (`assessShippingCharge`, outside any transaction:
 *      CARRIER_ONLY calls carriers) — they must still cross a limit;
 *   4. create under the per-pins advisory lock, re-checking 1 and 2. A
 *      `P2002` (same key or same pins raced) is recovered by re-reading.
 *
 * Staff resolve: versioned CAS PENDING v1 → RESOLVED v2. APPROVE re-prices
 * and signs a real bot quote first (`signApprovedShippingCharge`) and stores
 * the approved cost and support (the bounds of the same-pin reuse); a lost
 * CAS leaves only an unused quote row that expires. Replay by
 * `resolutionRequestId` returns the stored result only for the same decision
 * and amount (`resolutionRequestHash`); another one is IDEMPOTENCY_CONFLICT.
 *
 * ACK: same as the DELIVERY_ZONE requester (RESOLVED v2 only, one terminal
 * per requester, exact replay by attempt id + evidence hash, 24 h window).
 *
 * shipping-support-policy / T5b — inbox wrapper, exactly like the
 * DELIVERY_ZONE requester: the create transaction calls
 * `ChatbotRequestWrapper.wrapShippingChargeRequest` (the 1:1 inbox request,
 * its CREATED event, notice and group; in envelope mode also the customer
 * lock, dedup and limits of `POST /chatbot-api/requests`), and the resolve
 * runs in one transaction: `lockLegacy` (the open wrapping request) before
 * the CAS, `closeLegacy` (request RESOLVED + `request.answered` feed item)
 * after it. The staff inbox resolve calls the same `resolve` inside its own
 * transaction and under `suppressLegacyClose` (it closes the request
 * itself), passing the approval it signed before opening that transaction
 * (`prepareApproval`): the re-pricing opens its own snapshot transaction
 * (promotions) and may call carriers, so it never runs inside the resolve.
 *
 * The model is in TENANT_SCOPED_MODELS (tenant-prisma extension scopes it
 * too); every query still filters `tenantId` explicitly, as defense in
 * depth and for the raw advisory-lock key.
 */
import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ShippingQuoteService,
  type ShippingQuoteInput,
  type SignedShippingChargeQuote,
} from '../../chatbot-api/application/shipping-quote.service';
import { ChatbotRequestWrapper } from '../../chatbot-requests/infrastructure/chatbot-request-wrapper';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { QuoteLine } from '../../shipping/quotes/domain/shipping-quote-binding';
import {
  SHIPPING_CHARGE_APPROVAL_WINDOW_MS,
  type ShippingChargeDestination,
  type ShippingChargeReasonCode,
} from '../../shipping/support/domain/shipping-charge-review';
import {
  BotApplicationOutcomeError,
  type BotApplicationOutcomeErrorCode,
  type BotApplicationOutcomeResult,
  type RecordBotApplicationOutcomeCommand,
} from '../domain/bot-application-outcome.repository';
import {
  DELIVERY_UNKNOWN,
  hashBotApplicationOutcomeEvidence,
  parseBotApplicationOutcomeRequest,
  PROVIDER_ACCEPTED,
  PROVIDER_ACCEPTED_LATE,
  STALE,
  type BotApplicationOutcomeRequest,
} from '../domain/bot-application-outcome.request';
import {
  hashShippingChargeIntake,
  SHIPPING_CHARGE_SOURCE,
  type ShippingChargeIntakeRequest,
} from '../domain/shipping-charge-intake.request';
import {
  APPROVE_SHIPPING_CHARGE,
  hashShippingChargeResolve,
  REJECT_SHIPPING_CHARGE,
  type ShippingChargeResolveRequest,
} from '../domain/shipping-charge-resolve.request';
import {
  ShippingChargeError,
  type IShippingChargeRepository,
  type ListShippingChargeQuery,
  type PreparedShippingChargeApproval,
  type ResolveShippingChargeCommand,
  type ShippingChargeIntakeResult,
  type ShippingChargeRequestRecord,
  type SubmitShippingChargeIntakeCommand,
} from '../domain/shipping-charge.repository';

type Db = ReturnType<TenantPrismaService['getClient']>;
type Row = Prisma.ShippingChargeRequestGetPayload<object>;
type SignedApproval = PreparedShippingChargeApproval['signed'];

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const ACK_MESSAGES: Record<BotApplicationOutcomeErrorCode, string> = {
  NOT_FOUND: 'Human decision not found',
  VERSION_CONFLICT: 'Human decision version conflict',
  IDEMPOTENCY_CONFLICT: 'Application outcome conflicts with the committed ACK',
  OUTCOME_ALREADY_RECORDED:
    'A terminal application outcome is already recorded',
};

function failAck(code: BotApplicationOutcomeErrorCode): never {
  throw new BotApplicationOutcomeError(code, ACK_MESSAGES[code]);
}

function failWindow(): never {
  throw new InvalidArgumentError(
    'Bot application outcome is outside the resolution window',
    'INVALID_OUTCOME_WINDOW',
  );
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

/** T5b: also the inbox detail's `decision` (same staff projection). */
export function toShippingChargeRecord(row: Row): ShippingChargeRequestRecord {
  return {
    id: row.id,
    sourceRequestId: row.sourceRequestId,
    branchName: row.branchName,
    reasonCode: row.reasonCode as ShippingChargeReasonCode,
    expectedTotalCents: row.expectedTotalCents,
    // SAFETY: written only by this adapter from the parsed intake.
    items: row.items as unknown as QuoteLine[],
    destination: row.destination as unknown as ShippingChargeDestination,
    zoneType: row.zoneType as ShippingChargeRequestRecord['zoneType'],
    costCents: row.costCents,
    computedSupportCents: row.computedSupportCents,
    supportPolicyVersion: row.supportPolicyVersion,
    lastCustomerMessageAt: row.lastCustomerMessageAt,
    status: row.status as ShippingChargeRequestRecord['status'],
    version: row.version,
    createdAt: row.createdAt,
    outcome: row.outcome as ShippingChargeRequestRecord['outcome'],
    approvedChargeCents: row.approvedChargeCents,
    approvedCostCents: row.approvedCostCents,
    approvedSupportCents: row.approvedSupportCents,
    approvedQuote:
      row.approvedQuote as unknown as SignedShippingChargeQuote | null,
    resolvedAt: row.resolvedAt,
    resolvedByActorId: row.resolvedByActorId,
    resolvedByDisplayName: row.resolvedByDisplayName,
    applicationOutcome: row.applicationOutcome,
  };
}

const toRecord = toShippingChargeRecord;

/** The quote request the bot would send for these pins. */
export function quoteInputOf(pins: {
  phoneCountryCode: string;
  phone: string;
  items: QuoteLine[];
  destination: ShippingChargeDestination;
}): ShippingQuoteInput {
  return {
    phoneCountryCode: pins.phoneCountryCode,
    phone: pins.phone,
    items: pins.items.map((line) => ({ ...line })),
    destination: { ...pins.destination },
  };
}

async function lockPins(db: Db, tenantId: string, pinsHash: string) {
  const key = JSON.stringify(['shipping_charge', tenantId, pinsHash]);
  await db.$queryRaw(
    // pg_advisory_xact_lock returns void; cast only its result to a scalar.
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
  );
}

@Injectable()
export class PrismaShippingChargeRepository implements IShippingChargeRepository {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly quotes: ShippingQuoteService,
    // Optional so specs that build the repository alone keep their behavior;
    // both modules that bind it provide the hook (T5b inbox wrapping).
    @Optional() private readonly wrapper?: ChatbotRequestWrapper,
  ) {}

  async submit(
    command: SubmitShippingChargeIntakeCommand,
  ): Promise<ShippingChargeIntakeResult> {
    const tenantId = this.tenantPrisma.getTenantId();
    const { request } = command;
    const hash = hashShippingChargeIntake(request);

    // A replay never needs the pins (the saved address may have changed).
    const replay = await this.findByKey(
      this.tenantPrisma.getClient(),
      tenantId,
      request,
      hash,
    );
    if (replay !== null) return replay;

    const pinsHash = await this.quotes.shippingChargePinsOf(
      quoteInputOf(request),
      request.expectedTotalCents,
    );
    const known = await this.findKnown(
      this.tenantPrisma.getClient(),
      tenantId,
      request,
      hash,
      pinsHash,
    );
    if (known !== null) return known;

    const assessment = await this.quotes.assessShippingCharge(
      quoteInputOf(request),
      request.expectedTotalCents,
    );

    try {
      return await this.tenantPrisma.runInTransaction(async () => {
        const db = this.tenantPrisma.getClient();
        await lockPins(db, tenantId, pinsHash);
        const raced = await this.findKnown(
          db,
          tenantId,
          request,
          hash,
          pinsHash,
        );
        if (raced !== null) return raced;
        const tenant = await db.tenant.findUnique({
          where: { id: tenantId },
          select: { name: true },
        });
        const created = await db.shippingChargeRequest.create({
          data: {
            tenantId,
            source: SHIPPING_CHARGE_SOURCE,
            sourceRequestId: request.sourceRequestId,
            canonicalRequestHash: hash,
            submittedCredentialId: command.submittedCredentialId,
            branchName: tenant?.name ?? null,
            reasonCode: assessment.reasonCode,
            expectedTotalCents: request.expectedTotalCents,
            items: request.items.map((line) => ({ ...line })),
            destination: { ...request.destination },
            pinsHash,
            customerPhoneCountryCode: request.phoneCountryCode,
            customerPhone: request.phone,
            conversationRef: request.conversationRef,
            lastCustomerMessageAt: request.lastCustomerMessageAt,
            zoneType: assessment.zoneType,
            costCents: assessment.costCents,
            computedSupportCents: assessment.computedSupportCents,
            supportPolicyVersion: assessment.supportPolicyVersion,
          },
        });
        // T5b: always PENDING, so always wrapped, in this transaction.
        await this.wrapper?.wrapShippingChargeRequest({
          id: created.id,
          items: request.items,
          conversationRef: request.conversationRef,
          customerPhoneCountryCode: request.phoneCountryCode,
          customerPhone: request.phone,
          lastCustomerMessageAt: request.lastCustomerMessageAt,
        });
        return { status: 'created' as const, record: toRecord(created) };
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const winner = await this.findKnown(
        this.tenantPrisma.getClient(),
        tenantId,
        request,
        hash,
        pinsHash,
      );
      if (winner === null) throw error;
      return winner;
    }
  }

  async findById(id: string): Promise<ShippingChargeRequestRecord | null> {
    if (!UUID_PATTERN.test(id)) return null;
    const row = await this.tenantPrisma
      .getClient()
      .shippingChargeRequest.findFirst({
        where: {
          id,
          tenantId: this.tenantPrisma.getTenantId(),
          source: SHIPPING_CHARGE_SOURCE,
        },
      });
    return row === null ? null : toRecord(row);
  }

  async list(query: ListShippingChargeQuery) {
    const tenantId = this.tenantPrisma.getTenantId();
    const db = this.tenantPrisma.getClient();
    const where = { tenantId, status: query.status };
    const [rows, totalCount] = await Promise.all([
      db.shippingChargeRequest.findMany({
        where,
        orderBy:
          query.status === 'PENDING'
            ? [{ lastCustomerMessageAt: 'asc' }, { id: 'asc' }]
            : [{ resolvedAt: 'desc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      db.shippingChargeRequest.count({ where }),
    ]);
    return { items: rows.map(toRecord), totalCount };
  }

  /**
   * T5b: signs the approval of a PENDING review before any transaction (the
   * staff inbox calls it before opening its own). `null` when the row is not
   * PENDING (the resolve then replays or conflicts without signing) or the
   * action is a rejection.
   */
  async prepareApproval(
    id: string,
    request: ShippingChargeResolveRequest,
  ): Promise<PreparedShippingChargeApproval | null> {
    if (request.action !== APPROVE_SHIPPING_CHARGE) return null;
    const tenantId = this.tenantPrisma.getTenantId();
    const current = await this.requireRow(
      this.tenantPrisma.getClient(),
      tenantId,
      id,
    );
    if (current.status !== 'PENDING') return null;
    return {
      id: current.id,
      requestHash: hashShippingChargeResolve(request),
      signed: await this.sign(current, request),
    };
  }

  /**
   * Versioned CAS PENDING v1 → RESOLVED v2 in one transaction with the
   * wrapping inbox request (T5b): `lockLegacy` first (lock order: request
   * row, wrapped row, group), `closeLegacy` after the CAS. An approval is
   * always signed before the transaction: here when called outside one (the
   * T5 staff route), by the caller (`prepareApproval`) when it joins one (the
   * staff inbox).
   */
  async resolve(
    command: ResolveShippingChargeCommand,
    prepared?: PreparedShippingChargeApproval | null,
  ): Promise<ShippingChargeRequestRecord> {
    const approval =
      prepared ??
      (this.tenantPrisma.isInTransaction()
        ? null
        : await this.prepareApproval(command.id, command.request));
    return this.tenantPrisma.runInTransaction(() =>
      this.resolveLocked(command, approval),
    );
  }

  private async resolveLocked(
    command: ResolveShippingChargeCommand,
    prepared: PreparedShippingChargeApproval | null,
  ): Promise<ShippingChargeRequestRecord> {
    const tenantId = this.tenantPrisma.getTenantId();
    const db = this.tenantPrisma.getClient();
    const { request } = command;
    const located = await this.requireRow(db, tenantId, command.id);
    await this.wrapper?.lockLegacy({ shippingChargeRequestId: located.id });
    const current = await this.requireRow(db, tenantId, command.id);
    const settled = this.settledOrConflict(current, request);
    if (settled !== null) return settled;

    const actor = await db.user.findUnique({
      where: { id: command.actorUserId },
      select: { name: true },
    });
    const resolvedAt = new Date();
    const resolution: Prisma.ShippingChargeRequestUpdateManyMutationInput = {
      status: 'RESOLVED',
      version: 2,
      resolvedAt,
      resolutionRequestId: request.resolutionRequestId,
      resolutionRequestHash: hashShippingChargeResolve(request),
      resolvedByActorId: command.actorUserId,
      resolvedByDisplayName: actor?.name ?? null,
    };
    let signed: SignedApproval | null = null;
    if (request.action === APPROVE_SHIPPING_CHARGE) {
      if (
        prepared === null ||
        prepared.id !== current.id ||
        prepared.requestHash !== hashShippingChargeResolve(request)
      ) {
        // A PENDING row always got its approval signed by `prepareApproval`.
        throw new Error(
          'SHIPPING_CHARGE approval was not signed before the transaction',
        );
      }
      signed = prepared.signed;
      Object.assign(resolution, {
        outcome: 'APPROVED',
        approvedChargeCents: signed.approvedChargeCents,
        approvedCostCents: signed.approvedCostCents,
        approvedSupportCents: signed.approvedSupportCents,
        approvedQuote: { ...signed.quote } as unknown as Prisma.InputJsonValue,
      });
    } else {
      Object.assign(resolution, { outcome: 'REJECTED' });
    }

    const updated = await db.shippingChargeRequest.updateMany({
      where: { id: current.id, tenantId, status: 'PENDING', version: 1 },
      data: resolution,
    });
    const after = await this.requireRow(db, tenantId, command.id);
    if (updated.count === 1) {
      // T5b: the wrapping inbox request closes with it (one state, §2.1),
      // and the bot gets the same `request.answered` item as from the inbox.
      await this.wrapper?.closeLegacy(
        { shippingChargeRequestId: current.id },
        {
          userId: command.actorUserId,
          ...(actor?.name ? { displayName: actor.name } : {}),
        },
        request.action === APPROVE_SHIPPING_CHARGE
          ? APPROVE_SHIPPING_CHARGE
          : REJECT_SHIPPING_CHARGE,
        signed === null
          ? {}
          : { customerChargeCents: signed.approvedChargeCents },
      );
      return toRecord(after);
    }
    const raced = this.settledOrConflict(after, request);
    if (raced !== null) return raced;
    throw new ShippingChargeError(
      'VERSION_CONFLICT',
      'The review was modified by another reviewer',
    );
  }

  /** Re-prices the pins now and signs the approved quote (contract §10.1). */
  private sign(
    row: Row,
    request: Extract<
      ShippingChargeResolveRequest,
      { action: typeof APPROVE_SHIPPING_CHARGE }
    >,
  ): Promise<SignedApproval> {
    const record = toRecord(row);
    return this.quotes.signApprovedShippingCharge(
      quoteInputOf({
        phoneCountryCode: row.customerPhoneCountryCode,
        phone: row.customerPhone,
        items: record.items,
        destination: record.destination,
      }),
      record.expectedTotalCents,
      request.approval,
    );
  }

  async recordOutcome(
    command: RecordBotApplicationOutcomeCommand,
  ): Promise<BotApplicationOutcomeResult> {
    const tenantId = this.tenantPrisma.getTenantId();
    const request = parseBotApplicationOutcomeRequest(command.request);
    const evidenceHash = hashBotApplicationOutcomeEvidence(request);
    const ackReceivedAt = new Date();
    const id = command.decisionId;
    if (!UUID_PATTERN.test(id)) failAck('NOT_FOUND');

    return this.tenantPrisma.runInTransaction(async () => {
      const db = this.tenantPrisma.getClient();
      const read = () =>
        db.shippingChargeRequest.findFirst({
          where: { id, tenantId, source: SHIPPING_CHARGE_SOURCE },
        });
      const current = await read();
      if (current === null) return failAck('NOT_FOUND');
      if (
        current.status !== 'RESOLVED' ||
        current.version !== 2 ||
        request.expectedResolutionVersion !== 2
      ) {
        failAck('VERSION_CONFLICT');
      }
      if (current.applicationOutcome !== null) {
        return classifyTerminal(current, request, evidenceHash);
      }
      if (current.resolvedAt === null) {
        throw new Error(
          'Resolved shipping-charge requester without resolvedAt',
        );
      }
      assertWindow(request, current.resolvedAt);

      const updated = await db.shippingChargeRequest.updateMany({
        where: {
          id,
          tenantId,
          status: 'RESOLVED',
          version: 2,
          applicationOutcome: null,
        },
        data: {
          applicationOutcome: request.outcome,
          applicationAttemptId: request.attemptId,
          applicationEvidenceHash: evidenceHash,
          providerMessageId: providerMessageIdOf(request),
          providerAcceptedObservedAt: providerAcceptedObservedAtOf(request),
          applicationAttemptedAt:
            request.outcome === STALE ? null : new Date(request.attemptedAt),
          ackReceivedAt,
        },
      });
      const committed = await read();
      if (committed === null) {
        throw new Error('Shipping-charge requester vanished during ACK');
      }
      if (updated.count === 1) {
        return { status: 'recorded', acknowledgment: toAck(committed) };
      }
      if (committed.applicationOutcome === null) {
        return failAck('VERSION_CONFLICT');
      }
      return classifyTerminal(committed, request, evidenceHash);
    });
  }

  /** Replay by key (or 409), else the PENDING requester of the same pins. */
  private async findKnown(
    db: Db,
    tenantId: string,
    request: ShippingChargeIntakeRequest,
    hash: string,
    pinsHash: string,
  ): Promise<ShippingChargeIntakeResult | null> {
    const replay = await this.findByKey(db, tenantId, request, hash);
    if (replay !== null) return replay;
    const pending = await db.shippingChargeRequest.findFirst({
      where: { tenantId, pinsHash, status: 'PENDING' },
    });
    return pending === null
      ? null
      : { status: 'existing', record: toRecord(pending) };
  }

  /** Replay by `sourceRequestId` (same canonical hash) or 409. */
  private async findByKey(
    db: Db,
    tenantId: string,
    request: ShippingChargeIntakeRequest,
    hash: string,
  ): Promise<ShippingChargeIntakeResult | null> {
    const byKey = await db.shippingChargeRequest.findFirst({
      where: {
        tenantId,
        source: SHIPPING_CHARGE_SOURCE,
        sourceRequestId: request.sourceRequestId,
      },
    });
    if (byKey !== null) {
      if (byKey.canonicalRequestHash !== hash) {
        throw new ShippingChargeError(
          'IDEMPOTENCY_CONFLICT',
          'A different request was already submitted for this idempotency key',
        );
      }
      return { status: 'replayed', record: toRecord(byKey) };
    }
    return null;
  }

  private async requireRow(db: Db, tenantId: string, id: string) {
    const row = UUID_PATTERN.test(id)
      ? await db.shippingChargeRequest.findFirst({ where: { id, tenantId } })
      : null;
    if (row === null) {
      throw new ShippingChargeError(
        'NOT_FOUND',
        'Shipping charge review not found',
      );
    }
    return row;
  }

  /**
   * Null when the row is still PENDING at the expected version. A RESOLVED
   * row with the same `resolutionRequestId` and the same decision and amount
   * is an exact replay; the same `resolutionRequestId` with another decision
   * or amount is IDEMPOTENCY_CONFLICT; any other resolved row is
   * ALREADY_RESOLVED; a stale version is a VERSION_CONFLICT.
   */
  private settledOrConflict(
    row: Row,
    request: ShippingChargeResolveRequest,
  ): ShippingChargeRequestRecord | null {
    if (row.status === 'RESOLVED') {
      if (row.resolutionRequestId === request.resolutionRequestId) {
        const same =
          row.resolutionRequestHash !== null
            ? row.resolutionRequestHash === hashShippingChargeResolve(request)
            : // Rows resolved before the hash existed: the action only.
              (row.outcome === 'APPROVED') ===
              (request.action === APPROVE_SHIPPING_CHARGE);
        if (same) return toRecord(row);
        throw new ShippingChargeError(
          'IDEMPOTENCY_CONFLICT',
          'Another decision was already submitted with this resolutionRequestId',
        );
      }
      throw new ShippingChargeError(
        'ALREADY_RESOLVED',
        'The review was already resolved',
      );
    }
    if (row.version !== request.expectedVersion) {
      throw new ShippingChargeError(
        'VERSION_CONFLICT',
        'The review was modified by another reviewer',
      );
    }
    return null;
  }
}

/** Half-open `[resolvedAt, resolvedAt + 24 h)` window, as DELIVERY_ZONE. */
function assertWindow(request: BotApplicationOutcomeRequest, resolvedAt: Date) {
  if (request.outcome === STALE) return;
  const start = resolvedAt.getTime();
  const end = start + SHIPPING_CHARGE_APPROVAL_WINDOW_MS;
  const attempted = new Date(request.attemptedAt).getTime();
  if (attempted < start || attempted >= end) failWindow();
  if (request.outcome === PROVIDER_ACCEPTED) {
    if (new Date(request.providerAcceptedObservedAt).getTime() >= end) {
      failWindow();
    }
  } else if (request.outcome === PROVIDER_ACCEPTED_LATE) {
    if (new Date(request.providerAcceptedObservedAt).getTime() < end) {
      failWindow();
    }
  }
}

function classifyTerminal(
  row: Row,
  request: BotApplicationOutcomeRequest,
  evidenceHash: string,
): BotApplicationOutcomeResult {
  if (row.applicationAttemptId !== request.attemptId) {
    return failAck('OUTCOME_ALREADY_RECORDED');
  }
  if (row.applicationEvidenceHash !== evidenceHash) {
    return failAck('IDEMPOTENCY_CONFLICT');
  }
  return { status: 'replayed', acknowledgment: toAck(row) };
}

function providerMessageIdOf(
  request: BotApplicationOutcomeRequest,
): string | null {
  if (
    request.outcome === PROVIDER_ACCEPTED ||
    request.outcome === PROVIDER_ACCEPTED_LATE
  ) {
    return request.providerMessageId;
  }
  if (request.outcome === DELIVERY_UNKNOWN) {
    return request.providerMessageId ?? null;
  }
  return null;
}

function providerAcceptedObservedAtOf(
  request: BotApplicationOutcomeRequest,
): Date | null {
  return request.outcome === PROVIDER_ACCEPTED ||
    request.outcome === PROVIDER_ACCEPTED_LATE
    ? new Date(request.providerAcceptedObservedAt)
    : null;
}

function toAck(row: Row): BotApplicationOutcomeResult['acknowledgment'] {
  if (
    row.applicationOutcome === null ||
    row.applicationAttemptId === null ||
    row.ackReceivedAt === null
  ) {
    throw new Error('Shipping-charge requester terminal without ACK columns');
  }
  return {
    id: row.id,
    version: 2,
    attemptId: row.applicationAttemptId,
    outcome: row.applicationOutcome,
    ackReceivedAt: row.ackReceivedAt,
  };
}
