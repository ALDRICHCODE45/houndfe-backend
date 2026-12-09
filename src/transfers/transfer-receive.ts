/**
 * branch-transfers / T2 (S3-S7, S10) — receipt in the DESTINATION and the
 * source's shortage resolution. Runs inside TransferCommands' owned
 * transaction (tenant SHARE → authority → idempotency gate), in the ACTIVE
 * tenant only (S1).
 *
 * Receive lock order: transfer row FOR UPDATE (transfer-scope.ts,
 * DESTINATION) → destination settings row FOR UPDATE → copies (product
 * create: barcode advisory locks, new rows) → destination stock
 * (`StockJournalWriter.lockStock`, products id asc → lots → variants) →
 * backorder rows (the allocator, inside `apply`). Resolve takes the transfer
 * row (SOURCE) → source stock.
 */
import { randomUUID } from 'node:crypto';
import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  AppliedStockMovement,
  StockChange,
} from '../inventory/domain/stock-journal.types';
import { StockJournalWriter } from '../inventory/infrastructure/stock-journal.writer';
import {
  enqueueTransferDifferencesNotice,
  enqueueTransferSentNotice,
} from '../notifications/infrastructure/transfer-notice.writer';
import { nextNetCost } from '../procurement/receiving/receiving-cost';
import { IepsRate } from '../products/domain/value-objects/ieps-rate.value-object';
import { IvaRate } from '../products/domain/value-objects/iva-rate.value-object';
import { PurchaseCost } from '../products/domain/value-objects/purchase-cost.value-object';
import { CreateProductDto } from '../products/dto/create-product.dto';
import { ProductsService } from '../products/products.service';
import { DomainError } from '../shared/domain/domain-error';
import { LowStockCrossing } from '../stock-alerts/infrastructure/low-stock-crossing.service';
import {
  MAX_TRANSFER_INT,
  TransferContractError,
  type CopyPolicy,
  type ReceivePreview,
  type ReceiveWarning,
  type TransferReceiveInput,
  type TransferResolveInput,
  type TransferScaleMismatchDetails,
} from './transfer-contract';
import {
  DestinationMatcher,
  lotWarnings,
  type DestinationTarget,
  type MatchLine,
} from './transfer-matching';
import type { TransferLineSnapshot } from './transfer-response';
import {
  displayUnitFor,
  quantityDisplay,
} from '../products/domain/bulk-quantity';
import { rescaleDelta } from '../inventory/domain/sale-reversal';
import { baseQuantity, lineUnits } from './transfer-bulk';
import {
  asDestination,
  asSource,
  findTransfer,
  lockTransfer,
  requireSide,
  visibleFolios,
  type LockedTransfer,
  type StoredTransfer,
} from './transfer-scope';

type Tx = Prisma.TransactionClient;
type StoredLine = StoredTransfer['lines'][number];

export interface ReceiveContext {
  tx: Tx;
  tenantId: string;
  actorId: string;
  actorName: string;
  now: Date;
}

const utcDay = (value: string) => new Date(`${value}T00:00:00.000Z`);
const isoDay = (value: Date) => value.toISOString().slice(0, 10);

function snapshotOf(line: StoredLine): TransferLineSnapshot {
  // SAFETY: frozen by the send command (TransferLineSnapshot) on every line
  // of a SENT transfer.
  const snapshot = line.snapshot as unknown as TransferLineSnapshot | null;
  if (!snapshot) throw new TransferContractError('INTERNAL_ERROR');
  return snapshot;
}

function matchLine(row: StoredTransfer, line: StoredLine): MatchLine {
  return {
    transferId: row.id,
    sourceTenantId: row.sourceTenantId,
    sourceProductId: line.sourceProductId,
    sourceVariantId: line.sourceVariantId,
    snapshot: snapshotOf(line),
  };
}

/**
 * The sent buckets in order (lots as sent = FEFO, then the untracked or
 * variant units) and how many of each arrived: received units fill them in
 * that order, so a shortage is taken from the last buckets. Units above what
 * was sent (surplus) are returned apart.
 */
export function allocateReceived(
  snapshot: TransferLineSnapshot,
  received: number,
): {
  lots: Array<TransferLineSnapshot['lots'][number] & { arrived: number }>;
  untrackedArrived: number;
  surplus: number;
} {
  let rest = received;
  const lots = snapshot.lots.map((lot) => {
    const arrived = Math.min(rest, lot.quantity);
    rest -= arrived;
    return { ...lot, arrived };
  });
  const untrackedArrived = Math.min(rest, snapshot.untrackedQuantity);
  rest -= untrackedArrived;
  return { lots, untrackedArrived, surplus: rest };
}

interface PlannedLine {
  line: StoredLine;
  snapshot: TransferLineSnapshot;
  received: number;
  surplusNote: string | null;
  /** NONE: nothing arrived (zero receive) — no destination at all. */
  mode: 'MATCH' | 'COPY' | 'PICK' | 'NONE';
  target: DestinationTarget | null;
  warnings: ReceiveWarning[];
}

@Injectable()
export class TransferReceiver {
  constructor(
    private readonly writer: StockJournalWriter,
    private readonly crossing: LowStockCrossing,
    private readonly products: ProductsService,
  ) {}

  // ---------------------------------------------------------------------------
  // Preview (doc 71 §10.1)
  // ---------------------------------------------------------------------------

  async preview(
    tx: Tx,
    tenantId: string,
    id: string,
    copyPolicy: CopyPolicy,
  ): Promise<ReceivePreview> {
    const row = await findTransfer(tx, tenantId, id);
    if (!row) throw new TransferContractError('NOT_FOUND');
    requireSide(row, tenantId, 'DESTINATION');
    if (row.status !== 'SENT')
      throw new TransferContractError('TRANSFER_STATE_CONFLICT');
    const matcher = new DestinationMatcher(tx, tenantId);
    const lines: ReceivePreview['lines'] = [];
    const linkedFrom: Array<string | null> = [];
    for (const line of row.lines) {
      const snapshot = snapshotOf(line);
      const proposal = await matcher.propose(matchLine(row, line));
      linkedFrom.push(proposal.linkedFromTransferId);
      const target = proposal.target;
      const scale = line.quantityScale;
      const warnings = lotWarnings(
        snapshot,
        target,
        this.copyHoldsLots(snapshot),
      );
      // bulk-selling / T3 (S7): the receive refuses this destination (409).
      if (target && target.quantityScale !== scale)
        warnings.push('DESTINATION_SCALE_MISMATCH');
      lines.push({
        lineId: line.id,
        quantity: line.quantity,
        quantityScale: scale,
        displayUnit: displayUnitFor(line.unitSnapshot, scale !== 1),
        quantityDisplay: quantityDisplay(line.quantity, scale),
        proposal: {
          mode: target ? ('MATCH' as const) : ('COPY' as const),
          matchedBy: proposal.matchedBy,
          productId: target?.productId ?? null,
          variantId: target?.variantId ?? null,
          productName: target?.productName ?? snapshot.product.name,
          variantName: target
            ? target.variantName
            : (snapshot.variant?.name ?? null),
          linkedFromFolio: null,
        },
        lots: snapshot.lots.map((lot) => ({
          lotNumber: lot.lotNumber,
          expirationDate: lot.expirationDate,
          quantity: lot.quantity,
          quantityDisplay: quantityDisplay(lot.quantity, scale),
        })),
        untrackedQuantity: snapshot.untrackedQuantity,
        untrackedQuantityDisplay: quantityDisplay(
          snapshot.untrackedQuantity,
          scale,
        ),
        warnings,
      });
    }
    // Read gaps: the folio of the transfer behind each LINK, only when this
    // destination may see it (S1, transfer-scope.ts); otherwise null.
    const folios = await visibleFolios(
      tx,
      tenantId,
      linkedFrom.filter((value): value is string => value !== null),
    );
    lines.forEach((entry, index) => {
      const from = linkedFrom[index];
      entry.proposal.linkedFromFolio =
        from === null ? null : (folios.get(from) ?? null);
    });
    return { transferId: row.id, version: row.version, copyPolicy, lines };
  }

  private copyHoldsLots(snapshot: TransferLineSnapshot): boolean {
    return (
      snapshot.product.useLotsAndExpirations && !snapshot.product.hasVariants
    );
  }

  // ---------------------------------------------------------------------------
  // Receive (doc 71 §10.2)
  // ---------------------------------------------------------------------------

  async receive(
    ctx: ReceiveContext,
    id: string,
    input: TransferReceiveInput,
    settings: {
      copyPolicy: CopyPolicy;
      copyPrices: boolean;
      costPolicy: string;
    },
    row: LockedTransfer,
  ): Promise<void> {
    const { tx, tenantId } = ctx;
    const stored = await findTransfer(tx, tenantId, id);
    if (!stored) throw new TransferContractError('NOT_FOUND');
    const lineById = new Map(stored.lines.map((l) => [l.id, l]));
    if (
      input.lines.length !== stored.lines.length ||
      input.lines.some((l) => !lineById.has(l.lineId))
    )
      throw new TransferContractError('TRANSFER_LINE_NOT_FOUND');

    // 1. Validate every line and resolve MATCH / PICK before any write.
    const matcher = new DestinationMatcher(tx, tenantId);
    const planned: PlannedLine[] = [];
    // bulk-procurement-read-gaps: every line whose destination is in another
    // scale is named in one 409 TRANSFER_SCALE_MISMATCH (below).
    const mismatches: TransferScaleMismatchDetails['mismatches'] = [];
    const mismatch = (line: PlannedLine['line'], target: DestinationTarget) =>
      mismatches.push({
        lineId: line.id,
        productId: line.sourceProductId,
        variantId: line.sourceVariantId,
        destinationProductId: target.productId,
        quantityScale: line.quantityScale,
        productQuantityScale: target.quantityScale,
      });
    for (const entry of [...input.lines].sort(
      (a, b) =>
        lineById.get(a.lineId)!.position - lineById.get(b.lineId)!.position,
    )) {
      const line = lineById.get(entry.lineId)!;
      const snapshot = snapshotOf(line);
      // bulk-selling / T3 (S7): kg / l on a bulk line, whole units otherwise.
      const received = baseQuantity(entry.receivedQuantity, line.quantityScale);
      const surplus = received > line.quantity;
      if (surplus && entry.surplusNote === null)
        throw new TransferContractError('TRANSFER_SURPLUS_NOTE_REQUIRED');
      // Zero receive (doc 71 §10.2): a line that arrived with 0 units needs
      // no destination under ASK or AUTO and any destination sent for it is
      // ignored — no copy, no link, no TRANSFER_IN, no cost change; the whole
      // quantity stays as the shortage.
      if (received === 0) {
        planned.push({
          line,
          snapshot,
          received,
          surplusNote: null,
          mode: 'NONE',
          target: null,
          warnings: ['NOT_RECEIVED'],
        });
        continue;
      }
      let destination = entry.destination;
      if (destination === null) {
        if (settings.copyPolicy === 'ASK')
          throw new TransferContractError('TRANSFER_DESTINATION_REQUIRED');
        const proposal = await matcher.propose(matchLine(stored, line));
        destination = proposal.target
          ? {
              mode: 'MATCH',
              productId: proposal.target.productId,
              variantId: proposal.target.variantId,
            }
          : { mode: 'COPY', productId: null, variantId: null };
      }
      let target: DestinationTarget | null = null;
      if (destination.mode === 'MATCH') {
        target = (await matcher.propose(matchLine(stored, line))).target;
        if (
          !target ||
          (destination.productId !== null &&
            (destination.productId !== target.productId ||
              destination.variantId !== target.variantId))
        )
          throw new TransferContractError(
            'TRANSFER_DESTINATION_PRODUCT_INVALID',
          );
      } else if (destination.mode === 'PICK') {
        target = await matcher.target(
          destination.productId!,
          destination.variantId,
          snapshot.variant,
        );
        if (!target)
          throw new TransferContractError(
            'TRANSFER_DESTINATION_PRODUCT_INVALID',
          );
      }
      // bulk-selling / T3 (S7, agent): grams never enter a product counted
      // in units (or the reverse) — convert the destination product first.
      if (target && target.quantityScale !== line.quantityScale) {
        mismatch(line, target);
        continue;
      }
      planned.push({
        line,
        snapshot,
        received,
        surplusNote: surplus ? entry.surplusNote : null,
        mode: destination.mode,
        target,
        warnings: [],
      });
    }

    // 2. Copies (S3): a code already used here means "matched"; one copy per
    // source product, shared by its lines. Once a scale mismatch is known
    // no copy is written: the remaining code collisions are only checked so
    // the 409 names them too (copies of earlier lines roll back with it).
    const copies = new Map<string, string>();
    for (const plan of planned) {
      if (plan.mode !== 'COPY') continue;
      let productId = copies.get(plan.line.sourceProductId);
      if (!productId) {
        const collision = (await matcher.byCodes(plan.snapshot)).target;
        if (collision) {
          if (collision.quantityScale !== plan.line.quantityScale)
            mismatch(plan.line, collision);
          else plan.target = collision;
          continue;
        }
        if (mismatches.length) continue;
        productId = await this.copyProduct(
          ctx,
          matcher,
          plan,
          settings.copyPrices,
        );
        copies.set(plan.line.sourceProductId, productId);
      }
      plan.target = await matcher.target(
        productId,
        null,
        plan.snapshot.variant,
        true,
      );
      if (!plan.target) throw new TransferContractError('TRANSFER_COPY_FAILED');
    }

    if (mismatches.length)
      throw new TransferContractError('TRANSFER_SCALE_MISMATCH', {
        mismatches,
      });

    // 3. Stock locks, then the locked state of every destination product.
    const targets = planned.flatMap((plan) =>
      plan.target ? [plan.target] : [],
    );
    const productIds = [...new Set(targets.map((t) => t.productId))].sort();
    await this.writer.lockStock(productIds);
    const [products, variants, lots] = await Promise.all([
      tx.product.findMany({
        where: { tenantId, id: { in: productIds } },
        select: {
          id: true,
          quantity: true,
          hasVariants: true,
          useLotsAndExpirations: true,
          purchaseNetCostCents: true,
          ivaRate: true,
          iepsRate: true,
        },
      }),
      tx.variant.findMany({
        where: { tenantId, productId: { in: productIds } },
        select: { id: true, quantity: true, purchaseNetCostCents: true },
      }),
      tx.lot.findMany({
        where: { tenantId, productId: { in: productIds } },
        select: {
          id: true,
          productId: true,
          lotNumber: true,
          expirationDate: true,
        },
      }),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));
    const variantById = new Map(variants.map((v) => [v.id, v]));
    const lotByKey = new Map(
      lots.map((lot) => [`${lot.productId}\n${lot.lotNumber}`, lot]),
    );

    // 4. Buckets (S5) and cost (S7) per line.
    interface NewLot {
      productId: string;
      lotNumber: string;
      expirationDate: string;
      manufactureDate: string | null;
      id: string;
    }
    const newLots = new Map<string, NewLot>();
    const changes: StockChange[] = [];
    interface CostBucket {
      kind: 'PRODUCT' | 'VARIANT';
      id: string;
      product: (typeof products)[number];
      cost: number;
      onHand: number;
      dirty: boolean;
    }
    const costs = new Map<string, CostBucket>();
    const totals = new Map<string, number>();
    const bump = (key: string, base: number, delta: number) => {
      const next = (totals.get(key) ?? base) + delta;
      if (next > MAX_TRANSFER_INT) throw new TransferContractError('MALFORMED');
      totals.set(key, next);
    };
    for (const plan of planned) {
      const target = plan.target;
      if (!target) continue; // zero receive: nothing to place
      const product = productById.get(target.productId);
      if (!product) throw new TransferContractError('INTERNAL_ERROR');
      const warnings = new Set<ReceiveWarning>(plan.warnings);
      const lotsEnabled =
        target.variantId === null &&
        !product.hasVariants &&
        product.useLotsAndExpirations;
      if (plan.snapshot.lots.length && !lotsEnabled)
        warnings.add('DESTINATION_WITHOUT_LOTS');
      plan.warnings = [...warnings];
      if (plan.received === 0) continue;

      if (target.variantId !== null) {
        const variant = variantById.get(target.variantId);
        if (!variant) throw new TransferContractError('INTERNAL_ERROR');
        bump(`V:${variant.id}`, variant.quantity, plan.received);
        changes.push({
          bucket: {
            kind: 'VARIANT',
            productId: product.id,
            variantId: variant.id,
          },
          delta: plan.received,
        });
      } else {
        bump(`P:${product.id}`, product.quantity, plan.received);
        let untracked = plan.received;
        if (lotsEnabled) {
          const allocation = allocateReceived(plan.snapshot, plan.received);
          for (const lot of allocation.lots) {
            if (lot.arrived === 0) continue;
            untracked -= lot.arrived;
            const key = `${product.id}\n${lot.lotNumber}`;
            const existing = lotByKey.get(key);
            let lotId: string;
            if (existing) {
              lotId = existing.id;
              if (isoDay(existing.expirationDate) !== lot.expirationDate)
                warnings.add('LOT_EXPIRATION_DIFFERS');
            } else {
              const created = newLots.get(key) ?? {
                productId: product.id,
                lotNumber: lot.lotNumber,
                expirationDate: lot.expirationDate,
                manufactureDate: lot.manufactureDate,
                id: randomUUID(),
              };
              newLots.set(key, created);
              lotId = created.id;
            }
            changes.push({
              bucket: { kind: 'LOT', productId: product.id, lotId },
              delta: lot.arrived,
            });
          }
          plan.warnings = [...warnings];
        }
        if (untracked > 0)
          changes.push({
            bucket: { kind: 'PRODUCT_UNTRACKED', productId: product.id },
            delta: untracked,
          });
      }

      // S7: the destination policy with the source net cost per unit. An
      // unknown source cost (0) never overwrites the destination cost.
      const unit = plan.snapshot.netCostCents;
      if (settings.costPolicy === 'KEEP' || !(unit > 0)) continue;
      const key = target.variantId
        ? `V:${target.variantId}`
        : `P:${product.id}`;
      let bucket = costs.get(key);
      if (!bucket) {
        const variant = target.variantId
          ? variantById.get(target.variantId)!
          : null;
        bucket = {
          kind: variant ? 'VARIANT' : 'PRODUCT',
          id: variant ? variant.id : product.id,
          product,
          cost: variant
            ? (variant.purchaseNetCostCents ?? product.purchaseNetCostCents)
            : product.purchaseNetCostCents,
          onHand: variant ? variant.quantity : product.quantity,
          dirty: false,
        };
        costs.set(key, bucket);
      }
      bucket.cost = nextNetCost(
        settings.costPolicy as 'LAST_COST' | 'WEIGHTED_AVERAGE',
        bucket.cost,
        bucket.onHand,
        plan.received,
        unit,
      );
      bucket.onHand += plan.received;
      bucket.dirty = true;
    }

    // 5. Writes: new lots (empty, like products.addLot), the journal, costs.
    for (const lot of newLots.values()) {
      await tx.lot.create({
        data: {
          id: lot.id,
          tenantId,
          productId: lot.productId,
          lotNumber: lot.lotNumber,
          quantity: 0,
          expirationDate: utcDay(lot.expirationDate),
          manufactureDate: lot.manufactureDate
            ? utcDay(lot.manufactureDate)
            : null,
        },
        select: { id: true },
      });
    }
    if (changes.length) {
      const movements: AppliedStockMovement[] = await this.writer.apply(
        changes,
        {
          type: 'TRANSFER_IN',
          groupType: 'TRANSFER',
          groupId: id,
          actor: { id: ctx.actorId, displayName: ctx.actorName },
          note: row.folio,
        },
        ctx.now,
      );
      await this.crossing.record(movements);
    }
    for (const bucket of costs.values()) {
      if (!bucket.dirty) continue;
      if (bucket.kind === 'VARIANT') {
        await tx.variant.updateMany({
          where: { tenantId, id: bucket.id },
          data: { purchaseNetCostCents: bucket.cost },
        });
      } else {
        const cost = PurchaseCost.create(
          'NET',
          bucket.cost,
          IvaRate.fromPersistence(bucket.product.ivaRate).multiplier,
          IepsRate.fromPersistence(bucket.product.iepsRate).multiplier,
        );
        await tx.product.updateMany({
          where: { tenantId, id: bucket.id },
          data: {
            purchaseNetCostCents: cost.netCents,
            purchaseGrossCostCents: cost.grossCents,
          },
        });
      }
    }

    // 6. Links (S3), the lines and the header.
    for (const plan of planned) {
      const target = plan.target;
      if (target) await matcher.saveLink(matchLine(stored, plan.line), target);
      await asDestination.receiveLine(tx, tenantId, row, {
        id: plan.line.id,
        destinationProductId: target?.productId ?? null,
        destinationVariantId: target?.variantId ?? null,
        destinationProductName: target?.productName ?? null,
        destinationVariantName: target?.variantName ?? null,
        receivedQuantity: plan.received,
        surplusNote: plan.surplusNote,
        warnings: plan.warnings,
      });
    }
    // bulk-selling / T3: a short bulk line counts as 1 unit in the notice.
    const missing = planned.reduce(
      (sum, plan) =>
        sum +
        lineUnits(
          Math.max(plan.line.quantity - plan.received, 0),
          plan.line.quantityScale,
        ),
      0,
    );
    await asDestination.update(tx, tenantId, row, {
      status: missing > 0 ? 'RECEIVED_WITH_DIFFERENCES' : 'RECEIVED',
      receivedAt: ctx.now,
      receivedByActorId: ctx.actorId,
      receivedByDisplayName: ctx.actorName,
    });
    // S10: the source holders of send:BranchTransfer learn of the shortage.
    if (missing > 0) {
      const branch = await tx.tenant.findFirst({
        where: { id: tenantId },
        select: { name: true },
      });
      await enqueueTransferDifferencesNotice(tx, row.sourceTenantId, {
        transferId: row.id,
        folio: row.folio,
        branchName: branch?.name ?? '',
        quantity: missing,
      });
    }
  }

  /**
   * S3 copy in the destination through the product create use case: the
   * snapshot's data, axes and variants, quantity 0 (stock enters as
   * TRANSFER_IN), cost, images by URL, visibility flags, and the price lists
   * only with `copyPrices`. Category / brand / global price lists are
   * install-wide and reused when they still exist. A variant or product code
   * already used here by something that is not a valid match is dropped
   * (COPY_CODE_DROPPED) instead of failing with 409.
   */
  private async copyProduct(
    ctx: ReceiveContext,
    matcher: DestinationMatcher,
    plan: PlannedLine,
    copyPrices: boolean,
  ): Promise<string> {
    const { tx } = ctx;
    const s = plan.snapshot.product;
    let dropped = false;
    const keep = async (kind: 'sku' | 'barcode', value: string | null) => {
      if (!value?.trim()) return undefined;
      if (await matcher.codeTaken(kind, value)) {
        dropped = true;
        return undefined;
      }
      return value.trim();
    };
    const [category, brand, satKey, globals] = await Promise.all([
      s.categoryId
        ? tx.category.findUnique({
            where: { id: s.categoryId },
            select: { id: true },
          })
        : null,
      s.brandId
        ? tx.brand.findUnique({
            where: { id: s.brandId },
            select: { id: true },
          })
        : null,
      s.satKey
        ? tx.satProductServiceKey.findUnique({
            where: { key: s.satKey },
            select: { key: true },
          })
        : null,
      tx.globalPriceList.findMany({ select: { id: true } }),
    ]);
    const globalIds = new Set(globals.map((g) => g.id));
    const axes = [...s.axes].sort((a, b) => a.position - b.position);
    const variants: NonNullable<CreateProductDto['variants']> = [];
    for (const v of s.variants)
      variants.push({
        name: v.name,
        ...(axes.length
          ? { options: v.values.map((x) => ({ axis: x.axis, value: x.value })) }
          : {}),
        sku: await keep('sku', v.sku),
        barcode: await keep('barcode', v.barcode),
        quantity: 0,
        purchaseNetCostCents: v.purchaseNetCostCents,
      });
    const dto = Object.assign(new CreateProductDto(), {
      name: s.name,
      description: s.description ?? undefined,
      type: 'PRODUCT' as const,
      sku: await keep('sku', s.sku),
      barcode: await keep('barcode', s.barcode),
      unit: s.unit,
      satKey: satKey?.key,
      categoryId: category?.id,
      brandId: brand?.id,
      sellInPos: s.visibility.sellInPos,
      includeInOnlineCatalog: s.visibility.includeInOnlineCatalog,
      requiresPrescription: s.visibility.requiresPrescription,
      hidePriceInOnlineCatalog: s.visibility.hidePriceInOnlineCatalog,
      chargeProductTaxes: s.chargeProductTaxes,
      ivaRate: s.ivaRate,
      iepsRate: s.iepsRate,
      purchaseCost: {
        mode:
          s.purchaseCostMode === 'GROSS'
            ? ('GROSS' as const)
            : ('NET' as const),
        valueCents:
          s.purchaseCostMode === 'GROSS'
            ? s.purchaseGrossCostCents
            : s.purchaseNetCostCents,
      },
      useStock: true,
      useLotsAndExpirations: s.useLotsAndExpirations && !s.hasVariants,
      quantity: 0,
      minQuantity: s.minQuantity,
      hasVariants: s.hasVariants,
      ...(axes.length ? { axes: axes.map((a) => ({ name: a.name })) } : {}),
      ...(s.hasVariants && variants.length ? { variants } : {}),
      ...(copyPrices
        ? {
            priceLists: s.priceLists
              .filter((l) => globalIds.has(l.globalPriceListId))
              .map((l) => ({
                priceListId: l.globalPriceListId,
                priceCents: l.priceCents,
                tierPrices: l.tiers,
              })),
          }
        : {}),
      images: s.images
        .filter((image) => image.variantId === null)
        .map((image) => ({
          url: image.url,
          isMain: image.isMain,
          sortOrder: image.sortOrder,
        })),
    }) as CreateProductDto;
    let created: { id: string };
    try {
      created = (await this.products.create(dto)) as { id: string };
    } catch (error) {
      if (error instanceof DomainError || error instanceof BadRequestException)
        throw new TransferContractError('TRANSFER_COPY_FAILED');
      throw error;
    }
    if (s.soldInBulk === true && s.quantityScale === 1000)
      await this.copyBulk(ctx, created.id, s, matcher, () => {
        dropped = true;
      });
    if (dropped) plan.warnings.push('COPY_CODE_DROPPED');
    if (copyPrices) await this.copyVariantPrices(ctx, created.id, s, matcher);
    return created.id;
  }

  /**
   * bulk-selling / T3 (S7) — the copy of a bulk product is bulk too: the
   * create use case has no bulk input, so the flag and the scale are set on
   * the fresh copy (stock 0; its minimum and tier thresholds came from the
   * snapshot already in grams), then the ACTIVE presentations are copied
   * (their variant matched by combination; a code already used here is
   * dropped, COPY_CODE_DROPPED).
   */
  private async copyBulk(
    ctx: ReceiveContext,
    productId: string,
    s: TransferLineSnapshot['product'],
    matcher: DestinationMatcher,
    onDropped: () => void,
  ): Promise<void> {
    const { tx, tenantId } = ctx;
    await tx.product.updateMany({
      where: { tenantId, id: productId },
      data: { soldInBulk: true, quantityScale: 1000 },
    });
    for (const presentation of s.presentations ?? []) {
      let variantId: string | null = null;
      if (presentation.variantId !== null) {
        const source = s.variants.find((v) => v.id === presentation.variantId);
        const variant = source
          ? await matcher.variantByCombination(productId, source)
          : null;
        if (!variant) continue;
        variantId = variant.id;
      }
      const keep = async (kind: 'sku' | 'barcode', value: string | null) => {
        if (!value?.trim()) return null;
        if (await matcher.codeTaken(kind, value)) {
          onDropped();
          return null;
        }
        return value.trim();
      };
      await tx.bulkPresentation.create({
        data: {
          tenantId,
          productId,
          variantId,
          name: presentation.name,
          baseQuantity: presentation.baseQuantity,
          fixedPriceCents: presentation.fixedPriceCents,
          sku: await keep('sku', presentation.sku),
          barcode: await keep('barcode', presentation.barcode),
          position: presentation.position,
        },
        select: { id: true },
      });
    }
  }

  /** Variant prices of the copy (the create use case starts them at 0). */
  private async copyVariantPrices(
    ctx: ReceiveContext,
    productId: string,
    s: TransferLineSnapshot['product'],
    matcher: DestinationMatcher,
  ): Promise<void> {
    const { tx, tenantId } = ctx;
    const lists = await tx.priceList.findMany({
      where: { tenantId, productId },
      select: { id: true, globalPriceListId: true },
    });
    const listByGlobal = new Map(lists.map((l) => [l.globalPriceListId, l.id]));
    for (const v of s.variants) {
      if (!v.prices.length) continue;
      const variant = await matcher.variantByCombination(productId, v);
      if (!variant) continue;
      for (const price of v.prices) {
        const priceListId = listByGlobal.get(price.globalPriceListId);
        if (!priceListId) continue;
        const row = await tx.variantPrice.findFirst({
          where: { tenantId, variantId: variant.id, priceListId },
          select: { id: true },
        });
        if (!row) continue;
        await tx.variantPrice.updateMany({
          where: { tenantId, id: row.id },
          data: { priceCents: price.priceCents },
        });
        if (price.tiers.length)
          await tx.variantTierPrice.createMany({
            data: price.tiers.map((tier) => ({
              tenantId,
              variantPriceId: row.id,
              minQuantity: tier.minQuantity,
              priceCents: tier.priceCents,
            })),
            skipDuplicates: true,
          });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Resolve a shortage (doc 71 §10.3) — SOURCE side
  // ---------------------------------------------------------------------------

  async resolve(
    ctx: ReceiveContext,
    id: string,
    input: TransferResolveInput,
  ): Promise<void> {
    const { tx, tenantId } = ctx;
    const row = await lockTransfer(tx, tenantId, id, 'SOURCE');
    if (row.status !== 'RECEIVED_WITH_DIFFERENCES')
      throw new TransferContractError('TRANSFER_STATE_CONFLICT');
    if (
      row.version !== input.expectedVersion ||
      row.version >= MAX_TRANSFER_INT
    )
      throw new TransferContractError('VERSION_CONFLICT');
    const stored = await findTransfer(tx, tenantId, id);
    if (!stored) throw new TransferContractError('NOT_FOUND');
    const line = stored.lines.find((l) => l.id === input.lineId);
    if (!line) throw new TransferContractError('TRANSFER_LINE_NOT_FOUND');
    const shortage = (l: StoredLine) =>
      l.receivedQuantity !== null && l.receivedQuantity < l.quantity;
    if (!shortage(line) || line.shortageResolution !== null)
      throw new TransferContractError('TRANSFER_NO_SHORTAGE');

    if (input.action === 'RETURN_TO_SOURCE')
      await this.returnShortage(ctx, row, line);

    await asSource.resolveLine(tx, tenantId, row, {
      id: line.id,
      resolution: input.action,
      reason: input.reason,
      at: ctx.now,
      actorId: ctx.actorId,
      actorName: ctx.actorName,
    });
    const open = stored.lines.some(
      (l) => l.id !== line.id && shortage(l) && l.shortageResolution === null,
    );
    await asSource.update(
      tx,
      tenantId,
      row,
      open ? {} : { status: 'RECEIVED' },
    );
  }

  /**
   * The missing units go back to the source buckets they left from (the
   * last ones of the line, see `allocateReceived`) as
   * TRANSFER_SHORTAGE_RETURN. A deleted lot returns to the untracked portion;
   * a vanished product / variant is skipped (cancel precedent).
   */
  private async returnShortage(
    ctx: ReceiveContext,
    row: LockedTransfer,
    line: StoredLine,
  ): Promise<void> {
    const { tx, tenantId } = ctx;
    const snapshot = snapshotOf(line);
    const allocation = allocateReceived(snapshot, line.receivedQuantity ?? 0);
    const productId = line.sourceProductId;
    await this.writer.lockStock([productId]);
    const [product, variant, lots] = await Promise.all([
      tx.product.findFirst({
        where: { tenantId, id: productId },
        select: { id: true, hasVariants: true, quantityScale: true },
      }),
      line.sourceVariantId
        ? tx.variant.findFirst({
            where: { tenantId, id: line.sourceVariantId, productId },
            select: { id: true },
          })
        : null,
      tx.lot.findMany({
        where: { tenantId, productId },
        select: { id: true },
      }),
    ]);
    if (!product) return;
    const lotIds = new Set(lots.map((l) => l.id));
    const changes: StockChange[] = [];
    let untracked = snapshot.untrackedQuantity - allocation.untrackedArrived;
    for (const lot of allocation.lots) {
      const missing = lot.quantity - lot.arrived;
      if (missing <= 0) continue;
      if (lotIds.has(lot.lotId))
        changes.push({
          bucket: { kind: 'LOT', productId, lotId: lot.lotId },
          delta: missing,
        });
      else untracked += missing;
    }
    if (untracked > 0) {
      if (line.sourceVariantId) {
        if (variant)
          changes.push({
            bucket: { kind: 'VARIANT', productId, variantId: variant.id },
            delta: untracked,
          });
      } else if (!product.hasVariants) {
        changes.push({
          bucket: { kind: 'PRODUCT_UNTRACKED', productId },
          delta: untracked,
          skipIfNotStocked: true,
        });
      }
    }
    // bulk-selling / T3 (S7): the line's grams go back in the product's
    // current scale (equal unless converted after the receipt).
    const scaled = changes.flatMap((change) => {
      const delta = rescaleDelta(
        change.delta,
        line.quantityScale,
        product.quantityScale,
      );
      return delta > 0 ? [{ ...change, delta }] : [];
    });
    if (!scaled.length) return;
    const movements = await this.writer.apply(
      scaled,
      {
        type: 'TRANSFER_SHORTAGE_RETURN',
        groupType: 'TRANSFER',
        groupId: row.id,
        actor: { id: ctx.actorId, displayName: ctx.actorName },
        note: row.folio,
      },
      ctx.now,
    );
    await this.crossing.record(movements);
  }

  /** S10 on send: the destination holders of receive:BranchTransfer. */
  async noticeSent(
    tx: Tx,
    row: LockedTransfer,
    sourceName: string,
    quantity: number,
  ): Promise<void> {
    await enqueueTransferSentNotice(tx, row.destTenantId, {
      transferId: row.id,
      folio: row.folio,
      branchName: sourceName,
      quantity,
    });
  }
}
