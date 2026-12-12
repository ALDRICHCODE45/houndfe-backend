/**
 * linked-products / T5 (S12, doc 75 §5.3) — runs the writes of ONE target
 * branch through the same ProductsService use cases as the edit routes there
 * (every validation, SKU / barcode check, lock and stock-alert re-arm
 * included), in the caller's open transaction of that branch:
 *
 *   1. one `update` (PATCH /products/:id) with every product field merged;
 *   2. `updatePriceList` per price list;
 *   3. one `updateVariant` per variant with its fields merged;
 *   4. variant price upserts / removals;
 *   5. T6: `removeVariant` (DELETE …/variants/:id), `addVariant` (POST
 *      …/variants + prices, catalog fields, packaging and the variant link),
 *      `replaceImages` (LinkedApplyImages.replaceInTx), `archiveProduct` /
 *      `restoreProduct` (POST …/archive | restore);
 *   6. `custom` ops, in the order given.
 *
 * Each of those service methods opens its work with
 * `TenantPrismaService.runInTransaction`, which JOINS an ambient transaction,
 * so all of them commit or roll back together with the caller's: a failing
 * key leaves nothing written in that branch (all-or-nothing). Refuses to run
 * without that transaction.
 */
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ProductsService } from '../../products/products.service';
import type { UpdateProductDto } from '../../products/dto/update-product.dto';
import type { UpdatePriceListDto } from '../../products/dto/price-list.dto';
import type {
  CreateVariantDto,
  UpdateVariantDto,
} from '../../products/dto/variant.dto';
import type { UpsertVariantPriceDto } from '../../products/dto/variant-price.dto';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { LinkedApplyImages } from './linked-apply-images';
import { LinkedApplyStore } from './linked-apply.store';
import type { LinkedRunResult, LinkedWriteOp } from './linked-change.types';

type Op<K extends LinkedWriteOp['op']> = Extract<LinkedWriteOp, { op: K }>;

@Injectable()
export class LinkedApplyExecutor {
  constructor(
    private readonly products: ProductsService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly store: LinkedApplyStore,
    private readonly images: LinkedApplyImages,
  ) {}

  async run(
    productId: string,
    ops: readonly LinkedWriteOp[],
  ): Promise<LinkedRunResult> {
    const result: LinkedRunResult = { obsoleteFileIds: [], usedFileIds: [] };
    if (!ops.length) return result;
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error(
        'linked apply writes must run inside the target transaction',
      );
    }
    const of = <K extends LinkedWriteOp['op']>(kind: K) =>
      ops.filter((o): o is Op<K> => o.op === kind);

    const product = of('updateProduct').reduce<Record<string, unknown>>(
      (dto, o) => ({ ...dto, ...o.dto }),
      {},
    );
    if (Object.keys(product).length) {
      await this.products.update(productId, product as UpdateProductDto);
    }

    for (const o of of('updatePriceList')) {
      await this.products.updatePriceList(
        productId,
        o.priceListRowId,
        o.dto as UpdatePriceListDto,
      );
    }

    const variants = new Map<string, Record<string, unknown>>();
    for (const o of of('updateVariant')) {
      variants.set(o.variantId, {
        ...(variants.get(o.variantId) ?? {}),
        ...o.dto,
      });
    }
    for (const [variantId, dto] of variants) {
      await this.products.updateVariant(
        productId,
        variantId,
        dto as UpdateVariantDto,
      );
    }

    for (const o of ops) {
      if (o.op === 'upsertVariantPrice') {
        await this.products.upsertVariantPrice(
          productId,
          o.variantId,
          o.priceListRowId,
          o.dto as UpsertVariantPriceDto,
        );
      } else if (o.op === 'removeVariantPrice') {
        await this.products.removeVariantPrice(
          productId,
          o.variantId,
          o.priceListRowId,
        );
      }
    }

    // T6 — structural ops: removals first, then additions (so images can
    // land on a variant added in the same apply), then the archive state.
    for (const o of of('removeVariant')) {
      await this.products.removeVariant(productId, o.variantId);
    }
    for (const o of of('addVariant')) {
      if ((await this.addVariant(productId, o)) === 'COST_NOT_COPIED') {
        result.warnings = ['COST_NOT_COPIED'];
      }
    }
    for (const o of of('replaceImages')) {
      const r = await this.images.replaceInTx(o.groupId, productId, o.rows);
      result.obsoleteFileIds.push(...r.obsoleteFileIds);
      result.usedFileIds.push(...r.usedFileIds);
    }
    for (const o of of('archiveProduct')) {
      await this.products.archive(productId, o.actorId);
    }
    if (of('restoreProduct').length) await this.products.restore(productId);

    for (const o of of('custom')) await o.run(productId);
    return result;
  }

  /**
   * T6 `addVariant`: the source variant re-created in the target through
   * POST /products/:id/variants (axis values by axis NAME, or its name;
   * sku, barcode, minimum, cost; never `quantity`: stock 0, and that route's
   * axis / SKU / barcode / combination checks apply), then what that route
   * cannot carry, through the same paths as editing it there: its prices
   * per list of the product there (PUT …/prices/:id; lists the product has
   * not there are skipped, prices left at the route's 0 when the source's is
   * 0 without tiers), its catalog fields (PATCH …/variants/:id) and its
   * packaging (as PUT …/variants/:id/packaging writes it). Finally the
   * variant link: the source variant's key in the group, or a new key with
   * the source row too (`tenantId` of each row from its variant row). A
   * per-source-variant advisory lock serializes two applies creating the
   * key; a key already linked there writes nothing. T11: the caller
   * (LinkedChangesApply.applyInTx) holds the target's link locks and has
   * re-checked that `productId` is still the group's member of this branch,
   * so the variant link rows are never written for a non-member.
   *
   * T7 (S9) — without `copyCost` (no `read:ProductCost` in the session
   * branch) the variant is created WITHOUT the source cost: copying a cost
   * the person cannot read to a branch where they can would reveal it.
   * Answers 'COST_NOT_COPIED' when the source had one (non-zero).
   */
  private async addVariant(
    productId: string,
    o: Op<'addVariant'>,
  ): Promise<'COST_NOT_COPIED' | null> {
    const source = await this.store.loadSourceVariant(
      o.sourceTenantId,
      o.sourceProductId,
      o.sourceVariantId,
    );
    if (!source) {
      throw new InvalidArgumentError(
        `addVariant:${o.sourceVariantId}: the variant no longer exists in the current branch`,
      );
    }
    const tenantId = this.tenantPrisma.getTenantId();
    await this.store.lockVariantLinkInTx(o.groupId, source.id);
    const key = await this.store.variantLinkKeyInTx(
      o.groupId,
      source.tenantId,
      source.id,
    );
    if (key && (await this.store.linkedVariantInTx(o.groupId, tenantId, key)))
      return null;

    const dto: CreateVariantDto = source.options.length
      ? { options: source.options }
      : {
          name: source.name,
          ...(source.option !== null ? { option: source.option } : {}),
          ...(source.value !== null ? { value: source.value } : {}),
        };
    if (source.sku !== null) dto.sku = source.sku;
    if (source.barcode !== null) dto.barcode = source.barcode;
    dto.minQuantity = source.minQuantity;
    const hasCost =
      source.purchaseNetCostCents !== null && source.purchaseNetCostCents !== 0;
    if (o.copyCost && source.purchaseNetCostCents !== null)
      dto.purchaseNetCostCents = source.purchaseNetCostCents;
    const created = (await this.products.addVariant(productId, dto)) as {
      id: string;
      tenantId: string;
    };

    const rows = await this.store.priceListRowsInTx(tenantId, productId);
    for (const price of source.prices) {
      const row = rows[price.globalPriceListId];
      if (!row || (price.priceCents === 0 && !price.tiers.length)) continue;
      await this.products.upsertVariantPrice(productId, created.id, row, {
        priceCents: price.priceCents,
        tierPrices: price.tiers.map(({ minQuantity, priceCents }) => ({
          minQuantity,
          priceCents,
        })),
      } as UpsertVariantPriceDto);
    }

    const catalog: Record<string, unknown> = {};
    if (source.catalogPublishMode !== 'INHERIT')
      catalog.catalogPublishMode = source.catalogPublishMode;
    if (source.onlineStockPresentation !== null) {
      catalog.onlineStockPresentation = source.onlineStockPresentation;
      catalog.onlineStockPresentationCustomQty =
        source.onlineStockPresentationCustomQty;
    }
    if (Object.keys(catalog).length) {
      await this.products.updateVariant(
        productId,
        created.id,
        catalog as UpdateVariantDto,
      );
    }
    if (source.packaging) {
      await this.store.createVariantPackagingInTx(
        tenantId,
        created.id,
        source.packaging,
      );
    }

    await this.store.linkVariantsInTx(o.groupId, key ?? randomUUID(), [
      ...(key ? [] : [{ tenantId: source.tenantId, variantId: source.id }]),
      { tenantId: created.tenantId, variantId: created.id },
    ]);
    return !o.copyCost && hasCost ? 'COST_NOT_COPIED' : null;
  }
}
