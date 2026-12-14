/**
 * move-sale / T2 (doc 79 §3, §4; S5) — the product and customer resolutions
 * a move applies, all INSIDE the move transaction (a later failure of the
 * move rolls them back with everything else; nothing is left behind):
 *
 *   product COPY           ProductLinkCopies.copyForMove (target scope): the
 *                          «Copiar a» use cases on the ambient transaction,
 *                          a linked copy without stock and without images.
 *                          Like POST /product-links/copies: `read:Product`
 *                          in the session (origin) branch, `create:Product`
 *                          in the target (verify COPY rules).
 *   product LINK_EXISTING  the linking core of POST /product-links (doc 75
 *                          §6.2): ProductLinkStore locks, state and writes +
 *                          link-planner, on the move's client without tenant
 *                          filter (its reads name both tenants). Rules:
 *                          `update:Product` in every involved branch (the
 *                          linker's rule) and `read:Product` in the target
 *                          (doc 79 §3 «que la persona pueda leer»); the target
 *                          product active, without lots, not bulk (M3).
 *   customer COPY          CustomerLinkCopies.copyForMove (target scope).
 *                          Like POST /customer-links/copies: `read:Customer`
 *                          in the session (origin) branch, `create:Customer`
 *                          in the target.
 *   customer LINK_EXISTING CustomerLinkCopies.linkForMove (target scope),
 *                          the customer chosen or sealed in a duplicate-check
 *                          match token of (person, origin, target).
 *
 * Every refusal is a 400 RESOLUTION_INVALID with the reason.
 */
import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  CustomerLinkCopies,
  MoveCustomerRefusedError,
} from '../../customer-links/copies/customer-link-copies.service';
import { MatchTokenSealer } from '../../customer-links/duplicates/match-token';
import { BranchAuthority } from '../../product-links/branch-authority';
import { classifyCopyError } from '../../product-links/copies/linked-copy-payload';
import {
  MoveCopyRefusedError,
  ProductLinkCopies,
} from '../../product-links/copies/product-link-copies.service';
import { planLink } from '../../product-links/link/link-planner';
import type { LinkMemberRef } from '../../product-links/link/link.types';
import { ProductLinkStore } from '../../product-links/link/product-link.store';
import { DomainError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { MoveRuleError } from '../domain/move-command';
import { targetProductProblem } from './sale-move.reader';
import { MoveTenantScope } from './move-tenant-scope';
import { SaleMoveStore } from './sale-move.store';

export const resolutionInvalid = (
  field: string,
  reason: string,
  message: string,
) =>
  new MoveRuleError(400, 'RESOLUTION_INVALID', `${field}: ${message}`, {
    field,
    reason,
  });

export interface MoveParties {
  actorId: string;
  originTenantId: string;
  targetTenantId: string;
}

@Injectable()
export class MoveResolutions {
  constructor(
    private readonly scope: MoveTenantScope,
    private readonly store: SaleMoveStore,
    private readonly productCopies: ProductLinkCopies,
    private readonly customerCopies: CustomerLinkCopies,
    private readonly linkStore: ProductLinkStore,
    private readonly authority: BranchAuthority,
    private readonly sealer: MatchTokenSealer,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  /**
   * The session-branch read the normal copy endpoint requires (its route
   * guard: `read:Product` / `read:Customer` in the session branch).
   */
  private async requireOriginRead(
    parties: MoveParties,
    subject: 'Product' | 'Customer',
    field: 'productResolutions' | 'customerResolution',
  ): Promise<void> {
    const ability = await this.authority.abilityIn(
      parties.actorId,
      parties.originTenantId,
    );
    if (!ability.can('read', subject))
      throw resolutionInvalid(
        field,
        'NO_PERMISSION',
        `copying needs read:${subject} in this branch`,
      );
  }

  /** COPY of one origin product: the copy and its variant pairs. */
  async copyProduct(
    parties: MoveParties,
    originProductId: string,
  ): Promise<{ productId: string; variantOf: Map<string, string> }> {
    await this.requireOriginRead(parties, 'Product', 'productResolutions');
    try {
      const copy = await this.scope.run(
        parties.targetTenantId,
        parties.actorId,
        () =>
          this.productCopies.copyForMove({
            actorId: parties.actorId,
            sourceTenantId: parties.originTenantId,
            sourceProductId: originProductId,
            targetTenantId: parties.targetTenantId,
          }),
      );
      return {
        productId: copy.productId,
        variantOf: new Map(
          copy.variants.map((v) => [v.sourceVariantId, v.targetVariantId]),
        ),
      };
    } catch (error) {
      if (error instanceof MoveCopyRefusedError)
        throw resolutionInvalid(
          'productResolutions',
          error.reason,
          error.message,
        );
      // What POST /products would answer there (doc 75 §4.3).
      const kind = classifyCopyError(error);
      if (kind.kind === 'SKU_TAKEN' || kind.kind === 'BARCODE_TAKEN')
        throw resolutionInvalid(
          'productResolutions',
          kind.kind,
          'the code of the product is taken in the target branch',
        );
      if (kind.kind === 'VALIDATION')
        throw resolutionInvalid('productResolutions', kind.code, kind.message);
      throw error;
    }
  }

  /** LINK_EXISTING of one origin product with a product of the target. */
  async linkProduct(
    parties: MoveParties,
    originProductId: string,
    targetProductId: string,
  ): Promise<void> {
    const { actorId, originTenantId, targetTenantId } = parties;
    const [origin, target] = await Promise.all([
      this.authority.accessIn(actorId, originTenantId),
      this.authority.accessIn(actorId, targetTenantId),
    ]);
    if (
      origin.kind !== 'OK' ||
      target.kind !== 'OK' ||
      !origin.ability.can('update', 'Product') ||
      !target.ability.can('update', 'Product') ||
      !target.ability.can('read', 'Product')
    ) {
      throw resolutionInvalid(
        'productResolutions',
        'NO_PERMISSION',
        'linking products needs update:Product in both branches and read:Product in the target',
      );
    }
    const product = await this.scope.run(targetTenantId, actorId, () =>
      this.store.targetProduct(targetTenantId, targetProductId),
    );
    if (!product)
      throw resolutionInvalid(
        'productResolutions',
        'NOT_FOUND',
        'the target product does not exist in the target branch',
      );
    const problem = targetProductProblem(product);
    if (problem)
      throw resolutionInvalid(
        'productResolutions',
        `TARGET_${problem}`,
        `«${product.name}» cannot take a moved line (${problem})`,
      );

    const members: LinkMemberRef[] = [
      { tenantId: originTenantId, productId: originProductId },
      { tenantId: targetTenantId, productId: targetProductId },
    ];
    await this.scope.runUnscoped(async () => {
      const tx =
        this.tenantPrisma.getClient() as unknown as Prisma.TransactionClient;
      await this.linkStore.lockProducts(tx, members);
      const state = await this.linkStore.loadState(tx, members, { lock: true });
      const decision = planLink(members, state);
      if (decision.kind === 'SKIP') {
        // Already linked together (e.g. a second line of the product).
        const together =
          decision.reason === 'ALREADY_LINKED' &&
          state.memberships.filter((m) => m.groupId === decision.groupId)
            .length === members.length;
        if (together) return;
        throw resolutionInvalid(
          'productResolutions',
          decision.reason,
          'the products cannot be linked (doc 75 §6.2)',
        );
      }
      for (const tenantId of decision.plan.involvedTenantIds) {
        const access = await this.authority.accessIn(actorId, tenantId);
        if (access.kind !== 'OK' || !access.ability.can('update', 'Product'))
          throw resolutionInvalid(
            'productResolutions',
            'NO_PERMISSION',
            'linking would change a branch you cannot edit products in',
          );
      }
      const groupId = await this.linkStore.writePlan(
        tx,
        actorId,
        decision.plan,
      );
      const productOf = new Map(
        [...state.groups.flatMap((g) => g.members), ...members].map((m) => [
          m.tenantId,
          m.productId,
        ]),
      );
      await this.linkStore.recordEvents(
        tx,
        decision.plan.involvedTenantIds.map((tenantId) => ({
          groupId,
          actorId,
          sourceTenantId: originTenantId,
          targetTenantId: tenantId,
          sourceProductId: originProductId,
          targetProductId: productOf.get(tenantId) ?? null,
          op: 'LINK' as const,
          fields: [],
          excludedKeys: [],
          warnings: [],
          status: 'LINKED',
          reason: 'SALE_MOVE',
          code: null,
        })),
      );
    });
  }

  /** COPY of the sale's customer; its id in the target. */
  async copyCustomer(
    parties: MoveParties,
    originCustomerId: string,
  ): Promise<string> {
    await this.requireOriginRead(parties, 'Customer', 'customerResolution');
    try {
      const { customerId } = await this.scope.run(
        parties.targetTenantId,
        parties.actorId,
        () =>
          this.customerCopies.copyForMove({
            actorId: parties.actorId,
            sourceTenantId: parties.originTenantId,
            sourceCustomerId: originCustomerId,
            targetTenantId: parties.targetTenantId,
          }),
      );
      return customerId;
    } catch (error) {
      throw this.customerError(error);
    }
  }

  /**
   * The customer a LINK_EXISTING names: the id sent, or the one sealed in a
   * duplicate-check match token of (person, origin, target).
   */
  resolveCustomerChoice(
    parties: MoveParties,
    choice: { targetCustomerId: string | null; matchToken: string | null },
  ): string {
    if (choice.targetCustomerId) return choice.targetCustomerId;
    const id = this.sealer.open(
      {
        userId: parties.actorId,
        sessionTenantId: parties.originTenantId,
        otherTenantId: parties.targetTenantId,
      },
      choice.matchToken ?? '',
    );
    if (!id)
      throw resolutionInvalid(
        'customerResolution',
        'MATCH_TOKEN_EXPIRED',
        'the match token expired or is invalid; preview again',
      );
    return id;
  }

  /** LINK_EXISTING of the sale's customer with a customer of the target. */
  async linkCustomer(
    parties: MoveParties,
    originCustomerId: string,
    targetCustomerId: string,
  ): Promise<void> {
    try {
      await this.scope.run(parties.targetTenantId, parties.actorId, () =>
        this.customerCopies.linkForMove({
          actorId: parties.actorId,
          sourceTenantId: parties.originTenantId,
          sourceCustomerId: originCustomerId,
          targetTenantId: parties.targetTenantId,
          targetCustomerId,
        }),
      );
    } catch (error) {
      throw this.customerError(error);
    }
  }

  private customerError(error: unknown): unknown {
    if (error instanceof MoveCustomerRefusedError)
      return resolutionInvalid(
        'customerResolution',
        error.reason,
        error.message,
      );
    if (error instanceof DomainError)
      return resolutionInvalid(
        'customerResolution',
        'VALIDATION',
        error.message,
      );
    return error;
  }
}
