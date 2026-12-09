/**
 * branch-transfers / T2 (S3) — which DESTINATION product / variant receives a
 * transfer line. Reads the active (destination) tenant only, always with an
 * explicit `tenantId`, from the line snapshot frozen at send.
 *
 * Order: saved link → barcode (with its UPC-A ↔ EAN-13 twin) → SKU (case
 * insensitive) → none (copy). A candidate is valid only when it is a stocked,
 * non-archived PRODUCT of the destination and its shape fits: a product with
 * variants needs one of its variants; a product without variants takes the
 * units itself. For a variant line the variant is matched by its own code;
 * when the product matched by ITS code is another one, the variant is looked
 * up in that product by combination (axis values, accent / case folded) or
 * by name.
 *
 * Links (`branch_transfer_product_links`, tenant-scoped on the destination)
 * are written for every received line: the exact source variant key plus, for
 * a product with variants, the product-level key, so a sibling variant of an
 * already copied product finds the copy by combination next time.
 */
import { Prisma } from '@prisma/client';
import { barcodeTwins } from '../products/barcode/barcode-format';
import {
  axisTextKey,
  variantCombinationKey,
} from '../products/domain/variant-axes';
import type { MatchedBy, ReceiveWarning } from './transfer-contract';
import type { TransferLineSnapshot } from './transfer-response';

type Tx = Prisma.TransactionClient;
type SnapshotVariant = NonNullable<TransferLineSnapshot['variant']>;

export interface DestinationTarget {
  productId: string;
  variantId: string | null;
  productName: string;
  variantName: string | null;
  /** The destination product can hold lot buckets for this line. */
  lotsEnabled: boolean;
  /** bulk-selling / T3: the destination product's scale (1 / 1000). */
  quantityScale: number;
}

export interface Proposal {
  matchedBy: MatchedBy;
  target: DestinationTarget | null;
  /** LINK only: the transfer that saved / last refreshed the link. */
  linkedFromTransferId: string | null;
}

export interface MatchLine {
  /** The transfer being received (stamped on the saved links). */
  transferId: string;
  sourceTenantId: string;
  sourceProductId: string;
  sourceVariantId: string | null;
  snapshot: TransferLineSnapshot;
}

const PRODUCT_SELECT = {
  id: true,
  name: true,
  type: true,
  useStock: true,
  hasVariants: true,
  useLotsAndExpirations: true,
  archivedAt: true,
  quantityScale: true,
} as const satisfies Prisma.ProductSelect;

/** The codes the barcode search treats as one (trimmed + twins). */
function barcodeKeys(raw: string | null): string[] {
  const code = raw?.trim();
  return code ? [...new Set([code, ...barcodeTwins(code)])] : [];
}

export class DestinationMatcher {
  constructor(
    private readonly tx: Tx,
    private readonly tenantId: string,
  ) {}

  /**
   * Validates `productId` / `variantId` as a destination for the line (PICK,
   * links, code hits). `variantId` null on a product with variants is
   * resolved by the snapshot variant when `byCombination`.
   */
  async target(
    productId: string,
    variantId: string | null,
    snapshotVariant: SnapshotVariant | null,
    byCombination = false,
  ): Promise<DestinationTarget | null> {
    const product = await this.tx.product.findFirst({
      where: { tenantId: this.tenantId, id: productId },
      select: PRODUCT_SELECT,
    });
    if (
      !product ||
      product.type !== 'PRODUCT' ||
      !product.useStock ||
      product.archivedAt !== null
    )
      return null;
    if (!product.hasVariants) {
      if (variantId !== null) return null;
      return {
        productId: product.id,
        variantId: null,
        productName: product.name,
        variantName: null,
        lotsEnabled: product.useLotsAndExpirations,
        quantityScale: product.quantityScale,
      };
    }
    let variant: { id: string; name: string } | null = null;
    if (variantId !== null) {
      variant = await this.tx.variant.findFirst({
        where: { tenantId: this.tenantId, id: variantId, productId },
        select: { id: true, name: true },
      });
    } else if (byCombination && snapshotVariant) {
      variant = await this.variantByCombination(productId, snapshotVariant);
    }
    if (!variant) return null;
    return {
      productId: product.id,
      variantId: variant.id,
      productName: product.name,
      variantName: variant.name,
      lotsEnabled: false,
      quantityScale: product.quantityScale,
    };
  }

  /** The variant of `productId` with the snapshot's values (or name). */
  async variantByCombination(
    productId: string,
    snapshotVariant: SnapshotVariant,
  ): Promise<{ id: string; name: string } | null> {
    const axes = await this.tx.productAxis.findMany({
      where: { tenantId: this.tenantId, productId },
      orderBy: { position: 'asc' },
      select: { name: true },
    });
    if (axes.length && axes.length === snapshotVariant.values.length) {
      const byAxis = new Map(
        snapshotVariant.values.map((v) => [axisTextKey(v.axis), v.value]),
      );
      const values = axes.map((axis) => byAxis.get(axisTextKey(axis.name)));
      if (values.every((value): value is string => value !== undefined)) {
        const hit = await this.tx.variant.findFirst({
          where: {
            tenantId: this.tenantId,
            productId,
            combinationKey: variantCombinationKey(values),
          },
          select: { id: true, name: true },
        });
        if (hit) return hit;
      }
    }
    const wanted = axisTextKey(snapshotVariant.name);
    const named = await this.tx.variant.findMany({
      where: { tenantId: this.tenantId, productId },
      select: { id: true, name: true },
      orderBy: { createdAt: 'asc' },
    });
    return named.find((v) => axisTextKey(v.name) === wanted) ?? null;
  }

  /** S3 order: link → barcode → SKU → none. */
  async propose(line: MatchLine): Promise<Proposal> {
    const linked = await this.byLink(line);
    if (linked)
      return {
        matchedBy: 'LINK',
        target: linked.target,
        linkedFromTransferId: linked.linkedFromTransferId,
      };
    return this.byCodes(line.snapshot);
  }

  /** Barcode then SKU only (also the COPY collision check). */
  async byCodes(snapshot: TransferLineSnapshot): Promise<Proposal> {
    const variant = snapshot.variant;
    const byBarcode = await this.byCode(
      variant,
      barcodeKeys(variant?.barcode ?? null),
      barcodeKeys(snapshot.product.barcode),
      (keys) => ({ barcode: { in: keys } }),
    );
    if (byBarcode)
      return {
        matchedBy: 'BARCODE',
        target: byBarcode,
        linkedFromTransferId: null,
      };
    const sku = (raw: string | null) => (raw?.trim() ? [raw.trim()] : []);
    const bySku = await this.byCode(
      variant,
      sku(variant?.sku ?? null),
      sku(snapshot.product.sku),
      ([value]) => ({ sku: { equals: value, mode: 'insensitive' } }),
    );
    if (bySku)
      return { matchedBy: 'SKU', target: bySku, linkedFromTransferId: null };
    return { matchedBy: 'NONE', target: null, linkedFromTransferId: null };
  }

  /** Whether a code is already used by any product / variant here. */
  async codeTaken(kind: 'sku' | 'barcode', raw: string): Promise<boolean> {
    const where =
      kind === 'barcode'
        ? { barcode: { in: barcodeKeys(raw) } }
        : { sku: { equals: raw.trim(), mode: 'insensitive' as const } };
    // bulk-selling / T3: presentations share the SKU / barcode space.
    const [product, variant, presentation] = await Promise.all([
      this.tx.product.findFirst({
        where: { tenantId: this.tenantId, ...where },
        select: { id: true },
      }),
      this.tx.variant.findFirst({
        where: { tenantId: this.tenantId, ...where },
        select: { id: true },
      }),
      this.tx.bulkPresentation.findFirst({
        where: { tenantId: this.tenantId, ...where },
        select: { id: true },
      }),
    ]);
    return product !== null || variant !== null || presentation !== null;
  }

  private async byLink(line: MatchLine): Promise<{
    target: DestinationTarget;
    linkedFromTransferId: string | null;
  } | null> {
    const variant = line.snapshot.variant;
    const keys = line.sourceVariantId ? [line.sourceVariantId, ''] : [''];
    const links = await this.tx.branchTransferProductLink.findMany({
      where: {
        tenantId: this.tenantId,
        sourceTenantId: line.sourceTenantId,
        sourceProductId: line.sourceProductId,
        sourceVariantKey: { in: keys },
      },
    });
    for (const key of keys) {
      const link = links.find((l) => l.sourceVariantKey === key);
      if (!link) continue;
      const target = await this.target(
        link.destProductId,
        key === '' ? null : link.destVariantId,
        variant,
        key === '',
      );
      if (target)
        return { target, linkedFromTransferId: link.linkedFromTransferId };
    }
    return null;
  }

  private async byCode(
    variant: SnapshotVariant | null,
    variantKeys: string[],
    productKeys: string[],
    where: (
      keys: string[],
    ) => Prisma.ProductWhereInput & Prisma.VariantWhereInput,
  ): Promise<DestinationTarget | null> {
    const variantHits = variantKeys.length
      ? await this.tx.variant.findMany({
          where: { tenantId: this.tenantId, ...where(variantKeys) },
          select: { id: true, productId: true },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    const productHits = productKeys.length
      ? await this.tx.product.findMany({
          where: { tenantId: this.tenantId, ...where(productKeys) },
          select: { id: true },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    const productTargets: DestinationTarget[] = [];
    for (const hit of productHits) {
      const target = await this.target(hit.id, null, variant, true);
      if (target) productTargets.push(target);
    }
    let variantTarget: DestinationTarget | null = null;
    for (const hit of variantHits) {
      variantTarget = await this.target(hit.productId, hit.id, variant);
      if (variantTarget) break;
    }
    // The variant must belong to the matched product; otherwise the matched
    // product's own variant (combination) wins, then the variant hit alone.
    if (variantTarget && productTargets.length) {
      const productId = variantTarget.productId;
      return productTargets.some((t) => t.productId === productId)
        ? variantTarget
        : productTargets[0];
    }
    return variantTarget ?? productTargets[0] ?? null;
  }

  /** Saves the receiver's choice for the next transfer (S3). */
  async saveLink(line: MatchLine, target: DestinationTarget): Promise<void> {
    const upsert = (sourceVariantKey: string, destVariantId: string | null) =>
      this.tx.branchTransferProductLink.upsert({
        where: {
          tenantId_sourceTenantId_sourceProductId_sourceVariantKey: {
            tenantId: this.tenantId,
            sourceTenantId: line.sourceTenantId,
            sourceProductId: line.sourceProductId,
            sourceVariantKey,
          },
        },
        create: {
          tenantId: this.tenantId,
          sourceTenantId: line.sourceTenantId,
          sourceProductId: line.sourceProductId,
          sourceVariantKey,
          destProductId: target.productId,
          destVariantId,
          linkedFromTransferId: line.transferId,
        },
        update: {
          destProductId: target.productId,
          destVariantId,
          linkedFromTransferId: line.transferId,
        },
      });
    if (line.sourceVariantId) {
      await upsert(line.sourceVariantId, target.variantId);
      await upsert('', null);
    } else {
      await upsert('', target.variantId);
    }
  }
}

/** S5: lots sent but the destination cannot hold lot buckets. */
export function lotWarnings(
  snapshot: TransferLineSnapshot,
  target: Pick<DestinationTarget, 'lotsEnabled'> | null,
  copyLotsEnabled: boolean,
): ReceiveWarning[] {
  if (!snapshot.lots.length) return [];
  const enabled = target ? target.lotsEnabled : copyLotsEnabled;
  return enabled ? [] : ['DESTINATION_WITHOUT_LOTS'];
}
