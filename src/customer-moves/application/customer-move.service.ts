/**
 * move-user-customer / T7 (doc 80 §4; S5, S6) — move a customer to another
 * sucursal: eligibility, preview (signed token) and the move, all or nothing
 * in ONE transaction spanning both branches (MoveTenantScope, doc 79).
 *
 * Who / where (S6, §2): `move:Customer` in the origin (the session branch)
 * and in the target, both through BranchAuthority (membership + the CASL
 * ability of that branch); the target is re-checked inside the move's
 * transaction (the token's `blockers` section).
 *
 * Modes (§4.1): MOVE (a linked copy is created with the doc 76 copy engine,
 * or a duplicate of the target is linked: onDuplicate CREATE_NEW |
 * LINK_EXISTING), USE_LINKED (already linked there: nothing is created) and
 * COPY_AND_LINK (debt or store credit: not movable here; the FE offers
 * POST /customer-links/copies). Debt and store credit are read with the
 * DELETE rule (customerOpenDebtCents / customerStoreCreditCents).
 *
 * Lock order of the move (§4.3):
 *   1. advisory `customer-move:<origin>:<customerId>` (one move of a
 *      customer at a time; a replay with the same key waits here and then
 *      finds the trail);
 *   2. the doc 76 link advisory keys `customer-link-source:<t>:<c>`,
 *      sorted, in one round: the origin customer, the customer it is
 *      linked to in the target (read first; USE_LINKED) and the
 *      LINK_EXISTING customer of `onDuplicate`. Copies / links / unlinks,
 *      shared credit and shared store credit take these keys BEFORE the
 *      customer rows, so the move does too. The link is re-read under the
 *      keys: a different linked customer than the one read before → 409
 *      CONFLICT `changed: ["blockers"]`. The copy engine re-takes the same
 *      keys in step 5 (re-entrant: no wait);
 *   3. the origin customer FOR UPDATE — the store-credit ledger and the POS
 *      charge lock it first (FOR NO KEY UPDATE), so debt / store credit are
 *      re-read under it: any > 0 now → 422 MOVE_BLOCKED with CUSTOMER_HAS_…
 *      (checked BEFORE the token: a money change is a block, not a conflict);
 *   4. its DRAFT / SENT quotations FOR UPDATE, ordered by id (the quotation
 *      writers' root lock);
 *   5. the copy engine's link rows (doc 76), then the target folio counter
 *      (one row per tenant and month).
 * Writers that put a customer on a quotation / draft / sale (create, assign,
 * conversion) re-check CUSTOMER_MOVED under FOR KEY SHARE on the customer
 * row in their transaction (lockCustomerNotMoved), so they wait for step 3
 * and then see the move. Quotation create / assign take the customer before
 * the quotation root (same order as steps 3 → 4); the conversion holds the
 * quotation root first, so it can still deadlock with a move →
 * 409 CONCURRENT_UPDATE_CONFLICT (retryable), like every deadlock,
 * serialization failure or lock / transaction / pool timeout.
 * Product links and target products are not locked: each moved quotation's
 * lines are re-mapped and re-checked right before its write; a line that
 * lost its target meanwhile → 409 CONFLICT `changed: ["quotations"]`.
 * The membership / ability checks read through the root client (their own
 * connection), like the doc 79 and staff moves.
 *
 * Then under the locks: the token (400 MOVE_TOKEN_INVALID / 409
 * MOVE_TOKEN_EXPIRED / 409 CONFLICT `changed`), the other blockers (422
 * MOVE_BLOCKED), `onDuplicate` (400 INVALID_ARGUMENT); then the writes:
 * target customer (copy / link / linked), movable quotations (new target
 * folio, same lines with the target product ids, same prices; the original
 * CANCELLED «Movida a Norte — C-…»), the origin archived with `movedTo`, the
 * MOVED link-history event, the CustomerMove trail (with the replay answer).
 * Phase 4 (§4.3 step 6): the CUSTOMER_MOVED notice of each branch is an
 * outbox row written in the move's transaction (like SALE_MOVED, doc 79): a
 * rollback leaves none and a replay (which returns before any write) writes
 * none.
 */
import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  CUSTOMER_MOVE_COPY_INCLUDE,
  CustomerLinkCopies,
  MoveCustomerRefusedError,
} from '../../customer-links/copies/customer-link-copies.service';
import { copyMatchKeys } from '../../customer-links/copies/customer-copy-payload';
import { CustomerLinkCopyStore } from '../../customer-links/copies/customer-link-copy.store';
import type { MatchedBy } from '../../customer-links/copies/customer-copy.types';
import { enqueueCustomerMovedNotices } from '../../notifications/infrastructure/move-notices.writer';
import { BranchAuthority } from '../../product-links/branch-authority';
import { allocateQuotationFolio } from '../../quotations/infrastructure/quotation-folio.allocator';
import { MoveTenantScope } from '../../sale-moves/infrastructure/move-tenant-scope';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  isConcurrencyFailure,
  moveHttpError,
} from '../../staff-moves/application/staff-move.service';
import {
  MONEY_BLOCKERS,
  MoveRuleError,
  customerMoveRequestHash,
  moveModeOf,
  movedQuotationNote,
  normalizeMoveReason,
  planTargetCustomer,
  quotationMovability,
  type CustomerBlockerCode,
  type CustomerMoney,
  type CustomerMoveBlocker,
  type CustomerMoveMode,
  type CustomerMoveRequest,
  type QuotationLineTarget,
  type TargetBlockerCode,
} from '../domain/customer-move-rules';
import {
  CustomerMoveTokenSigner,
  customerSectionHashes,
  type CustomerMoveTokenState,
} from '../domain/customer-move-token';
import {
  CustomerMoveReader,
  customerName,
  type Db,
  type MoveCustomerRow,
  type StaysInOrigin,
} from '../infrastructure/customer-move.reader';

export const MAX_IDEMPOTENCY_KEY = 200;

export interface CustomerMoveTargetView {
  tenantId: string;
  name: string | null;
  mode: CustomerMoveMode;
  canMoveHere: boolean;
  blockers: CustomerMoveBlocker<TargetBlockerCode>[];
  linkedCustomerId: string | null;
}

export interface CustomerMoveEligibilityView {
  mode: CustomerMoveMode;
  canMove: boolean;
  money: CustomerMoney;
  blockers: CustomerMoveBlocker<CustomerBlockerCode>[];
  targets: CustomerMoveTargetView[];
}

export interface CopiesView {
  data: boolean;
  fiscal: boolean;
  commercial: boolean;
  notes: boolean;
  addresses: number;
  pets: number;
}

export interface TargetMatchView {
  customerId: string | null;
  name: string;
  matchedBy: MatchedBy[];
}

export interface QuotationView {
  id: string;
  folio: string | null;
  status: 'DRAFT' | 'SENT';
  totalCents: number;
  movable: boolean;
  reason?: { code: 'PRODUCT_NOT_IN_TARGET'; message: string };
}

export interface CustomerMoveWarning {
  code: 'OPEN_DRAFTS_STAY';
  message: string;
}

export interface CustomerMovePreviewView {
  token: string;
  expiresAt: string;
  mode: CustomerMoveMode;
  linkedCustomerId: string | null;
  copies: CopiesView;
  targetMatches: TargetMatchView[];
  quotations: QuotationView[];
  staysInOrigin: StaysInOrigin;
  warnings: CustomerMoveWarning[];
}

export interface CustomerMoveResult {
  moveId: string;
  fromCustomerId: string;
  toCustomerId: string;
  toTenantId: string;
  quotationsMoved: Array<{ fromId: string; toId: string; toFolio: string }>;
  quotationsKept: number;
  movedAt: string;
}

interface CurrentState {
  customer: MoveCustomerRow;
  money: CustomerMoney;
  mode: CustomerMoveMode;
  target: CustomerMoveTargetView;
  blockers: CustomerMoveBlocker[];
  copies: CopiesView;
  matches: Array<TargetMatchView & { id: string }>;
  quotations: QuotationView[];
  staysInOrigin: StaysInOrigin;
  warnings: CustomerMoveWarning[];
  tokenState: CustomerMoveTokenState;
}

const blocker = <C extends string>(
  code: C,
  message: string,
  ref?: Record<string, unknown>,
): CustomerMoveBlocker<C> => ({ code, message, ...(ref ? { ref } : {}) });

const EMPTY_COPIES: CopiesView = Object.freeze({
  data: false,
  fiscal: false,
  commercial: false,
  notes: false,
  addresses: 0,
  pets: 0,
});

export function moveBlocked(blockers: CustomerMoveBlocker[]): MoveRuleError {
  return new MoveRuleError(
    422,
    'MOVE_BLOCKED',
    'The customer cannot be moved to that branch',
    { blockers },
  );
}

function isIdempotencyKeyRace(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code !== 'P2002') return false;
  const meta = JSON.stringify(error.meta ?? {});
  return (
    /idempotencyKey/.test(meta) && /customer_moves|CustomerMove/.test(meta)
  );
}

/** 409 CONFLICT `changed`: something the preview showed changed. */
const previewChanged = (changed: readonly string[]) =>
  new MoveRuleError(
    409,
    'CONFLICT',
    'Something shown in the preview changed; preview again',
    { changed: [...changed] },
  );

const idempotencyKeyReused = () =>
  new MoveRuleError(
    409,
    'IDEMPOTENCY_KEY_REUSED',
    'This Idempotency-Key was already used for another move',
  );

/** T8 — the full display name (the one the other move messages use). */
const displayName = (c: { firstName: string; lastName: string | null }) =>
  customerName(c) || 'el cliente';

@Injectable()
export class CustomerMoveService {
  private readonly logger = new Logger(CustomerMoveService.name);
  private readonly reader = new CustomerMoveReader();

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly scope: MoveTenantScope,
    private readonly authority: BranchAuthority,
    private readonly signer: CustomerMoveTokenSigner,
    private readonly copies: CustomerLinkCopies,
    private readonly copyStore: CustomerLinkCopyStore,
  ) {}

  // ── §4.1 ────────────────────────────────────────────────────────────────
  async eligibility(
    actorId: string,
    originTenantId: string,
    customerId: string,
    targetTenantId?: string,
  ): Promise<CustomerMoveEligibilityView> {
    const db = this.prisma;
    const customer = await this.reader.customer(db, originTenantId, customerId);
    if (!customer) throw new EntityNotFoundError('Customer', customerId);
    const money = await this.reader.money(db, originTenantId, customer);
    const blockers = await this.assessCustomer(
      db,
      actorId,
      originTenantId,
      customer,
      money,
    );
    const targets =
      targetTenantId !== undefined
        ? [
            await this.assessTarget(
              db,
              actorId,
              originTenantId,
              customerId,
              targetTenantId,
              money,
            ),
          ]
        : await this.listTargets(actorId, originTenantId, customerId, money);
    return {
      mode:
        targetTenantId !== undefined
          ? targets[0].mode
          : moveModeOf(money, null),
      canMove: blockers.length === 0 && targets.some((t) => t.canMoveHere),
      money,
      blockers,
      targets,
    };
  }

  // ── §4.2 ────────────────────────────────────────────────────────────────
  async preview(
    actorId: string,
    originTenantId: string,
    customerId: string,
    input: { targetTenantId: string },
    now: Date = new Date(),
  ): Promise<CustomerMovePreviewView> {
    try {
      const current = await this.current(this.prisma, {
        actorId,
        originTenantId,
        customerId,
        targetTenantId: input.targetTenantId,
        lock: false,
      });
      if (current.blockers.length) throw moveBlocked(current.blockers);
      const token = this.signer.issue(
        customerSectionHashes(current.tokenState),
        now,
      );
      return {
        token,
        expiresAt: this.signer.expiresAt(now).toISOString(),
        mode: current.mode,
        linkedCustomerId: current.target.linkedCustomerId,
        copies: current.copies,
        targetMatches: current.matches.map(({ id: _id, ...view }) => view),
        quotations: current.quotations,
        staysInOrigin: current.staysInOrigin,
        warnings: current.warnings,
      };
    } catch (error) {
      if (error instanceof MoveRuleError) throw moveHttpError(error);
      throw error;
    }
  }

  // ── §4.3 ────────────────────────────────────────────────────────────────
  async move(
    input: {
      actorId: string;
      originTenantId: string;
      customerId: string;
      idempotencyKey: string | undefined;
      body: CustomerMoveRequest;
    },
    now: Date = new Date(),
  ): Promise<CustomerMoveResult> {
    try {
      const key = (input.idempotencyKey ?? '').trim();
      if (!key)
        throw new MoveRuleError(
          400,
          'IDEMPOTENCY_KEY_REQUIRED',
          'The Idempotency-Key header is required',
        );
      if (key.length > MAX_IDEMPOTENCY_KEY)
        throw new MoveRuleError(
          400,
          'IDEMPOTENCY_KEY_TOO_LONG',
          `Idempotency-Key: at most ${MAX_IDEMPOTENCY_KEY} characters`,
        );
      const reason = normalizeMoveReason(input.body.reason);
      const requestHash = customerMoveRequestHash(
        input.customerId,
        input.body,
        reason,
      );
      return await this.scope.transaction(() =>
        this.scope.runUnscoped(() =>
          this.run({ ...input, key, reason, requestHash }, now),
        ),
      );
    } catch (error) {
      if (error instanceof MoveRuleError) throw moveHttpError(error);
      if (error instanceof HttpException) throw error;
      if (error instanceof EntityNotFoundError) throw error;
      if (isIdempotencyKeyRace(error))
        throw moveHttpError(idempotencyKeyReused());
      if (isConcurrencyFailure(error)) {
        this.logger.warn(
          `Move of customer ${input.customerId} hit a concurrent update: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        throw new ConflictException({
          statusCode: 409,
          error: 'CONCURRENT_UPDATE_CONFLICT',
          code: 'CONCURRENT_UPDATE_CONFLICT',
          message: 'The customer changed at the same time; try again',
        });
      }
      throw error;
    }
  }

  /** Runs unscoped on the move's transaction client (explicit tenants). */
  private async run(
    input: {
      actorId: string;
      originTenantId: string;
      customerId: string;
      key: string;
      reason: string;
      requestHash: string;
      body: CustomerMoveRequest;
    },
    now: Date,
  ): Promise<CustomerMoveResult> {
    const { actorId, originTenantId, customerId, body } = input;
    const targetTenantId = body.targetTenantId;
    const db = this.tenantPrisma.getClient() as unknown as Db;
    const inTarget = <T>(fn: () => Promise<T>) =>
      this.scope.run(targetTenantId, actorId, fn);

    // 1. One move of this customer at a time; a replay finds the trail.
    await db.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`customer-move:${originTenantId}:${customerId}`}, 0))::text`,
    );
    const recorded = await db.customerMove.findUnique({
      where: {
        fromTenantId_idempotencyKey: {
          fromTenantId: originTenantId,
          idempotencyKey: input.key,
        },
      },
      select: { fromCustomerId: true, movedById: true, resultJson: true },
    });
    if (recorded) return this.replay(recorded, input);

    // 2. The doc 76 link keys before the customer row; the link re-read.
    const linkedBefore = await this.reader.linkedIn(
      db,
      originTenantId,
      customerId,
      targetTenantId,
    );
    const linkRefs = [{ tenantId: originTenantId, customerId }];
    if (linkedBefore)
      linkRefs.push({
        tenantId: targetTenantId,
        customerId: linkedBefore.customerId,
      });
    if (
      body.onDuplicate?.action === 'LINK_EXISTING' &&
      body.onDuplicate.customerId
    )
      linkRefs.push({
        tenantId: targetTenantId,
        customerId: body.onDuplicate.customerId,
      });
    await this.reader.lockLinkKeys(db, linkRefs);
    const linkedNow = await this.reader.linkedIn(
      db,
      originTenantId,
      customerId,
      targetTenantId,
    );
    if ((linkedNow?.customerId ?? null) !== (linkedBefore?.customerId ?? null))
      throw previewChanged(['blockers']);

    // 3-4. The customer FOR UPDATE, then its quotations; all re-read.
    const current = await this.current(db, {
      actorId,
      originTenantId,
      customerId,
      targetTenantId,
      lock: true,
    });
    // Money first (§4.3): a debt / store credit since the preview blocks.
    if (current.blockers.some((b) => MONEY_BLOCKERS.has(b.code)))
      throw moveBlocked(current.blockers);
    const check = this.signer.verify(
      body.token,
      customerSectionHashes(current.tokenState),
      now,
    );
    if (check.result === 'MALFORMED')
      throw new MoveRuleError(
        400,
        'MOVE_TOKEN_INVALID',
        'The preview token is not valid; preview again',
      );
    if (check.result === 'EXPIRED')
      throw new MoveRuleError(
        409,
        'MOVE_TOKEN_EXPIRED',
        'The preview expired; preview again',
      );
    if (check.result === 'MISMATCH') throw previewChanged(check.changed);
    if (current.blockers.length) throw moveBlocked(current.blockers);
    const mode = current.mode as 'MOVE' | 'USE_LINKED';
    const plan = planTargetCustomer(
      mode,
      current.target.linkedCustomerId,
      current.matches.map((m) => m.id),
      body.onDuplicate,
    );
    const targetName = current.target.name ?? '';

    // Writes. a) The target customer.
    let toCustomerId: string;
    try {
      switch (plan.action) {
        case 'USE_LINKED':
          toCustomerId = plan.customerId;
          break;
        case 'LINK_EXISTING':
          toCustomerId = plan.customerId;
          await inTarget(() =>
            this.copies.linkForCustomerMove({
              actorId,
              sourceTenantId: originTenantId,
              sourceCustomerId: customerId,
              targetTenantId,
              targetCustomerId: plan.customerId,
            }),
          );
          break;
        case 'CREATE_NEW': {
          const created = await inTarget(() =>
            this.copies.copyForCustomerMove({
              actorId,
              sourceTenantId: originTenantId,
              sourceCustomerId: customerId,
              targetTenantId,
              distinctFrom: current.matches.map((m) => ({
                customerId: m.id,
                matchedBy: m.matchedBy,
              })),
            }),
          );
          toCustomerId = created.customerId;
          // §4.2 — the credit (limit and days) goes along: no balance.
          await this.copyCredit(db, targetTenantId, toCustomerId, current);
          break;
        }
      }
    } catch (error) {
      if (error instanceof MoveCustomerRefusedError) {
        if (error.reason === 'VALIDATION')
          throw new MoveRuleError(
            422,
            'CUSTOMER_COPY_INVALID',
            `The customer cannot be created in the target branch: ${error.message}`,
          );
        throw previewChanged(
          plan.action === 'LINK_EXISTING' ? ['targetMatches'] : ['blockers'],
        );
      }
      throw error;
    }

    // b) The movable quotations (new folio there), the originals cancelled.
    const movable = current.quotations.filter((q) => q.movable);
    const quotationsMoved: CustomerMoveResult['quotationsMoved'] = [];
    for (const q of movable) {
      const moved = await this.moveQuotation(db, {
        actorId,
        originTenantId,
        targetTenantId,
        targetName,
        quotationId: q.id,
        toCustomerId,
        now,
      });
      quotationsMoved.push({ fromId: q.id, ...moved });
    }

    // c) The origin archived as moved.
    await db.customer.updateMany({
      where: { tenantId: originTenantId, id: customerId },
      data: {
        archivedAt: now,
        archivedBy: actorId,
        movedToTenantId: targetTenantId,
        movedToCustomerId: toCustomerId,
        movedAt: now,
      },
    });

    // d) The link history (doc 76 §7.1) and the trail.
    await inTarget(() =>
      this.copies.recordMovedForCustomerMove({
        actorId,
        sourceTenantId: originTenantId,
        sourceCustomerId: customerId,
        targetTenantId,
        targetCustomerId: toCustomerId,
      }),
    );
    const moveId = randomUUID();
    const result: CustomerMoveResult = {
      moveId,
      fromCustomerId: customerId,
      toCustomerId,
      toTenantId: targetTenantId,
      quotationsMoved,
      quotationsKept: current.quotations.length - movable.length,
      movedAt: now.toISOString(),
    };
    // e) Phase 4 (§4.3 step 6) — CUSTOMER_MOVED for both branches, in this
    // transaction (a rollback or a replay writes none; delivered later).
    const mover = await db.user.findUnique({
      where: { id: actorId },
      select: { name: true },
    });
    await enqueueCustomerMovedNotices(db, {
      moveId,
      customerName: customerName(current.customer),
      fromTenantId: originTenantId,
      fromCustomerId: customerId,
      toTenantId: targetTenantId,
      toCustomerId,
      quotationsMoved: quotationsMoved.length,
      movedByUserId: actorId,
      movedByName: mover?.name ?? null,
      reason: input.reason,
    });
    await this.record(db, {
      id: moveId,
      fromTenantId: originTenantId,
      fromCustomerId: customerId,
      toTenantId: targetTenantId,
      toCustomerId,
      mode,
      reason: input.reason,
      movedById: actorId,
      movedAt: now,
      idempotencyKey: input.key,
      resultJson: {
        v: 1,
        requestHash: input.requestHash,
        onDuplicate: plan.action,
        quotationsKept: current.quotations
          .filter((q) => !q.movable)
          .map((q) => q.id),
        response: { ...result },
      } as unknown as Prisma.InputJsonValue,
    });
    return result;
  }

  /** The trail row (its own step so a test can fail it after the writes). */
  private async record(
    db: Db,
    data: Prisma.CustomerMoveUncheckedCreateInput,
  ): Promise<void> {
    await db.customerMove.create({ data });
  }

  private replay(
    recorded: {
      fromCustomerId: string;
      movedById: string;
      resultJson: unknown;
    },
    input: { actorId: string; customerId: string; requestHash: string },
  ): CustomerMoveResult {
    const json = (recorded.resultJson ?? {}) as {
      requestHash?: string;
      response?: CustomerMoveResult;
    };
    if (
      recorded.fromCustomerId !== input.customerId ||
      recorded.movedById !== input.actorId ||
      json.requestHash !== input.requestHash ||
      !json.response
    )
      throw idempotencyKeyReused();
    return json.response;
  }

  /** The origin's credit override columns onto the new copy (§4.2). */
  private async copyCredit(
    db: Db,
    targetTenantId: string,
    toCustomerId: string,
    current: CurrentState,
  ): Promise<void> {
    const c = current.customer;
    if (
      c.creditEnabled === null &&
      c.creditLimitCents === null &&
      c.creditDays === null &&
      c.creditNote === null
    )
      return;
    await db.customer.updateMany({
      where: { tenantId: targetTenantId, id: toCustomerId },
      data: {
        creditEnabled: c.creditEnabled,
        creditLimitCents: c.creditLimitCents,
        creditDays: c.creditDays,
        creditNote: c.creditNote,
      },
    });
  }

  /**
   * One movable quotation (locked in step 4): the target copy with a folio
   * of the target (the quotation folio allocator, in this transaction), the
   * same status, dates, notes, totals and lines (target product / variant
   * ids; the per-product price list mapped by its global list, else null;
   * promotions are per branch, so their ids are dropped and the discounts
   * kept as amounts), then the original CANCELLED with the note.
   */
  private async moveQuotation(
    db: Db,
    q: {
      actorId: string;
      originTenantId: string;
      targetTenantId: string;
      targetName: string;
      quotationId: string;
      toCustomerId: string;
      now: Date;
    },
  ): Promise<{ toId: string; toFolio: string }> {
    const origin = await db.quotation.findFirstOrThrow({
      where: { tenantId: q.originTenantId, id: q.quotationId },
      include: {
        items: {
          where: { tenantId: q.originTenantId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        },
        appliedOrderPromotion: true,
      },
    });
    const targets = await this.reader.lineTargets(
      db,
      q.originTenantId,
      q.targetTenantId,
      origin.items,
    );
    // Product links and target products are not locked by the move: a line
    // whose target was unlinked / archived since the assessment → 409.
    const verdict = quotationMovability(
      origin.items.map((i) => ({
        productName: i.productName,
        presentationId: i.presentationId,
        quantityScale: i.quantityScale,
        target: targets.get(i.id) ?? null,
      })),
      q.targetName,
    );
    if (!verdict.movable) throw previewChanged(['quotations']);
    const priceListOf = await this.priceListMap(
      db,
      q.originTenantId,
      q.targetTenantId,
      origin.items.map((i) => ({
        appliedPriceListId: i.appliedPriceListId,
        targetProductId: targets.get(i.id)?.productId ?? null,
      })),
    );
    const sellerUserId = (await this.reader.isMember(
      db,
      q.targetTenantId,
      origin.sellerUserId,
    ))
      ? origin.sellerUserId
      : q.actorId;
    const toFolio = await allocateQuotationFolio(db, q.targetTenantId, q.now);
    const toId = randomUUID();
    await db.quotation.create({
      data: {
        id: toId,
        tenantId: q.targetTenantId,
        folio: toFolio,
        sellerUserId,
        customerId: q.toCustomerId,
        globalPriceListId: origin.globalPriceListId,
        priceListExplicitlySet: origin.priceListExplicitlySet,
        status: origin.status,
        expiresAt: origin.expiresAt,
        subtotalCents: origin.subtotalCents,
        discountCents: origin.discountCents,
        totalCents: origin.totalCents,
        manuallyEnded: origin.manuallyEnded,
        customerNotes: origin.customerNotes,
        taxRate: origin.taxRate,
        sentAt: origin.sentAt,
      },
    });
    if (origin.items.length)
      await db.quotationItem.createMany({
        data: origin.items.map((item) => {
          const {
            id: _id,
            quotationId: _quotationId,
            tenantId: _tenantId,
            createdAt: _createdAt,
            updatedAt: _updatedAt,
            ...rest
          } = item;
          // Re-checked movable above: every line has a target.
          const target = targets.get(item.id)!;
          return {
            ...rest,
            quotationId: toId,
            tenantId: q.targetTenantId,
            productId: target.productId,
            variantId: target.variantId,
            promotionId: null,
            presentationId: null,
            appliedPriceListId: item.appliedPriceListId
              ? (priceListOf.get(
                  `${item.appliedPriceListId}|${target.productId}`,
                ) ?? null)
              : null,
          };
        }),
      });
    const order = origin.appliedOrderPromotion;
    if (order)
      await db.quotationPromotionApplied.create({
        data: {
          tenantId: q.targetTenantId,
          quotationId: toId,
          promotionId: null,
          discountType: order.discountType,
          discountValue: order.discountValue,
          discountAmountCents: order.discountAmountCents,
          discountTitle: order.discountTitle,
        },
      });
    const cancelled = await db.quotation.updateMany({
      where: {
        tenantId: q.originTenantId,
        id: q.quotationId,
        status: { in: ['DRAFT', 'SENT'] },
      },
      data: {
        status: 'CANCELLED',
        cancelReason: 'OTHER',
        canceledAt: q.now,
        cancelNote: movedQuotationNote(q.targetName, toFolio),
      },
    });
    if (cancelled.count !== 1)
      throw new Error(`Quotation ${q.quotationId} changed under its lock`);
    return { toId, toFolio };
  }

  /** `${originPriceListId}|${targetProductId}` → target price list id. */
  private async priceListMap(
    db: Db,
    originTenantId: string,
    targetTenantId: string,
    lines: Array<{
      appliedPriceListId: string | null;
      targetProductId: string | null;
    }>,
  ): Promise<Map<string, string>> {
    const ids = [
      ...new Set(
        lines.map((l) => l.appliedPriceListId).filter((v): v is string => !!v),
      ),
    ];
    const out = new Map<string, string>();
    if (!ids.length) return out;
    const origin = await db.priceList.findMany({
      where: { tenantId: originTenantId, id: { in: ids } },
      select: { id: true, globalPriceListId: true },
    });
    const globalOf = new Map(origin.map((p) => [p.id, p.globalPriceListId]));
    const productIds = [
      ...new Set(
        lines.map((l) => l.targetProductId).filter((v): v is string => !!v),
      ),
    ];
    const target = await db.priceList.findMany({
      where: { tenantId: targetTenantId, productId: { in: productIds } },
      select: { id: true, productId: true, globalPriceListId: true },
    });
    for (const l of lines) {
      if (!l.appliedPriceListId || !l.targetProductId) continue;
      const global = globalOf.get(l.appliedPriceListId);
      // An origin list without a known global list maps to null (never to
      // whatever per-product list of the target lacks one).
      if (!global) continue;
      const match = target.find(
        (t) =>
          t.productId === l.targetProductId && t.globalPriceListId === global,
      );
      if (match)
        out.set(`${l.appliedPriceListId}|${l.targetProductId}`, match.id);
    }
    return out;
  }

  // ── assessment ──────────────────────────────────────────────────────────
  private async current(
    db: Db,
    q: {
      actorId: string;
      originTenantId: string;
      customerId: string;
      targetTenantId: string;
      lock: boolean;
    },
  ): Promise<CurrentState> {
    const customer = q.lock
      ? await this.reader.lockCustomer(db, q.originTenantId, q.customerId)
      : await this.reader.customer(db, q.originTenantId, q.customerId);
    if (!customer) throw new EntityNotFoundError('Customer', q.customerId);
    const money = await this.reader.money(db, q.originTenantId, customer);
    const own = await this.assessCustomer(
      db,
      q.actorId,
      q.originTenantId,
      customer,
      money,
    );
    const target = await this.assessTarget(
      db,
      q.actorId,
      q.originTenantId,
      q.customerId,
      q.targetTenantId,
      money,
    );
    const blockers: CustomerMoveBlocker[] = [...own, ...target.blockers];
    const reachable = target.canMoveHere;
    const targetName = target.name ?? '';

    // What would be copied and who may be a duplicate (MOVE only).
    let copies: CopiesView = EMPTY_COPIES;
    let matches: CurrentState['matches'] = [];
    if (reachable && target.mode === 'MOVE') {
      const counts = await this.reader.copyCounts(
        db,
        q.originTenantId,
        q.customerId,
      );
      copies = {
        data: true,
        fiscal: true,
        commercial: true,
        notes: true,
        ...counts,
      };
      matches = await this.targetMatches(
        q.actorId,
        q.originTenantId,
        q.customerId,
        q.targetTenantId,
      );
    }

    const rows = await this.reader.openQuotations(
      db,
      q.originTenantId,
      q.customerId,
      q.lock,
    );
    const lineTargets = reachable
      ? await this.reader.quotationLineTargets(
          db,
          q.originTenantId,
          q.targetTenantId,
          rows,
        )
      : new Map<string, QuotationLineTarget[]>();
    const quotations: QuotationView[] = rows.map((r) => {
      const verdict = quotationMovability(
        lineTargets.get(r.id) ?? [],
        targetName,
      );
      return {
        id: r.id,
        folio: r.folio,
        status: r.status,
        totalCents: r.totalCents,
        movable: reachable && verdict.movable,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      };
    });

    const staysInOrigin = await this.reader.staysInOrigin(
      db,
      q.originTenantId,
      q.customerId,
    );
    const warnings: CustomerMoveWarning[] = [];
    if (staysInOrigin.drafts > 0) {
      const origin = (await this.reader.tenantName(db, q.originTenantId)) ?? '';
      const n = staysInOrigin.drafts;
      warnings.push({
        code: 'OPEN_DRAFTS_STAY',
        message: `${n} borrador${n === 1 ? '' : 'es'} de ${displayName(customer)} se ${n === 1 ? 'queda' : 'quedan'} en ${origin}.`,
      });
    }

    return {
      customer,
      money,
      mode: target.mode,
      target,
      blockers,
      copies,
      matches,
      quotations,
      staysInOrigin,
      warnings,
      tokenState: {
        blockers: {
          customerId: q.customerId,
          originTenantId: q.originTenantId,
          targetTenantId: q.targetTenantId,
          mode: target.mode,
          linkedCustomerId: target.linkedCustomerId,
          blockers: blockers.map((b) => ({ code: b.code, ref: b.ref ?? null })),
        },
        copies,
        targetMatches: matches.map((m) => ({
          id: m.id,
          matchedBy: [...m.matchedBy].sort(),
        })),
        quotations: rows.map((r) => {
          const targets: QuotationLineTarget[] = lineTargets.get(r.id) ?? [];
          return {
            id: r.id,
            status: r.status,
            totalCents: r.totalCents,
            movable: quotations.find((v) => v.id === r.id)?.movable ?? false,
            lines: r.items.map((i, n) => ({
              id: i.id,
              productId: i.productId,
              variantId: i.variantId,
              target: targets[n]?.target ?? null,
            })),
          };
        }),
      },
    };
  }

  /**
   * §4.2 `targetMatches`: the doc 76 copy duplicate rule
   * (CustomerLinkCopyStore.findDuplicates — unarchived customers of the
   * target with the same phone or e-mail, not in the source's group, not
   * decided DISTINCT with it). The id is shown only with `read:Customer`
   * there (the doc 76 §5.1 visibility); name and matchedBy always.
   */
  private async targetMatches(
    actorId: string,
    originTenantId: string,
    customerId: string,
    targetTenantId: string,
  ): Promise<CurrentState['matches']> {
    const source = await this.copyStore.loadSource(originTenantId, customerId);
    if (!source) return [];
    const keys = copyMatchKeys(source, { ...CUSTOMER_MOVE_COPY_INCLUDE });
    if (!keys.phonePairs.length && !keys.email) return [];
    const group = await this.copyStore.findGroup(originTenantId, customerId);
    const found = await this.copyStore.findDuplicates(
      targetTenantId,
      { tenantId: originTenantId, id: customerId },
      keys,
      group?.groupId ?? null,
    );
    if (!found.length) return [];
    const ability = await this.authority.abilityIn(actorId, targetTenantId);
    const canRead = ability.can('read', 'Customer');
    return found.map((c) => ({
      id: c.customerId,
      customerId: canRead ? c.customerId : null,
      name: c.customerName,
      matchedBy: c.matchedBy,
    }));
  }

  private async assessCustomer(
    db: Db,
    actorId: string,
    originTenantId: string,
    customer: MoveCustomerRow,
    money: CustomerMoney,
  ): Promise<CustomerMoveBlocker<CustomerBlockerCode>[]> {
    const blockers: CustomerMoveBlocker<CustomerBlockerCode>[] = [];
    const ability = await this.authority.abilityIn(actorId, originTenantId);
    if (!ability.can('move', 'Customer'))
      blockers.push(
        blocker(
          'NO_PERMISSION',
          'No tienes permiso para mover clientes en esta sucursal.',
        ),
      );
    if (customer.movedToTenantId && customer.movedToCustomerId) {
      const name =
        (await this.reader.tenantName(db, customer.movedToTenantId)) ?? '';
      blockers.push(
        blocker('ALREADY_MOVED', `Este cliente ya se movió a ${name}.`, {
          movedTo: {
            tenantId: customer.movedToTenantId,
            name,
            customerId: customer.movedToCustomerId,
          },
        }),
      );
    } else if (customer.archivedAt)
      blockers.push(
        blocker(
          'ARCHIVED',
          'El cliente está archivado. Restáuralo antes de moverlo.',
        ),
      );
    if (money.openDebtCents > 0)
      blockers.push(
        blocker(
          'CUSTOMER_HAS_OPEN_DEBT',
          `${customerName(customer)} tiene deuda pendiente; el dinero se queda en esta sucursal.`,
          { cents: money.openDebtCents },
        ),
      );
    if (money.storeCreditCents > 0)
      blockers.push(
        blocker(
          'CUSTOMER_HAS_STORE_CREDIT',
          `${customerName(customer)} tiene saldo a favor; el dinero se queda en esta sucursal.`,
          { cents: money.storeCreditCents },
        ),
      );
    return blockers;
  }

  private async canMoveIn(actorId: string, tenantId: string) {
    const access = await this.authority.accessIn(actorId, tenantId);
    return access.kind === 'OK' && access.ability.can('move', 'Customer');
  }

  /** §4.1 targets without `targetTenantId`: active branches with move:Customer. */
  private async listTargets(
    actorId: string,
    originTenantId: string,
    customerId: string,
    money: CustomerMoney,
  ): Promise<CustomerMoveTargetView[]> {
    const out: CustomerMoveTargetView[] = [];
    for (const branch of await this.authority.memberBranches(actorId)) {
      if (branch.tenantId === originTenantId) continue;
      if (!(await this.canMoveIn(actorId, branch.tenantId))) continue;
      out.push(
        await this.assessTarget(
          this.prisma,
          actorId,
          originTenantId,
          customerId,
          branch.tenantId,
          money,
        ),
      );
    }
    return out;
  }

  /**
   * One target's verdict. `linkedCustomerId` (and the USE_LINKED mode) only
   * for a target the mover can act on (member of an active branch with
   * move:Customer): nothing about a foreign branch goes out.
   */
  private async assessTarget(
    db: Db,
    actorId: string,
    originTenantId: string,
    customerId: string,
    targetTenantId: string,
    money: CustomerMoney,
  ): Promise<CustomerMoveTargetView> {
    const view = (
      name: string | null,
      blockers: CustomerMoveBlocker<TargetBlockerCode>[],
      linkedCustomerId: string | null = null,
    ): CustomerMoveTargetView => ({
      tenantId: targetTenantId,
      name,
      mode: moveModeOf(money, linkedCustomerId),
      canMoveHere: blockers.length === 0,
      blockers,
      linkedCustomerId,
    });
    if (targetTenantId === originTenantId)
      return view(await this.reader.tenantName(db, targetTenantId), [
        blocker('SAME_BRANCH', 'El cliente ya está en esta sucursal.'),
      ]);
    const access = await this.authority.accessIn(actorId, targetTenantId);
    if (access.kind === 'NOT_A_MEMBER')
      return view(null, [
        blocker('NOT_A_MEMBER', 'No eres miembro de esa sucursal.'),
      ]);
    const name = await this.reader.tenantName(db, targetTenantId);
    if (access.kind === 'TENANT_INACTIVE')
      return view(name, [
        blocker('TARGET_INACTIVE', 'Esa sucursal está desactivada.'),
      ]);
    if (!access.ability.can('move', 'Customer'))
      return view(name, [
        blocker(
          'NO_PERMISSION',
          'No tienes permiso para mover clientes en esa sucursal.',
        ),
      ]);
    const linked = await this.reader.linkedIn(
      db,
      originTenantId,
      customerId,
      targetTenantId,
    );
    if (linked?.archived)
      return view(
        name,
        [
          blocker(
            'LINKED_CUSTOMER_ARCHIVED',
            `El cliente vinculado en ${name ?? 'esa sucursal'} está archivado. Restáuralo allá antes de moverlo.`,
            { customerId: linked.customerId },
          ),
        ],
        linked.customerId,
      );
    return view(name, [], linked?.customerId ?? null);
  }
}
