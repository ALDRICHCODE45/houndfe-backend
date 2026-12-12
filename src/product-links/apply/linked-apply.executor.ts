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
 *   5. `custom` ops (T6), in the order given.
 *
 * Each of those service methods opens its work with
 * `TenantPrismaService.runInTransaction`, which JOINS an ambient transaction,
 * so all of them commit or roll back together with the caller's: a failing
 * key leaves nothing written in that branch (all-or-nothing). Refuses to run
 * without that transaction.
 */
import { Injectable } from '@nestjs/common';
import { ProductsService } from '../../products/products.service';
import type { UpdateProductDto } from '../../products/dto/update-product.dto';
import type { UpdatePriceListDto } from '../../products/dto/price-list.dto';
import type { UpdateVariantDto } from '../../products/dto/variant.dto';
import type { UpsertVariantPriceDto } from '../../products/dto/variant-price.dto';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { LinkedWriteOp } from './linked-change.types';

type Op<K extends LinkedWriteOp['op']> = Extract<LinkedWriteOp, { op: K }>;

@Injectable()
export class LinkedApplyExecutor {
  constructor(
    private readonly products: ProductsService,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  async run(productId: string, ops: readonly LinkedWriteOp[]): Promise<void> {
    if (!ops.length) return;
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

    for (const o of of('custom')) await o.run(productId);
  }
}
