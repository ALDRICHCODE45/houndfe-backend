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
 *      transaction of that branch, same person, completes the copy (T3b):
 *        a. bulk source: ProductBulkService.convert (POST /products/:id/bulk;
 *           the copy has no quantities yet, so nothing is rescaled);
 *        b. ProductLinkCopyStore.finishCopyInTx: variant prices, per-variant
 *           catalog fields, packaging, bulk base-unit values, the link rows
 *           and the CREATED audit row;
 *        c. bulk source: the initial stock in base units
 *           (ProductStockJournal.recordInitial, INITIAL like a create) and
 *           every active presentation (BulkPresentationsService.create, its
 *           SKU / barcode checks included).
 *      If it fails (a concurrent copy won the branch, a presentation code is
 *      taken there, or anything else) the copy is removed through
 *      ProductsService.remove, so no unlinked duplicate stays and a retry
 *      starts clean.
 *   5. Images (after the link committed): each stored image is copied in
 *      storage as a NEW file of the copy (FilesService.copyAndRegister) and
 *      its row written with the same order and main flags; an image by
 *      external URL keeps its URL. If any of it fails the copy is kept
 *      without images (files already copied are deleted) and reports
 *      `warnings: ["IMAGES_NOT_COPIED"]`.
 *   6. Errors → SKU_TAKEN / BARCODE_TAKEN (with the product holding the code
 *      there), VALIDATION (code, message), or FAILED UNEXPECTED (logged).
 *
 * T7 (S9) — the source cost (product and variants) is copied only when the
 * person has `read:ProductCost` in the SESSION branch; otherwise the copy is
 * created without it (costs sent in CUSTOM overrides are kept) and reports
 * `warnings: ["COST_NOT_COPIED"]` when the source had one.
 *
 * Ids of the target are shown only to whoever may read them there: the
 * ALREADY_LINKED `productId` and the SKU_TAKEN / BARCODE_TAKEN
 * `conflictProductId` are null without `read:Product` in that branch
 * (creating there does not grant reading it). And a `groupId` is reported
 * only for a real group (more than one member), the same rule as /linked
 * and linkedBranchCount; a group left with the source alone is null.
 */
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ProductsService } from '../../products/products.service';
import type { CreateProductDto } from '../../products/dto/create-product.dto';
import { ProductBulkService } from '../../products/bulk/product-bulk.service';
import { BulkPresentationsService } from '../../products/bulk/bulk-presentations.service';
import { ProductStockJournal } from '../../products/infrastructure/product-stock-journal';
import type { StockChange } from '../../inventory/domain/stock-journal.types';
import { FilesService } from '../../files/files.service';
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
  type CopyImageRow,
  type FinishCopyResult,
} from './product-link-copy.store';
import type {
  CopyOutcome,
  CopyResult,
  CopyTarget,
  CopyWarning,
  SourceGroup,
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

/**
 * move-sale / T2 (doc 79 §3, §4; S5) — why a copy requested by a sale move
 * cannot be made (the move answers 400 RESOLUTION_INVALID with it).
 */
export class MoveCopyRefusedError extends Error {
  constructor(
    readonly reason:
      | 'NOT_FOUND'
      | 'NOT_A_MEMBER'
      | 'TENANT_INACTIVE'
      | 'NO_PERMISSION'
      | 'ALREADY_LINKED'
      | 'NOT_SUPPORTED'
      | 'VALIDATION',
    message: string,
  ) {
    super(message);
    this.name = 'MoveCopyRefusedError';
  }
}

export interface MoveCopyResult {
  productId: string;
  /** Source variant → created target variant. */
  variants: Array<{ sourceVariantId: string; targetVariantId: string }>;
  /** The source had images; a move copy is created without them. */
  imagesNotCopied: boolean;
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
  /** T12 — the product of that branch for the audit row (ALREADY_LINKED). */
  targetProductId?: string | null,
) => Promise<CopyResult>;

/** A group with the source alone is not a link (doc 75 §1). */
const linkedGroupId = (group: SourceGroup | null): string | null =>
  group && group.members.length > 1 ? group.groupId : null;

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
    private readonly bulk: ProductBulkService,
    private readonly presentations: BulkPresentationsService,
    private readonly journal: ProductStockJournal,
    private readonly files: FilesService,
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
    // T7 (S9) — a cost moves only with read:ProductCost in the SESSION branch.
    const copyCost = (
      await this.authority.abilityIn(input.actorId, input.sourceTenantId)
    ).can('read', 'ProductCost');
    const results: CopyResult[] = [];
    for (const target of input.targets) {
      results.push(
        await this.copyOne(input.actorId, source, target, bodyIds, copyCost),
      );
    }
    const group = await this.store.findGroup(source.tenantId, source.id);
    return { groupId: linkedGroupId(group), results };
  }

  /**
   * move-sale / T2 (doc 79 §3, §4; S5) — the COPY resolution of a sale move:
   * a linked copy of `sourceProductId` in `targetTenantId`, WITHOUT stock
   * (mode SAME, initial stock 0), inside the CALLER'S transaction (the move's
   * single all-or-nothing transaction) with the CLS tenant already set to
   * the target (the move's tenant scope). Same use cases as «Copiar a»:
   * ProductsService.create (joins the ambient transaction) and
   * ProductLinkCopyStore.finishCopyInTx (link rows + CREATED audit row), so
   * a later failure of the move rolls the copy back with everything else.
   * Images are NOT copied (a storage side effect cannot roll back):
   * `imagesNotCopied`. Bulk and lot-tracked sources never reach here (the
   * move blocks HAS_BULK / HAS_LOTS) and are refused. Permission: like the
   * copy route, `create:Product` in the target; cost only with
   * `read:ProductCost` in the origin. Any refusal throws
   * MoveCopyRefusedError and writes nothing.
   */
  async copyForMove(input: {
    actorId: string;
    sourceTenantId: string;
    sourceProductId: string;
    targetTenantId: string;
  }): Promise<MoveCopyResult> {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error('copyForMove must run inside the move transaction');
    }
    if (this.tenantPrisma.getTenantId() !== input.targetTenantId) {
      throw new Error('copyForMove must run in the target tenant scope');
    }
    const access = await this.authority.accessIn(
      input.actorId,
      input.targetTenantId,
    );
    if (access.kind !== 'OK') {
      throw new MoveCopyRefusedError(
        access.kind,
        'Not an active member of the target branch',
      );
    }
    if (!access.ability.can('create', 'Product')) {
      throw new MoveCopyRefusedError(
        'NO_PERMISSION',
        'Creating products in the target branch is not allowed',
      );
    }
    const source = await this.store.loadSource(
      input.sourceTenantId,
      input.sourceProductId,
    );
    if (!source) {
      throw new MoveCopyRefusedError('NOT_FOUND', 'Product not found');
    }
    if (source.soldInBulk || source.useLotsAndExpirations) {
      throw new MoveCopyRefusedError(
        'NOT_SUPPORTED',
        'A bulk or lot-tracked product cannot be copied by a sale move',
      );
    }
    const group = await this.store.findGroup(source.tenantId, source.id);
    if (group?.members.some((m) => m.tenantId === input.targetTenantId)) {
      throw new MoveCopyRefusedError(
        'ALREADY_LINKED',
        'The product is already linked in the target branch',
      );
    }
    const copyCost = (
      await this.authority.abilityIn(input.actorId, input.sourceTenantId)
    ).can('read', 'ProductCost');
    let payload: CopyPayload;
    try {
      payload = buildCopyPayload(
        source,
        { tenantId: input.targetTenantId, mode: 'SAME', initialStock: 0 },
        undefined,
        { copyCost },
      );
    } catch (error) {
      const kind = classifyCopyError(error);
      if (kind.kind === 'VALIDATION') {
        throw new MoveCopyRefusedError('VALIDATION', kind.message);
      }
      throw error;
    }
    const created = (await this.products.create(payload.dto)) as {
      id: string;
    };
    const done = await this.store.finishCopyInTx({
      actorId: input.actorId,
      source,
      targetTenantId: input.targetTenantId,
      targetProductId: created.id,
      variants: payload.variants,
      fields: payload.fields,
      warnings: [
        ...(payload.costNotCopied ? ['COST_NOT_COPIED'] : []),
        ...(source.images.length ? ['IMAGES_NOT_COPIED'] : []),
      ],
      bulk: null,
    });
    return {
      productId: created.id,
      variants: done.variants,
      imagesNotCopied: source.images.length > 0,
    };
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
    copyCost: boolean,
  ): Promise<CopyResult> {
    const tenantId = target.tenantId;
    const skip: SkipFn = async (
      reason,
      extra = {},
      groupId = null,
      fields = [],
      targetProductId = null,
    ) => {
      await this.audit(actorId, source, tenantId, groupId, fields, {
        status: 'SKIPPED',
        reason,
        code: extra.code ?? null,
        targetProductId,
      });
      return { tenantId, status: 'SKIPPED', reason, ...extra };
    };

    const access = await this.authority.accessIn(actorId, tenantId);
    if (access.kind !== 'OK') return skip(access.kind);
    // POST /products requires exactly create:Product (products.controller.ts).
    if (!access.ability.can('create', 'Product')) return skip('NO_PERMISSION');
    // Ids of that branch only for whoever may read products there (S9).
    const canRead = access.ability.can('read', 'Product');

    const group = await this.store.findGroup(source.tenantId, source.id);
    const there = group?.members.find((m) => m.tenantId === tenantId);
    if (there) {
      return skip(
        'ALREADY_LINKED',
        { productId: canRead ? there.productId : null },
        linkedGroupId(group),
        [],
        there.productId,
      );
    }

    let payload: CopyPayload;
    try {
      payload = buildCopyPayload(source, target, bodyIds, { copyCost });
    } catch (error) {
      const kind = classifyCopyError(error);
      if (kind.kind === 'VALIDATION') {
        return skip(
          'VALIDATION',
          { code: kind.code, message: kind.message },
          linkedGroupId(group),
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
      return this.onCopyError(
        error,
        actorId,
        source,
        tenantId,
        payload,
        skip,
        canRead,
      );
    }

    // 4b. Bulk conversion, variant prices and fields, packaging, link rows,
    //     the CREATED audit row, bulk stock and presentations: one more
    //     transaction of the target. If it fails, the copy just created is
    //     removed (normal delete path) so nothing is left unlinked and a
    //     retry starts clean.
    let finished: FinishCopyResult;
    try {
      finished = await this.runner.runAsUser(tenantId, actorId, () =>
        this.tenantPrisma.runInTransaction(async () => {
          if (source.soldInBulk) {
            await this.bulk.convert(productId, { soldInBulk: true });
          }
          const done = await this.store.finishCopyInTx({
            actorId,
            source,
            targetTenantId: tenantId,
            targetProductId: productId,
            variants: payload.variants,
            fields: payload.fields,
            warnings: payload.costNotCopied ? ['COST_NOT_COPIED'] : [],
            bulk: payload.bulk,
          });
          if (payload.bulk) {
            await this.completeBulk(source, productId, payload, done);
          }
          return done;
        }),
      );
    } catch (error) {
      await this.discardCopy(source, tenantId, actorId, productId);
      return this.onLinkError(
        error,
        actorId,
        source,
        tenantId,
        payload,
        skip,
        canRead,
      );
    }

    // 5. Images: never fail the copy (doc 75 §4.1).
    const warnings: CopyWarning[] = [];
    if (payload.costNotCopied) warnings.push('COST_NOT_COPIED');
    if (
      payload.copySourceImages &&
      source.images.length &&
      !(await this.copyImages(source, tenantId, actorId, productId, finished))
    ) {
      warnings.push('IMAGES_NOT_COPIED');
      await this.auditWarning(finished.eventId, 'IMAGES_NOT_COPIED');
    }
    return {
      tenantId,
      status: 'CREATED',
      productId,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  /**
   * Bulk source, inside the target transaction after the conversion: the
   * initial stock in base units (INITIAL, actor = the person, like a create)
   * and every active presentation, through the same service as
   * POST /products/:id/presentations (variant mapped to the copy's).
   */
  private async completeBulk(
    source: SourceSnapshot,
    productId: string,
    payload: CopyPayload,
    done: FinishCopyResult,
  ): Promise<void> {
    const bulk = payload.bulk!;
    const variantOf = new Map(
      done.variants.map((v) => [v.sourceVariantId, v.targetVariantId]),
    );
    const changes: StockChange[] = [];
    if (bulk.initialStock > 0) {
      changes.push({
        bucket: { kind: 'PRODUCT_UNTRACKED', productId },
        delta: bulk.initialStock,
      });
    }
    for (const plan of payload.variants) {
      const variantId = variantOf.get(plan.source.id);
      if (variantId && plan.initialStock > 0) {
        changes.push({
          bucket: { kind: 'VARIANT', productId, variantId },
          delta: plan.initialStock,
        });
      }
    }
    const lotOf = new Map(done.lots.map((l) => [l.lotNumber, l.id]));
    for (const lot of bulk.lots) {
      const lotId = lotOf.get(lot.lotNumber);
      if (lotId) {
        changes.push({
          bucket: { kind: 'LOT', productId, lotId },
          delta: lot.quantity,
        });
      }
    }
    if (changes.length) await this.journal.recordInitial(productId, changes);

    for (const p of source.presentations) {
      await this.presentations.create(productId, {
        name: p.name,
        baseQuantity: p.baseQuantity,
        fixedPriceCents: p.fixedPriceCents,
        sku: p.sku,
        barcode: p.barcode,
        position: p.position,
        ...(p.variantId ? { variantId: variantOf.get(p.variantId) } : {}),
      });
    }
  }

  /**
   * Copies the source images to the copy, in the target as the person. All
   * or nothing: on any failure the files already copied are deleted, nothing
   * is written and false is returned (the caller warns IMAGES_NOT_COPIED).
   */
  private async copyImages(
    source: SourceSnapshot,
    tenantId: string,
    actorId: string,
    productId: string,
    done: FinishCopyResult,
  ): Promise<boolean> {
    const variantOf = new Map(
      done.variants.map((v) => [v.sourceVariantId, v.targetVariantId]),
    );
    const copied: string[] = [];
    try {
      await this.runner.runAsUser(tenantId, actorId, async () => {
        const rows: CopyImageRow[] = [];
        for (const image of source.images) {
          let variantId: string | null = null;
          if (image.variantId) {
            variantId = variantOf.get(image.variantId) ?? null;
            if (!variantId) {
              throw new Error(
                `Variant ${image.variantId} of an image has no copy`,
              );
            }
          }
          let fileId: string | null = null;
          let url = image.url;
          if (image.file) {
            const file = await this.files.copyAndRegister({
              sourceStorageKey: image.file.storageKey,
              mimeType: image.file.mimeType,
              sizeBytes: image.file.sizeBytes,
              ownerType: variantId ? 'ProductVariant' : 'Product',
              ownerId: variantId ?? productId,
              uploadedBy: actorId,
            });
            copied.push(file.id);
            fileId = file.id;
            url = file.url;
          }
          rows.push({
            variantId,
            fileId,
            url,
            isMain: image.isMain,
            sortOrder: image.sortOrder,
          });
        }
        await this.store.createImages(tenantId, productId, rows);
      });
      return true;
    } catch (error) {
      this.logger.error(
        `Images of product ${source.id} not copied to ${productId} in ${tenantId}`,
        error instanceof Error ? error.stack : String(error),
      );
      if (copied.length) {
        await this.runner
          .runAsUser(tenantId, actorId, async () => {
            for (const id of copied) {
              try {
                await this.files.delete(id);
              } catch (cleanup) {
                this.logger.error(
                  `Could not delete the copied file ${id} in ${tenantId}`,
                  cleanup instanceof Error ? cleanup.stack : String(cleanup),
                );
              }
            }
          })
          .catch(() => undefined);
      }
      return false;
    }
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
    canRead: boolean,
  ): Promise<CopyResult> {
    const group = await this.store.findGroup(source.tenantId, source.id);
    if (error instanceof AlreadyLinkedError) {
      return skip(
        'ALREADY_LINKED',
        { productId: canRead ? error.productId : null },
        linkedGroupId(group),
        [],
        error.productId,
      );
    }
    const there = group?.members.find((m) => m.tenantId === tenantId);
    if (isLinkUniqueViolation(error) && there) {
      return skip(
        'ALREADY_LINKED',
        { productId: canRead ? there.productId : null },
        linkedGroupId(group),
        [],
        there.productId,
      );
    }
    // The bulk conversion / presentations answer like their own routes.
    return this.onCopyError(
      error,
      actorId,
      source,
      tenantId,
      payload,
      skip,
      canRead,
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
    canRead: boolean,
  ): Promise<CopyResult> {
    const kind = classifyCopyError(error);
    const groupId = linkedGroupId(
      await this.store.findGroup(source.tenantId, source.id),
    );
    if (kind.kind === 'SKU_TAKEN') {
      const sku = kind.sku ?? (payload.dto.sku || null);
      return skip(
        'SKU_TAKEN',
        {
          conflictProductId:
            canRead && sku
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
          conflictProductId: !canRead
            ? null
            : kind.ownerProductId !== undefined
              ? kind.ownerProductId
              : barcode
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
    await this.audit(actorId, source, tenantId, groupId, fields, {
      status: 'FAILED',
      reason: 'UNEXPECTED',
      code: null,
      targetProductId: null,
    });
    return { tenantId, status: 'FAILED', reason: 'UNEXPECTED' };
  }

  /**
   * T12 — a warning learnt after the CREATED row committed; best effort,
   * never changes the result.
   */
  private async auditWarning(eventId: string, warning: string): Promise<void> {
    try {
      await this.store.appendEventWarning(eventId, warning);
    } catch (error) {
      this.logger.error(
        `Could not record ${warning} on copy event ${eventId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /** One audit row per target (doc 75 §8); never changes the result. */
  private async audit(
    actorId: string,
    source: SourceSnapshot,
    targetTenantId: string,
    groupId: string | null,
    fields: string[],
    outcome: {
      status: 'SKIPPED' | 'FAILED';
      reason: string;
      code: string | null;
      targetProductId: string | null;
    },
  ): Promise<void> {
    try {
      await this.store.recordEvent({
        groupId,
        actorId,
        sourceTenantId: source.tenantId,
        targetTenantId,
        sourceProductId: source.id,
        targetProductId: outcome.targetProductId,
        fields,
        warnings: [],
        status: outcome.status,
        reason: outcome.reason,
        code: outcome.code,
      });
    } catch (error) {
      this.logger.error(
        `Could not audit the copy of product ${source.id} to ${targetTenantId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
