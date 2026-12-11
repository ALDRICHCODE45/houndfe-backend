/**
 * linked-products / T3 (S1, S2, S3, S5, S9, S10, doc 75 §4) — create a
 * product of the session branch in other branches.
 *
 * Per target branch, in order (each target is independent; one failing never
 * stops the others, and the source is never touched):
 *
 *   1. BranchAuthority.accessIn → SKIPPED NOT_A_MEMBER / TENANT_INACTIVE;
 *      then the permission POST /products needs there (`create:Product`;
 *      the create route asks nothing else, a barcode included) → NO_PERMISSION.
 *   2. The source's group already has a product there → ALREADY_LINKED
 *      (idempotent: a retry never duplicates).
 *   3. The CreateProductDto of the copy (buildCopyPayload) → VALIDATION when
 *      the target does not fit the source.
 *   4. ProductsService.create — the SAME use case as POST /products — in a
 *      fresh CLS scope of the TARGET branch, as the real person
 *      (TenantRunnerService.runAsUser), in its own transaction exactly like
 *      a normal create there (every validation, the SKU / barcode checks
 *      under their locks, the INITIAL stock journal with the person as
 *      actor; the response is built after the commit). Then a second
 *      transaction of that branch writes the variant prices, the link rows
 *      and the CREATED audit row (ProductLinkCopyStore.finishCopyInTx); if
 *      it fails (a concurrent copy won the branch, or anything else) the
 *      copy is removed through ProductsService.remove, so no unlinked
 *      duplicate stays and a retry starts clean.
 *   5. Errors → SKU_TAKEN / BARCODE_TAKEN (with the product holding the code
 *      there), VALIDATION (code, message), or FAILED UNEXPECTED (logged).
 *
 * Images are NOT copied: the storage port can upload and delete but not read
 * or copy an object, so a copy cannot get its own files (sharing the source's
 * URL would break when the source deletes its image). A copy of a product
 * with images reports `warnings: ["IMAGES_NOT_COPIED"]`. Bulk selling
 * (soldInBulk / presentations) is not part of CreateProductDto either:
 * `BULK_SELLING_NOT_COPIED`.
 */
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ProductsService } from '../../products/products.service';
import type { CreateProductDto } from '../../products/dto/create-product.dto';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import { BranchAuthority } from '../branch-authority';
import {
  assertCopyTargets,
  buildCopyPayload,
  classifyCopyError,
  resolveBodyVariantIds,
  type CopyPayload,
} from './linked-copy-payload';
import {
  AlreadyLinkedError,
  ProductLinkCopyStore,
} from './product-link-copy.store';
import type {
  CopyOutcome,
  CopyResult,
  CopyTarget,
  CopyWarning,
  SourceSnapshot,
} from './linked-copy.types';

export interface CopyInput {
  actorId: string;
  sourceTenantId: string;
  sourceProductId: string;
  targets: CopyTarget[];
  /** POST /products body `variants` (alsoCreateIn `ref.index`). */
  bodyVariants?: CreateProductDto['variants'];
}

export interface CopyItem {
  sourceProductId: string;
  targets: CopyTarget[];
}

export interface CopyItemResult extends CopyOutcome {
  sourceProductId: string;
  error?: 'NOT_FOUND';
}

type SkippedResult = Extract<CopyResult, { status: 'SKIPPED' }>;
type SkipFn = (
  reason: SkippedResult['reason'],
  extra?: Partial<SkippedResult>,
  groupId?: string | null,
  fields?: string[],
) => Promise<CopyResult>;

const isLinkUniqueViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002' &&
  /ProductLinkMember|ProductVariantLink|product_link_members|product_variant_links/.test(
    JSON.stringify(error.meta ?? {}),
  );

@Injectable()
export class ProductLinkCopies {
  private readonly logger = new Logger(ProductLinkCopies.name);

  constructor(
    private readonly store: ProductLinkCopyStore,
    private readonly authority: BranchAuthority,
    private readonly runner: TenantRunnerService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly products: ProductsService,
  ) {}

  /** Request-level 400s (doc 75 §10); call before writing anything. */
  assertTargets(sourceTenantId: string, targets: readonly CopyTarget[]): void {
    assertCopyTargets(sourceTenantId, targets);
  }

  /**
   * Copies one product of `sourceTenantId` to every target, in order.
   * Returns null when the product is not in `sourceTenantId`. The targets
   * must have passed `assertTargets`.
   */
  async copy(input: CopyInput): Promise<CopyOutcome | null> {
    const source = await this.store.loadSource(
      input.sourceTenantId,
      input.sourceProductId,
    );
    if (!source) return null;
    const bodyIds = input.bodyVariants
      ? resolveBodyVariantIds(source, input.bodyVariants)
      : undefined;
    const results: CopyResult[] = [];
    for (const target of input.targets) {
      results.push(await this.copyOne(input.actorId, source, target, bodyIds));
    }
    const group = await this.store.findGroup(source.tenantId, source.id);
    return { groupId: group?.groupId ?? null, results };
  }

  /** POST /product-links/copies — every target validated before any copy. */
  async copyItems(
    actorId: string,
    sourceTenantId: string,
    items: readonly CopyItem[],
  ): Promise<{ items: CopyItemResult[] }> {
    items.forEach((item) => this.assertTargets(sourceTenantId, item.targets));
    const out: CopyItemResult[] = [];
    for (const item of items) {
      const outcome = await this.copy({
        actorId,
        sourceTenantId,
        sourceProductId: item.sourceProductId,
        targets: item.targets,
      });
      out.push(
        outcome
          ? { sourceProductId: item.sourceProductId, ...outcome }
          : {
              sourceProductId: item.sourceProductId,
              groupId: null,
              results: [],
              error: 'NOT_FOUND',
            },
      );
    }
    return { items: out };
  }

  private async copyOne(
    actorId: string,
    source: SourceSnapshot,
    target: CopyTarget,
    bodyIds: ReadonlyArray<string | undefined> | undefined,
  ): Promise<CopyResult> {
    const tenantId = target.tenantId;
    const skip: SkipFn = async (
      reason,
      extra = {},
      groupId = null,
      fields = [],
    ) => {
      await this.audit(
        actorId,
        source,
        tenantId,
        groupId,
        fields,
        'SKIPPED',
        reason,
      );
      return { tenantId, status: 'SKIPPED', reason, ...extra };
    };

    const access = await this.authority.accessIn(actorId, tenantId);
    if (access.kind !== 'OK') return skip(access.kind);
    // POST /products requires exactly create:Product (products.controller.ts).
    if (!access.ability.can('create', 'Product')) return skip('NO_PERMISSION');

    const group = await this.store.findGroup(source.tenantId, source.id);
    const there = group?.members.find((m) => m.tenantId === tenantId);
    if (there) {
      return skip(
        'ALREADY_LINKED',
        { productId: there.productId },
        group!.groupId,
      );
    }

    let payload: CopyPayload;
    try {
      payload = buildCopyPayload(source, target, bodyIds);
    } catch (error) {
      const kind = classifyCopyError(error);
      if (kind.kind === 'VALIDATION') {
        return skip(
          'VALIDATION',
          { code: kind.code, message: kind.message },
          group?.groupId ?? null,
        );
      }
      throw error;
    }

    // 4a. The copy: exactly POST /products in the target (its own
    //     transaction; the response is built after the commit).
    let productId: string;
    try {
      productId = await this.runner.runAsUser(tenantId, actorId, async () => {
        const created = (await this.products.create(payload.dto)) as {
          id: string;
        };
        return created.id;
      });
    } catch (error) {
      return this.onCopyError(error, actorId, source, tenantId, payload, skip);
    }

    // 4b. Variant prices, link rows and the CREATED audit row: one more
    //     transaction of the target. If it fails, the copy just created is
    //     removed (normal delete path) so nothing is left unlinked and a
    //     retry starts clean.
    try {
      await this.runner.runAsUser(tenantId, actorId, () =>
        this.tenantPrisma.runInTransaction(() =>
          this.store.finishCopyInTx({
            actorId,
            source,
            targetTenantId: tenantId,
            targetProductId: productId,
            variants: payload.variants,
            fields: payload.fields,
          }),
        ),
      );
    } catch (error) {
      await this.discardCopy(source, tenantId, actorId, productId);
      return this.onLinkError(error, actorId, source, tenantId, payload, skip);
    }

    const warnings: CopyWarning[] = [];
    if (source.imageCount > 0) warnings.push('IMAGES_NOT_COPIED');
    if (source.soldInBulk) warnings.push('BULK_SELLING_NOT_COPIED');
    return {
      tenantId,
      status: 'CREATED',
      productId,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  /** Removes an unlinked copy as the person, in the target; never throws. */
  private async discardCopy(
    source: SourceSnapshot,
    tenantId: string,
    actorId: string,
    productId: string,
  ): Promise<void> {
    try {
      await this.runner.runAsUser(tenantId, actorId, () =>
        this.products.remove(productId),
      );
    } catch (error) {
      this.logger.error(
        `Could not remove the unlinked copy ${productId} of product ${source.id} in ${tenantId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private async onLinkError(
    error: unknown,
    actorId: string,
    source: SourceSnapshot,
    tenantId: string,
    payload: CopyPayload,
    skip: SkipFn,
  ): Promise<CopyResult> {
    const group = await this.store.findGroup(source.tenantId, source.id);
    if (error instanceof AlreadyLinkedError) {
      return skip(
        'ALREADY_LINKED',
        { productId: error.productId },
        group?.groupId ?? null,
      );
    }
    const there = group?.members.find((m) => m.tenantId === tenantId);
    if (isLinkUniqueViolation(error) && there) {
      return skip(
        'ALREADY_LINKED',
        { productId: there.productId },
        group!.groupId,
      );
    }
    return this.fail(
      error,
      actorId,
      source,
      tenantId,
      group?.groupId ?? null,
      payload.fields,
    );
  }

  /** What ProductsService.create threw in the target (doc 75 §4.3). */
  private async onCopyError(
    error: unknown,
    actorId: string,
    source: SourceSnapshot,
    tenantId: string,
    payload: CopyPayload,
    skip: SkipFn,
  ): Promise<CopyResult> {
    const kind = classifyCopyError(error);
    const groupId =
      (await this.store.findGroup(source.tenantId, source.id))?.groupId ?? null;
    if (kind.kind === 'SKU_TAKEN') {
      const sku = kind.sku ?? (payload.dto.sku || null);
      return skip(
        'SKU_TAKEN',
        {
          conflictProductId: sku
            ? await this.store.findSkuOwner(tenantId, sku)
            : null,
        },
        groupId,
        payload.fields,
      );
    }
    if (kind.kind === 'BARCODE_TAKEN') {
      const barcode = kind.barcode ?? (payload.dto.barcode || null);
      return skip(
        'BARCODE_TAKEN',
        {
          conflictProductId: barcode
            ? await this.store.findBarcodeOwner(tenantId, barcode)
            : null,
        },
        groupId,
        payload.fields,
      );
    }
    if (kind.kind === 'VALIDATION') {
      return skip(
        'VALIDATION',
        { code: kind.code, message: kind.message },
        groupId,
        payload.fields,
      );
    }
    return this.fail(error, actorId, source, tenantId, groupId, payload.fields);
  }

  /** FAILED UNEXPECTED: logged and audited; retryable. */
  private async fail(
    error: unknown,
    actorId: string,
    source: SourceSnapshot,
    tenantId: string,
    groupId: string | null,
    fields: string[],
  ): Promise<CopyResult> {
    this.logger.error(
      `Copy of product ${source.id} (${source.tenantId}) to ${tenantId} failed`,
      error instanceof Error ? error.stack : String(error),
    );
    await this.audit(
      actorId,
      source,
      tenantId,
      groupId,
      fields,
      'FAILED',
      'UNEXPECTED',
    );
    return { tenantId, status: 'FAILED', reason: 'UNEXPECTED' };
  }

  /** One audit row per target (doc 75 §8); never changes the result. */
  private async audit(
    actorId: string,
    source: SourceSnapshot,
    targetTenantId: string,
    groupId: string | null,
    fields: string[],
    status: 'SKIPPED' | 'FAILED',
    reason: string,
  ): Promise<void> {
    try {
      await this.store.recordEvent({
        groupId,
        actorId,
        sourceTenantId: source.tenantId,
        targetTenantId,
        fields,
        status,
        reason,
      });
    } catch (error) {
      this.logger.error(
        `Could not audit the copy of product ${source.id} to ${targetTenantId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
