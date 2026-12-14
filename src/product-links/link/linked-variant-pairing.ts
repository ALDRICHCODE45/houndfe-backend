/**
 * linked-products / T10 (S9, S13, doc 75 §6.3) — `PUT /products/:id/linked/
 * variants`: pair or unpair variants by hand inside the product's group.
 *
 * Order:
 *   1. the product must be of the session branch (the 404 of
 *      `GET /products/:id`); it needs a real group (2+ members), else 404
 *      PRODUCT_NOT_LINKED;
 *   2. update:Product in every branch named in the body (membership and an
 *      active branch first), else 403 — the session branch's update:Product
 *      is the route's guard;
 *   3. ONE transaction: the product lock, the group lock (re-checking the
 *      group), the pairing planned in memory (variant-pairing.plan: 400
 *      INVALID_ARGUMENT for a variant that is not of those products, nothing
 *      written) and its rows written, with T12's PAIR_VARIANTS audit rows
 *      (one per other branch of the body) — all or nothing;
 *   4. T11 — that transaction retried on a unique / foreign key violation,
 *      serialization failure or deadlock (the product-linker classifier),
 *      at most 3 attempts; then 409 LINKED_CONCURRENT_UPDATE.
 * The answer is the updated map of the product's variants; `linkedIn` lists
 * only branches where the person has read:Product.
 */
import {
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import { BranchAuthority } from '../branch-authority';
import type {
  LinkedVariantView,
  VariantLinkRow,
  VariantPairInput,
} from './link.types';
import {
  type LinkEvent,
  type Membership,
  ProductLinkStore,
} from './product-link.store';
import { isRetryableLinkError, MAX_LINK_TX_ATTEMPTS } from './product-linker';
import { planPairing } from './variant-pairing.plan';

export const PRODUCT_NOT_LINKED = 'PRODUCT_NOT_LINKED';
export const LINKED_CONCURRENT_UPDATE = 'LINKED_CONCURRENT_UPDATE';

export function productNotLinked(): NotFoundException {
  return new NotFoundException({
    statusCode: HttpStatus.NOT_FOUND,
    error: PRODUCT_NOT_LINKED,
    code: PRODUCT_NOT_LINKED,
    message: 'The product is not linked to other branches',
  });
}

/** A group is a link only with 2+ members (doc 75 §1, §3.3). */
export function isRealGroup(m: Membership | null): m is Membership {
  return !!m && m.members.length > 1;
}

@Injectable()
export class LinkedVariantPairing {
  constructor(
    private readonly store: ProductLinkStore,
    private readonly authority: BranchAuthority,
  ) {}

  async pair(
    actorId: string,
    sessionTenantId: string,
    productId: string,
    links: VariantPairInput[],
  ): Promise<{ variants: LinkedVariantView[] }> {
    if (!(await this.store.productExists(sessionTenantId, productId))) {
      throw new EntityNotFoundError('Product', productId);
    }
    if (!isRealGroup(await this.store.membershipOf(sessionTenantId, productId)))
      throw productNotLinked();

    const targets = [...new Set(links.map((l) => l.tenantId))].filter(
      (t) => t !== sessionTenantId,
    );
    for (const tenantId of targets) {
      const access = await this.authority.accessIn(actorId, tenantId);
      if (access.kind !== 'OK' || !access.ability.can('update', 'Product')) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,
          error: 'Forbidden',
          message: `Pairing variants needs update:Product in branch ${tenantId}`,
        });
      }
    }

    const ref = { tenantId: sessionTenantId, productId };
    const { membership, variants, rows } = await this.withRetry(() =>
      this.store.transaction(async (tx) => {
        await this.store.lockProducts(tx, [ref]);
        const locked = await this.store.lockedMembership(tx, ref);
        if (!isRealGroup(locked)) throw productNotLinked();
        const state = await this.store.pairingState(
          tx,
          locked.groupId,
          locked.members,
        );
        const memberVariants = new Map(
          locked.members
            .filter((m) => m.tenantId !== sessionTenantId)
            .map((m) => [
              m.tenantId,
              (state.variants.get(m.tenantId) ?? []).map((v) => v.id),
            ]),
        );
        const sessionVariants = state.variants.get(sessionTenantId) ?? [];
        const plan = planPairing({
          sessionTenantId,
          sessionVariantIds: sessionVariants.map((v) => v.id),
          memberVariants,
          rows: state.rows,
          links,
          newKey: () => randomUUID(),
        });
        if (!plan.ok) throw new InvalidArgumentError(plan.message);
        await this.store.applyPairing(
          tx,
          locked.groupId,
          plan.deletes,
          plan.inserts,
        );
        // T12 — one PAIR_VARIANTS row per other branch of the body, in this
        // transaction (all or nothing with the pairing).
        await this.store.recordEvents(
          tx,
          pairEvents({
            actorId,
            sessionTenantId,
            productId,
            membership: locked,
            targets,
            changed: [...plan.deletes, ...plan.inserts],
          }),
        );
        const removed = new Set(plan.deletes.map((d) => d.variantId));
        return {
          membership: locked,
          variants: sessionVariants,
          rows: [
            ...state.rows.filter((r) => !removed.has(r.variantId)),
            ...plan.inserts,
          ],
        };
      }),
    );

    const readable = new Set<string>();
    for (const m of membership.members) {
      if (m.tenantId === sessionTenantId) continue;
      const access = await this.authority.accessIn(actorId, m.tenantId);
      if (access.kind === 'OK' && access.ability.can('read', 'Product')) {
        readable.add(m.tenantId);
      }
    }
    return { variants: viewOf(sessionTenantId, variants, rows, readable) };
  }

  /**
   * T11 — a concurrent writer of the same link rows outside these locks (a
   * copy, apply's addVariant, another pairing of a member) can abort the
   * transaction with a unique / foreign key violation, a serialization
   * failure or a deadlock: the whole transaction is retried (it re-reads
   * the state), like POST /product-links. After the last attempt: 409
   * LINKED_CONCURRENT_UPDATE (nothing written; the client may retry).
   * 400 / 403 / 404 decided inside are never retried.
   */
  private async withRetry<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        if (!isRetryableLinkError(error)) throw error;
        if (attempt >= MAX_LINK_TX_ATTEMPTS) throw concurrentUpdate();
      }
    }
  }
}

/**
 * T12 (doc 75 §8.1) — PAIR_VARIANTS, status PAIRED, per other branch named
 * in the body: source = this product, target = that branch's member
 * product; `fields` = the variantLinkKeys whose row of that branch was
 * inserted or deleted (first-seen order; empty when nothing changed there).
 */
function pairEvents(input: {
  actorId: string;
  sessionTenantId: string;
  productId: string;
  membership: Membership;
  targets: readonly string[];
  changed: readonly VariantLinkRow[];
}): LinkEvent[] {
  return input.targets.map((tenantId) => ({
    groupId: input.membership.groupId,
    actorId: input.actorId,
    sourceTenantId: input.sessionTenantId,
    targetTenantId: tenantId,
    sourceProductId: input.productId,
    targetProductId:
      input.membership.members.find((m) => m.tenantId === tenantId)
        ?.productId ?? null,
    op: 'PAIR_VARIANTS',
    fields: [
      ...new Set(
        input.changed
          .filter((r) => r.tenantId === tenantId)
          .map((r) => r.variantLinkKey),
      ),
    ],
    excludedKeys: [],
    warnings: [],
    status: 'PAIRED',
    reason: null,
    code: null,
  }));
}

function concurrentUpdate(): ConflictException {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    error: LINKED_CONCURRENT_UPDATE,
    code: LINKED_CONCURRENT_UPDATE,
    message:
      'The linked variants changed at the same time; nothing was written, try again',
  });
}

function viewOf(
  sessionTenantId: string,
  variants: ReadonlyArray<{ id: string; name: string }>,
  rows: readonly VariantLinkRow[],
  readable: ReadonlySet<string>,
): LinkedVariantView[] {
  const keyOf = new Map(
    rows
      .filter((r) => r.tenantId === sessionTenantId)
      .map((r) => [r.variantId, r.variantLinkKey]),
  );
  return variants.map((v) => {
    const key = keyOf.get(v.id) ?? null;
    return {
      variantId: v.id,
      name: v.name,
      variantLinkKey: key,
      linkedIn: key
        ? rows
            .filter(
              (r) =>
                r.variantLinkKey === key &&
                r.tenantId !== sessionTenantId &&
                readable.has(r.tenantId),
            )
            .map((r) => ({ tenantId: r.tenantId, variantId: r.variantId }))
            .sort((a, b) => a.tenantId.localeCompare(b.tenantId))
        : [],
    };
  });
}
