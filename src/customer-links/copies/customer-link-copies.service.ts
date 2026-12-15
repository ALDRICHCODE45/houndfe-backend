/**
 * linked-customers / T3 (S3, S4, S8, doc 76 §4.1) — «Copiar a»: copy a
 * customer of the session branch to other branches, as a linked copy.
 *
 * Per target branch, in order (each target is independent; one failing never
 * stops the others, and the source is never touched):
 *
 *   1. BranchAuthority.accessIn → SKIPPED NOT_A_MEMBER / TENANT_INACTIVE;
 *      then what the normal routes need there: `create:Customer`
 *      (POST /customers) and, when pets are copied and the source has
 *      active ones, `update:Customer` (POST /customers/:id/pets)
 *      → NO_PERMISSION.
 *   2. The source's group already has a customer there → ALREADY_LINKED
 *      (idempotent: a retry never duplicates).
 *   3. Duplicates there (only by what the copy carries: without `data` there
 *      is no phone / e-mail to match): unarchived customers with the same
 *      phone (canonical E.164) or e-mail, not in the source's group and not
 *      already decided DISTINCT with it.
 *        ASK (default) → SKIPPED POSSIBLE_DUPLICATE with the candidates;
 *        LINK → one candidate: link to it (LINKED, origin LINK) — only
 *               with `update:Customer` in the SESSION branch (linking,
 *               doc 76 §4.1 / §5.2 / §8), read once per request and only
 *               when a target resolves to LINK; without it SKIPPED
 *               NO_PERMISSION and nothing is linked; several →
 *               SKIPPED AMBIGUOUS_DUPLICATE; none → create;
 *        CREATE → create, and store DISTINCT for each candidate pair.
 *   4. The copy, in a fresh CLS scope of the TARGET branch as the real
 *      person (TenantRunnerService.runAsUser): CustomersService.create — the
 *      SAME use case as POST /customers (addresses as new copies) — with a
 *      DTO validated like that route; then every active pet through
 *      CustomerPetsService.create (POST /customers/:id/pets). Credit, store
 *      credit, isTrusted and archive state are never read nor sent (S8).
 *   5. A second transaction of that branch, same person, links it
 *      (CustomerLinkCopyStore.finishCopyInTx: per-source advisory lock,
 *      group create / join, member origin COPY, commercial payment method,
 *      DISTINCT decisions, CREATED audit row). If anything after the create
 *      fails (a pet refused, a concurrent copy won the branch, …) the copy
 *      is deleted through CustomersService.remove, so no unlinked duplicate
 *      stays and a retry starts clean.
 *
 * Every target writes one CustomerLinkEvent (op COPY) with the source and
 * target customer ids, status, reason, code and warnings. Ids of the target
 * are shown only to whoever may read customers there (`read:Customer`); a
 * `groupId` only for a real group (≥ 2 members).
 */
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CustomerPetsService } from '../../customer-pets/application/customer-pets.service';
import { CustomersService } from '../../customers/customers.service';
import { customerMovedError } from '../../customers/domain/customer-moved.error';
import { BranchAuthority } from '../../product-links/branch-authority';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import {
  assertCustomerCopyItems,
  buildCustomerCopy,
  classifyCustomerCopyError,
  copyMatchKeys,
  resolveInclude,
  type CustomerCopyPlan,
} from './customer-copy-payload';
import {
  AlreadyLinkedError,
  CustomerLinkCopyStore,
  GroupConflictError,
} from './customer-link-copy.store';
import type {
  CustomerCopyItem,
  CustomerCopyItemResult,
  CustomerCopyOutcome,
  CustomerCopyResult,
  CustomerCopyTarget,
  CustomerGroup,
  DuplicateCandidate,
  SourceCustomer,
} from './customer-copy.types';

/**
 * move-sale / T2 (doc 79 §4; S5) — why a customer COPY / LINK_EXISTING
 * requested by a sale move cannot be made (the move answers 400
 * RESOLUTION_INVALID with it).
 */
export class MoveCustomerRefusedError extends Error {
  constructor(
    readonly reason:
      | 'NOT_FOUND'
      | 'NOT_A_MEMBER'
      | 'TENANT_INACTIVE'
      | 'NO_PERMISSION'
      | 'ALREADY_LINKED'
      | 'GROUP_CONFLICT'
      | 'VALIDATION',
    message: string,
  ) {
    super(message);
    this.name = 'MoveCustomerRefusedError';
  }
}

/** What a move copy of a customer carries (no pets: S8 + no pet routes). */
const MOVE_COPY_INCLUDE = Object.freeze({
  data: true,
  fiscal: true,
  commercial: false,
  notes: true,
  addresses: true,
  pets: false,
});

/**
 * move-user-customer / T7 (doc 80 §4.2) — a customer MOVE copies everything
 * «Copiar a» can carry («con todo incluido»), pets included.
 */
export const CUSTOMER_MOVE_COPY_INCLUDE = Object.freeze({
  data: true,
  fiscal: true,
  commercial: true,
  notes: true,
  addresses: true,
  pets: true,
});

export interface CustomerCopyInput {
  actorId: string;
  sourceTenantId: string;
  sourceCustomerId: string;
  targets: CustomerCopyTarget[];
}

type SkippedResult = Extract<CustomerCopyResult, { status: 'SKIPPED' }>;

/**
 * Per-request state: `update:Customer` in the session branch (what linking
 * needs, doc 76 §5.2), resolved lazily and at most once per request.
 */
interface CopyRequest {
  canLinkInSession: () => Promise<boolean>;
}

interface Ctx {
  actorId: string;
  source: SourceCustomer;
  tenantId: string;
  canRead: boolean;
}

/** A group with the source alone is not a link (doc 76 §1). */
const linkedGroupId = (group: CustomerGroup | null): string | null =>
  group && group.members.length > 1 ? group.groupId : null;

const isLinkUniqueViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002' &&
  /CustomerLinkMember|customer_link_members/.test(
    JSON.stringify(error.meta ?? {}),
  );

@Injectable()
export class CustomerLinkCopies {
  private readonly logger = new Logger(CustomerLinkCopies.name);

  constructor(
    private readonly store: CustomerLinkCopyStore,
    private readonly authority: BranchAuthority,
    private readonly runner: TenantRunnerService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly customers: CustomersService,
    private readonly pets: CustomerPetsService,
  ) {}

  /** Request-level 400s (doc 76 §10); call before writing anything. */
  assertItems(sourceTenantId: string, items: readonly CustomerCopyItem[]) {
    assertCustomerCopyItems(sourceTenantId, items);
  }

  /** POST /customer-links/copies — every item validated before any copy. */
  async copyItems(
    actorId: string,
    sourceTenantId: string,
    items: readonly CustomerCopyItem[],
  ): Promise<{ items: CustomerCopyItemResult[] }> {
    this.assertItems(sourceTenantId, items);
    // move-user-customer / T8 (doc 80 §4.4) — a customer archived by a move
    // is never copied: the whole request answers 409 CUSTOMER_MOVED before
    // anything is written (one works with the target's customer).
    const moved = await this.store.movedSource(
      sourceTenantId,
      items.map((i) => i.sourceCustomerId),
    );
    if (moved) throw customerMovedError(moved);
    const request = this.newRequest(actorId, sourceTenantId);
    const out: CustomerCopyItemResult[] = [];
    for (const item of items) {
      const outcome = await this.copy(
        {
          actorId,
          sourceTenantId,
          sourceCustomerId: item.sourceCustomerId,
          targets: item.targets,
        },
        request,
      );
      out.push(
        outcome
          ? { sourceCustomerId: item.sourceCustomerId, ...outcome }
          : {
              sourceCustomerId: item.sourceCustomerId,
              groupId: null,
              results: [],
              error: 'NOT_FOUND',
            },
      );
    }
    return { items: out };
  }

  /**
   * Copies one customer of `sourceTenantId` to every target, in order.
   * Returns null when the customer is not in `sourceTenantId`. The targets
   * must have passed `assertItems`.
   */
  async copy(
    input: CustomerCopyInput,
    request: CopyRequest = this.newRequest(input.actorId, input.sourceTenantId),
  ): Promise<CustomerCopyOutcome | null> {
    const source = await this.store.loadSource(
      input.sourceTenantId,
      input.sourceCustomerId,
    );
    if (!source) return null;
    const results: CustomerCopyResult[] = [];
    for (const target of input.targets) {
      results.push(await this.copyOne(input.actorId, source, target, request));
    }
    const group = await this.store.findGroup(source.tenantId, source.id);
    return { groupId: linkedGroupId(group), results };
  }

  private async copyOne(
    actorId: string,
    source: SourceCustomer,
    target: CustomerCopyTarget,
    request: CopyRequest,
  ): Promise<CustomerCopyResult> {
    const tenantId = target.tenantId;
    const include = resolveInclude(target.include);
    const onDuplicate = target.onDuplicate ?? 'ASK';

    const access = await this.authority.accessIn(actorId, tenantId);
    if (access.kind !== 'OK') {
      return this.skip(
        { actorId, source, tenantId, canRead: false },
        access.kind,
      );
    }
    const ctx: Ctx = {
      actorId,
      source,
      tenantId,
      canRead: access.ability.can('read', 'Customer'),
    };
    const copiesPets = include.pets && source.pets.length > 0;
    if (
      !access.ability.can('create', 'Customer') ||
      // POST /customers/:id/pets requires update:Customer.
      (copiesPets && !access.ability.can('update', 'Customer'))
    ) {
      return this.skip(ctx, 'NO_PERMISSION');
    }

    const group = await this.store.findGroup(source.tenantId, source.id);
    const there = group?.members.find((m) => m.tenantId === tenantId);
    if (there) return this.alreadyLinked(ctx, there.customerId, group);

    const keys = copyMatchKeys(source, include);
    const candidates =
      keys.phonePairs.length || keys.email
        ? await this.store.findDuplicates(
            tenantId,
            { tenantId: source.tenantId, id: source.id },
            keys,
            group?.groupId ?? null,
          )
        : [];
    if (candidates.length) {
      if (onDuplicate === 'ASK') {
        return this.skip(
          ctx,
          'POSSIBLE_DUPLICATE',
          {
            candidates: this.candidateViews(ctx, candidates),
          },
          linkedGroupId(group),
        );
      }
      if (onDuplicate === 'LINK') {
        if (candidates.length > 1) {
          return this.skip(
            ctx,
            'AMBIGUOUS_DUPLICATE',
            {
              candidates: this.candidateViews(ctx, candidates),
            },
            linkedGroupId(group),
          );
        }
        // Linking needs update:Customer in the session branch (§5.2).
        if (!(await request.canLinkInSession())) {
          return this.skip(ctx, 'NO_PERMISSION', {}, linkedGroupId(group), []);
        }
        return this.linkExisting(ctx, candidates[0].customerId);
      }
    }

    let plan: CustomerCopyPlan;
    try {
      plan = buildCustomerCopy(source, include);
    } catch (error) {
      return this.onError(ctx, error, []);
    }
    const distinctFrom =
      onDuplicate === 'CREATE'
        ? candidates.map((c) => ({
            customerId: c.customerId,
            matchedBy: c.matchedBy,
          }))
        : [];
    return this.createCopy(ctx, plan, distinctFrom);
  }

  /**
   * move-sale / T2 (doc 79 §4; S5) — the customer COPY of a sale move: a
   * linked copy of the sale's customer in `targetTenantId`, inside the
   * CALLER'S transaction (the move's single all-or-nothing transaction)
   * with the CLS tenant already set to the target. What «Copiar a» does,
   * minus pets: `create:Customer` there; the source's group already having
   * a customer there → ALREADY_LINKED (the preview would have shown it
   * LINKED); the duplicates the person saw in the preview and passed over
   * are recorded DISTINCT (onDuplicate CREATE); the row
   * (CustomerLinkCopyStore.createCopyCustomerInTx) and the link + CREATED
   * audit row (finishCopyInTx). Throws MoveCustomerRefusedError.
   */
  async copyForMove(input: {
    actorId: string;
    sourceTenantId: string;
    sourceCustomerId: string;
    targetTenantId: string;
  }): Promise<{ customerId: string }> {
    this.assertMoveScope(input.targetTenantId);
    const access = await this.authority.accessIn(
      input.actorId,
      input.targetTenantId,
    );
    if (access.kind !== 'OK') {
      throw new MoveCustomerRefusedError(
        access.kind,
        'Not an active member of the target branch',
      );
    }
    if (!access.ability.can('create', 'Customer')) {
      throw new MoveCustomerRefusedError(
        'NO_PERMISSION',
        'Creating customers in the target branch is not allowed',
      );
    }
    const source = await this.store.loadSource(
      input.sourceTenantId,
      input.sourceCustomerId,
    );
    if (!source) {
      throw new MoveCustomerRefusedError('NOT_FOUND', 'Customer not found');
    }
    const group = await this.store.findGroup(source.tenantId, source.id);
    if (group?.members.some((m) => m.tenantId === input.targetTenantId)) {
      throw new MoveCustomerRefusedError(
        'ALREADY_LINKED',
        'The customer is already linked in the target branch',
      );
    }
    let plan: CustomerCopyPlan;
    try {
      plan = buildCustomerCopy(source, { ...MOVE_COPY_INCLUDE });
    } catch (error) {
      const kind = classifyCustomerCopyError(error);
      if (kind.kind === 'VALIDATION') {
        throw new MoveCustomerRefusedError('VALIDATION', kind.message);
      }
      throw error;
    }
    const keys = copyMatchKeys(source, { ...MOVE_COPY_INCLUDE });
    const candidates =
      keys.phonePairs.length || keys.email
        ? await this.store.findDuplicates(
            input.targetTenantId,
            { tenantId: source.tenantId, id: source.id },
            keys,
            group?.groupId ?? null,
          )
        : [];
    const customerId = await this.store.createCopyCustomerInTx(
      input.targetTenantId,
      plan.dto,
    );
    await this.store.finishCopyInTx({
      actorId: input.actorId,
      source: { tenantId: source.tenantId, id: source.id },
      targetTenantId: input.targetTenantId,
      targetCustomerId: customerId,
      preferredPaymentMethod: plan.preferredPaymentMethod,
      distinctFrom: candidates.map((c) => ({
        customerId: c.customerId,
        matchedBy: c.matchedBy,
      })),
      fields: plan.fields,
    });
    return { customerId };
  }

  /**
   * move-sale / T2 (doc 79 §4; S5) — the customer LINK_EXISTING of a sale
   * move: links the sale's customer with an existing, unarchived customer of
   * the target, in the CALLER'S transaction (target tenant scope). The
   * linking rule of doc 76 §5.2: `update:Customer` in the SESSION (origin)
   * branch and an active membership in the target. Group rules of
   * CustomerLinkCopyStore.linkExistingInTx (ALREADY_LINKED, GROUP_CONFLICT).
   */
  async linkForMove(input: {
    actorId: string;
    sourceTenantId: string;
    sourceCustomerId: string;
    targetTenantId: string;
    targetCustomerId: string;
  }): Promise<void> {
    this.assertMoveScope(input.targetTenantId);
    const [session, target] = await Promise.all([
      this.authority.accessIn(input.actorId, input.sourceTenantId),
      this.authority.accessIn(input.actorId, input.targetTenantId),
    ]);
    if (target.kind !== 'OK') {
      throw new MoveCustomerRefusedError(
        target.kind,
        'Not an active member of the target branch',
      );
    }
    if (session.kind !== 'OK' || !session.ability.can('update', 'Customer')) {
      throw new MoveCustomerRefusedError(
        'NO_PERMISSION',
        'Linking customers needs update:Customer in this branch',
      );
    }
    const exists = await this.tenantPrisma.getClient().customer.findFirst({
      where: {
        tenantId: input.targetTenantId,
        id: input.targetCustomerId,
        archivedAt: null,
      },
      select: { id: true },
    });
    if (!exists) {
      throw new MoveCustomerRefusedError(
        'NOT_FOUND',
        'The customer does not exist in the target branch',
      );
    }
    try {
      await this.store.linkExistingInTx({
        actorId: input.actorId,
        source: { tenantId: input.sourceTenantId, id: input.sourceCustomerId },
        targetTenantId: input.targetTenantId,
        targetCustomerId: input.targetCustomerId,
      });
    } catch (error) {
      if (error instanceof GroupConflictError) {
        throw new MoveCustomerRefusedError('GROUP_CONFLICT', error.message);
      }
      if (error instanceof AlreadyLinkedError) {
        throw new MoveCustomerRefusedError('ALREADY_LINKED', error.message);
      }
      throw error;
    }
  }

  /**
   * move-user-customer / T7 (doc 80 §4.3 step 1-2, onDuplicate CREATE_NEW) —
   * the linked copy of a moved customer, inside the CALLER'S transaction
   * (the customer move's) with the CLS tenant set to the target. What
   * «Copiar a» does with every include group (CUSTOMER_MOVE_COPY_INCLUDE):
   * the row and its address copies (createCopyCustomerInTx), every active
   * pet through CustomerPetsService.create (POST /customers/:id/pets, which
   * joins the ambient transaction), then the link + DISTINCT decisions for
   * the matches the person passed over + CREATED audit row
   * (finishCopyInTx). Permissions are the move's (`move:Customer` in both
   * branches, doc 80 §2), checked by the caller. Throws
   * MoveCustomerRefusedError (NOT_FOUND / ALREADY_LINKED / VALIDATION).
   */
  async copyForCustomerMove(input: {
    actorId: string;
    sourceTenantId: string;
    sourceCustomerId: string;
    targetTenantId: string;
    distinctFrom: Array<{
      customerId: string;
      matchedBy: DuplicateCandidate['matchedBy'];
    }>;
  }): Promise<{ customerId: string }> {
    this.assertMoveScope(input.targetTenantId);
    const source = await this.store.loadSource(
      input.sourceTenantId,
      input.sourceCustomerId,
    );
    if (!source) {
      throw new MoveCustomerRefusedError('NOT_FOUND', 'Customer not found');
    }
    const group = await this.store.findGroup(source.tenantId, source.id);
    if (group?.members.some((m) => m.tenantId === input.targetTenantId)) {
      throw new MoveCustomerRefusedError(
        'ALREADY_LINKED',
        'The customer is already linked in the target branch',
      );
    }
    let plan: CustomerCopyPlan;
    try {
      plan = buildCustomerCopy(source, { ...CUSTOMER_MOVE_COPY_INCLUDE });
    } catch (error) {
      const kind = classifyCustomerCopyError(error);
      if (kind.kind === 'VALIDATION') {
        throw new MoveCustomerRefusedError('VALIDATION', kind.message);
      }
      throw error;
    }
    const customerId = await this.store.createCopyCustomerInTx(
      input.targetTenantId,
      plan.dto,
    );
    try {
      for (const pet of plan.pets) {
        await this.pets.create(customerId, pet.input, 'POS');
      }
    } catch (error) {
      const kind = classifyCustomerCopyError(error);
      if (kind.kind === 'VALIDATION') {
        throw new MoveCustomerRefusedError('VALIDATION', kind.message);
      }
      throw error;
    }
    await this.store.finishCopyInTx({
      actorId: input.actorId,
      source: { tenantId: source.tenantId, id: source.id },
      targetTenantId: input.targetTenantId,
      targetCustomerId: customerId,
      preferredPaymentMethod: plan.preferredPaymentMethod,
      distinctFrom: input.distinctFrom,
      fields: plan.fields,
    });
    return { customerId };
  }

  /**
   * move-user-customer / T7 (doc 80 §4.3, onDuplicate LINK_EXISTING) — links
   * the moved customer with an existing, unarchived (and not moved) customer
   * of the target, in the CALLER'S transaction (target tenant scope). The
   * group rules of CustomerLinkCopyStore.linkExistingInTx (ALREADY_LINKED,
   * GROUP_CONFLICT) and its LINKED audit row. Permissions are the move's
   * (`move:Customer` in both branches), checked by the caller.
   */
  async linkForCustomerMove(input: {
    actorId: string;
    sourceTenantId: string;
    sourceCustomerId: string;
    targetTenantId: string;
    targetCustomerId: string;
  }): Promise<void> {
    this.assertMoveScope(input.targetTenantId);
    const exists = await this.tenantPrisma.getClient().customer.findFirst({
      where: {
        tenantId: input.targetTenantId,
        id: input.targetCustomerId,
        archivedAt: null,
        movedToTenantId: null,
      },
      select: { id: true },
    });
    if (!exists) {
      throw new MoveCustomerRefusedError(
        'NOT_FOUND',
        'The customer does not exist in the target branch',
      );
    }
    try {
      await this.store.linkExistingInTx({
        actorId: input.actorId,
        source: { tenantId: input.sourceTenantId, id: input.sourceCustomerId },
        targetTenantId: input.targetTenantId,
        targetCustomerId: input.targetCustomerId,
      });
    } catch (error) {
      if (error instanceof GroupConflictError) {
        throw new MoveCustomerRefusedError('GROUP_CONFLICT', error.message);
      }
      if (error instanceof AlreadyLinkedError) {
        throw new MoveCustomerRefusedError('ALREADY_LINKED', error.message);
      }
      throw error;
    }
  }

  /**
   * move-user-customer / T7 (doc 80 §4.4, doc 76 §7.1) — the MOVED event of
   * the link history (op MOVED, status MOVED): origin customer → target
   * customer, in the caller's (move) transaction, after the link exists.
   */
  async recordMovedForCustomerMove(input: {
    actorId: string;
    sourceTenantId: string;
    sourceCustomerId: string;
    targetTenantId: string;
    targetCustomerId: string;
  }): Promise<void> {
    this.assertMoveScope(input.targetTenantId);
    await this.store.recordMovedInTx(input);
  }

  private assertMoveScope(targetTenantId: string): void {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error(
        'A move copy / link must run inside the move transaction',
      );
    }
    if (this.tenantPrisma.getTenantId() !== targetTenantId) {
      throw new Error('A move copy / link must run in the target tenant scope');
    }
  }

  /** The session-branch ability, built on first need and then reused. */
  private newRequest(actorId: string, sessionTenantId: string): CopyRequest {
    let canLink: Promise<boolean> | null = null;
    return {
      canLinkInSession: () =>
        (canLink ??= this.authority
          .abilityIn(actorId, sessionTenantId)
          .then((ability) => ability.can('update', 'Customer'))),
    };
  }

  /** Steps 4 and 5: create (as the person, in the target), then link. */
  private async createCopy(
    ctx: Ctx,
    plan: CustomerCopyPlan,
    distinctFrom: Array<{
      customerId: string;
      matchedBy: DuplicateCandidate['matchedBy'];
    }>,
  ): Promise<CustomerCopyResult> {
    const { actorId, source, tenantId } = ctx;
    let customerId: string | null = null;
    try {
      await this.runner.runAsUser(tenantId, actorId, async () => {
        const created = (await this.customers.create(plan.dto)) as {
          id: string;
        };
        customerId = created.id;
        for (const pet of plan.pets) {
          await this.pets.create(created.id, pet.input, 'POS');
        }
      });
    } catch (error) {
      if (customerId) await this.discardCopy(ctx, customerId);
      return this.onError(ctx, error, plan.fields);
    }
    const copyId: string = customerId!;

    try {
      await this.runner.runAsUser(tenantId, actorId, () =>
        this.tenantPrisma.runInTransaction(() =>
          this.store.finishCopyInTx({
            actorId,
            source: { tenantId: source.tenantId, id: source.id },
            targetTenantId: tenantId,
            targetCustomerId: copyId,
            preferredPaymentMethod: plan.preferredPaymentMethod,
            distinctFrom,
            fields: plan.fields,
          }),
        ),
      );
    } catch (error) {
      await this.discardCopy(ctx, copyId);
      return this.onLinkError(ctx, error, plan.fields);
    }
    return { tenantId, status: 'CREATED', customerId: copyId };
  }

  /** onDuplicate LINK with exactly one candidate. */
  private async linkExisting(
    ctx: Ctx,
    candidateId: string,
  ): Promise<CustomerCopyResult> {
    const { actorId, source, tenantId } = ctx;
    try {
      await this.runner.runAsUser(tenantId, actorId, () =>
        this.tenantPrisma.runInTransaction(() =>
          this.store.linkExistingInTx({
            actorId,
            source: { tenantId: source.tenantId, id: source.id },
            targetTenantId: tenantId,
            targetCustomerId: candidateId,
          }),
        ),
      );
    } catch (error) {
      if (error instanceof GroupConflictError) {
        const group = await this.store.findGroup(source.tenantId, source.id);
        return this.skip(
          ctx,
          'VALIDATION',
          { code: error.code, message: error.message },
          linkedGroupId(group),
          [],
          candidateId,
        );
      }
      return this.onLinkError(ctx, error, []);
    }
    return {
      tenantId,
      status: 'LINKED',
      customerId: ctx.canRead ? candidateId : null,
    };
  }

  /** Removes an unlinked copy as the person, in the target; never throws. */
  private async discardCopy(ctx: Ctx, customerId: string): Promise<void> {
    try {
      await this.runner.runAsUser(ctx.tenantId, ctx.actorId, () =>
        this.customers.remove(customerId),
      );
    } catch (error) {
      this.logger.error(
        `Could not remove the unlinked copy ${customerId} of customer ${ctx.source.id} in ${ctx.tenantId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private async onLinkError(
    ctx: Ctx,
    error: unknown,
    fields: string[],
  ): Promise<CustomerCopyResult> {
    const group = await this.store.findGroup(
      ctx.source.tenantId,
      ctx.source.id,
    );
    if (error instanceof AlreadyLinkedError) {
      return this.alreadyLinked(ctx, error.customerId, group);
    }
    const there = group?.members.find((m) => m.tenantId === ctx.tenantId);
    if (isLinkUniqueViolation(error) && there) {
      return this.alreadyLinked(ctx, there.customerId, group);
    }
    return this.onError(ctx, error, fields, group);
  }

  /** What the create / pet / link path threw in the target. */
  private async onError(
    ctx: Ctx,
    error: unknown,
    fields: string[],
    knownGroup?: CustomerGroup | null,
  ): Promise<CustomerCopyResult> {
    const group =
      knownGroup !== undefined
        ? knownGroup
        : await this.store.findGroup(ctx.source.tenantId, ctx.source.id);
    const kind = classifyCustomerCopyError(error);
    if (kind.kind === 'VALIDATION') {
      return this.skip(
        ctx,
        'VALIDATION',
        { code: kind.code, message: kind.message },
        linkedGroupId(group),
        fields,
      );
    }
    this.logger.error(
      `Copy of customer ${ctx.source.id} (${ctx.source.tenantId}) to ${ctx.tenantId} failed`,
      error instanceof Error ? error.stack : String(error),
    );
    await this.audit(ctx, linkedGroupId(group), fields, {
      status: 'FAILED',
      reason: 'UNEXPECTED',
      code: null,
      targetCustomerId: null,
    });
    return { tenantId: ctx.tenantId, status: 'FAILED', reason: 'UNEXPECTED' };
  }

  private alreadyLinked(
    ctx: Ctx,
    customerId: string,
    group: CustomerGroup | null,
  ): Promise<CustomerCopyResult> {
    return this.skip(
      ctx,
      'ALREADY_LINKED',
      { customerId: ctx.canRead ? customerId : null },
      linkedGroupId(group),
      [],
      customerId,
    );
  }

  private candidateViews(ctx: Ctx, candidates: DuplicateCandidate[]) {
    return candidates.map((c) => ({
      customerId: ctx.canRead ? c.customerId : null,
      customerName: c.customerName,
      matchedBy: c.matchedBy,
    }));
  }

  private async skip(
    ctx: Ctx,
    reason: SkippedResult['reason'],
    extra: Partial<SkippedResult> = {},
    groupId: string | null = null,
    fields: string[] = [],
    targetCustomerId: string | null = null,
  ): Promise<CustomerCopyResult> {
    await this.audit(ctx, groupId, fields, {
      status: 'SKIPPED',
      reason,
      code: extra.code ?? null,
      targetCustomerId,
    });
    return { tenantId: ctx.tenantId, status: 'SKIPPED', reason, ...extra };
  }

  /** One audit row per target (doc 76 §7); never changes the result. */
  private async audit(
    ctx: Ctx,
    groupId: string | null,
    fields: string[],
    outcome: {
      status: 'SKIPPED' | 'FAILED';
      reason: string;
      code: string | null;
      targetCustomerId: string | null;
    },
  ): Promise<void> {
    try {
      await this.store.recordEvent({
        groupId,
        actorId: ctx.actorId,
        sourceTenantId: ctx.source.tenantId,
        targetTenantId: ctx.tenantId,
        sourceCustomerId: ctx.source.id,
        targetCustomerId: outcome.targetCustomerId,
        fields,
        warnings: [],
        status: outcome.status,
        reason: outcome.reason,
        code: outcome.code,
      });
    } catch (error) {
      this.logger.error(
        `Could not audit the copy of customer ${ctx.source.id} to ${ctx.tenantId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
