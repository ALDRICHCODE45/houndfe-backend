import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  Prisma,
  type ProcurementPurchaseOrder,
  type ProcurementPurchaseOrderLine,
  type ProcurementReceivingSettings,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import type {
  AppActions,
  AppSubjects,
} from '../../auth/authorization/domain/permission';
import type {
  AppliedStockMovement,
  StockChange,
} from '../../inventory/domain/stock-journal.types';
import { InsufficientStockError } from '../../inventory/domain/stock-journal.errors';
import { StockJournalWriter } from '../../inventory/infrastructure/stock-journal.writer';
import { IepsRate } from '../../products/domain/value-objects/ieps-rate.value-object';
import { IvaRate } from '../../products/domain/value-objects/iva-rate.value-object';
import { PurchaseCost } from '../../products/domain/value-objects/purchase-cost.value-object';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { LowStockCrossing } from '../../stock-alerts/infrastructure/low-stock-crossing.service';
import type { PurchaseOrder } from '../purchase-orders/po-contract';
import {
  addDecimals,
  compareDecimals,
  multiplyDecimals,
  subtractDecimalsFloor,
} from '../purchase-orders/po-decimal';
import { readLiveLineProducts } from '../purchase-orders/po-references';
import { buildPurchaseOrder } from '../purchase-orders/po-response';
import { requireReceivingAuthority } from './receiving-authority';
import {
  hashReceivingBody,
  MAX_RECEIPT_INT,
  parseCloseOrderInput,
  parsePaymentInput,
  parseReceiptInput,
  parseReceivingId,
  parseReceivingIdempotencyKey,
  parseReceivingSettingsInput,
  parseReverseReceiptInput,
  ReceivingContractError,
  type CloseOrderInput,
  type CostPolicy,
  type GoodsReceipt,
  type PaymentInput,
  type ReceiptInput,
  type ReceivingSettings,
  type ReceivingErrorDetails,
  type ReceivingSettingsInput,
  type ReversedGoodsReceipt,
  type ReverseReceiptInput,
} from './receiving-contract';
import { nextNetCost, receiptLineAmounts, taxTenths } from './receiving-cost';
import {
  shortageDisplayFields,
  toDisplay,
} from '../../products/domain/bulk-quantity';
import {
  buildGoodsReceipt,
  buildReceivingSettings,
  RECEIPT_INCLUDE,
} from './receiving-response';

type Tx = Prisma.TransactionClient;
type Operation = Prisma.ProcurementReceivingCommandCreateInput['operation'];

export interface ReceivingCommandResult<T> {
  statusCode: 200 | 201;
  body: T;
}

interface CommandContext {
  tx: Tx;
  tenantId: string;
  actorId: string;
  actorName: string;
  now: Date;
}

/** Doc 69 §2: only these order statuses accept goods. */
const RECEIVABLE = new Set<string>([
  'CONFIRMED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
]);
const CLOSABLE = new Set<string>(['CONFIRMED', 'PARTIALLY_RECEIVED']);

const utcDay = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
const isoDay = (value: Date): string => value.toISOString().slice(0, 10);
const isWhole = (value: string): boolean =>
  /^(0|[1-9][0-9]*)(\.0+)?$/.test(value);

function json(value: object): Prisma.InputJsonObject {
  // SAFETY: only server-built JSON wire objects cross this boundary.
  return value as unknown as Prisma.InputJsonObject;
}

/**
 * bulk-selling / T3 (S7): a parsed receipt quantity (≤ 3 decimals) in base
 * units — grams / millilitres at scale 1000 (exact decimal maths), the same
 * whole number at scale 1, where a fraction is
 * RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED.
 */
function baseQuantity(value: number, scale: number): number {
  if (scale === 1) {
    if (!Number.isInteger(value))
      throw new ReceivingContractError('RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED');
    return value;
  }
  const base = Number(multiplyDecimals(String(value), String(scale)));
  if (!Number.isSafeInteger(base) || base < 1 || base > MAX_RECEIPT_INT)
    throw new ReceivingContractError('MALFORMED');
  return base;
}

function checkedInt(value: bigint | number): number {
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0 || number > MAX_RECEIPT_INT)
    throw new ReceivingContractError('MALFORMED');
  return number;
}

/**
 * Receiving commands (doc 69 §3). CLS principal only; HTTP owns the raw
 * header checks and no-store. Every command runs in ONE owned ReadCommitted
 * transaction: tenant SHARE → authority (grant edges FOR SHARE) → advisory
 * idempotency gate → stored-response replay → business locks.
 *
 * Business lock order (inventory journal contract): purchase-order row FOR
 * UPDATE → receiving settings row FOR UPDATE (folio) → supplier FOR SHARE →
 * products FOR UPDATE (id asc) → lots → variants (`StockJournalWriter.
 * lockStock`) → backorder rows (the allocator, inside `apply`). The reversal
 * takes order row → receipt row FOR UPDATE → stock, in the same direction.
 */
@Injectable()
export class ReceivingCommands {
  private readonly logger = new Logger(ReceivingCommands.name);

  constructor(
    private readonly db: TenantPrismaService,
    private readonly cls: ClsService<TenantClsStore>,
    private readonly writer: StockJournalWriter,
    private readonly crossing: LowStockCrossing,
  ) {}

  createReceipt(
    rawKey: unknown,
    body: unknown,
  ): Promise<ReceivingCommandResult<GoodsReceipt>> {
    return this.sanitized(() => {
      const input = parseReceiptInput(body);
      return this.execute(
        {
          operation: 'CREATE_RECEIPT',
          target: 'collection',
          rawKey,
          input,
          statusCode: 201,
          grants: [['create', 'ProcurementGoodsReceipt']],
        },
        (ctx) => this.receive(ctx, input),
      );
    });
  }

  updatePayment(
    rawId: unknown,
    rawKey: unknown,
    body: unknown,
  ): Promise<ReceivingCommandResult<GoodsReceipt>> {
    return this.sanitized(() => {
      const id = parseReceivingId(rawId);
      const input = parsePaymentInput(body);
      return this.execute(
        {
          operation: 'UPDATE_PAYMENT',
          target: id,
          rawKey,
          input,
          statusCode: 200,
          grants: [['update', 'ProcurementGoodsReceipt']],
        },
        (ctx) => this.pay(ctx, id, input),
      );
    });
  }

  reverseReceipt(
    rawId: unknown,
    rawKey: unknown,
    body: unknown,
  ): Promise<ReceivingCommandResult<ReversedGoodsReceipt>> {
    return this.sanitized(() => {
      const id = parseReceivingId(rawId);
      const input = parseReverseReceiptInput(body);
      return this.execute(
        {
          operation: 'REVERSE_RECEIPT',
          target: id,
          rawKey,
          input,
          statusCode: 200,
          grants: [['create', 'ProcurementGoodsReceiptReversal']],
        },
        (ctx) => this.reverse(ctx, id, input),
      );
    });
  }

  closeOrder(
    rawId: unknown,
    rawKey: unknown,
    body: unknown,
  ): Promise<ReceivingCommandResult<PurchaseOrder>> {
    return this.sanitized(() => {
      const id = parseReceivingId(rawId);
      const input = parseCloseOrderInput(body);
      return this.execute(
        {
          operation: 'CLOSE_ORDER',
          target: id,
          rawKey,
          input,
          statusCode: 200,
          grants: [['create', 'ProcurementOrderClosure']],
        },
        (ctx) => this.close(ctx, id, input),
      );
    });
  }

  updateSettings(
    rawKey: unknown,
    body: unknown,
  ): Promise<ReceivingCommandResult<ReceivingSettings>> {
    return this.sanitized(() => {
      const input = parseReceivingSettingsInput(body);
      return this.execute(
        {
          operation: 'UPDATE_SETTINGS',
          target: 'collection',
          rawKey,
          input,
          statusCode: 200,
          grants: [['update', 'ProcurementReceivingSettings']],
        },
        (ctx) => this.saveSettings(ctx, input),
      );
    });
  }

  private async sanitized<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ReceivingContractError) throw error;
      this.logger.error(
        `Receiving command failed: ${
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error)
        }`,
      );
      throw new ReceivingContractError('INTERNAL_ERROR');
    }
  }

  private async execute<T extends object>(
    spec: {
      operation: Operation;
      target: string;
      rawKey: unknown;
      input: unknown;
      statusCode: 200 | 201;
      grants: ReadonlyArray<[AppActions, AppSubjects]>;
    },
    work: (ctx: CommandContext) => Promise<{ body: T; resourceId: string }>,
  ): Promise<ReceivingCommandResult<T>> {
    const idempotencyKey = parseReceivingIdempotencyKey([
      'Idempotency-Key',
      spec.rawKey,
    ]);
    const actorId = this.cls.get('userId');
    if (typeof actorId !== 'string' || !actorId.trim())
      throw new ReceivingContractError('UNAUTHORIZED');
    const tenantId = this.cls.get('tenantId');
    if (
      typeof tenantId !== 'string' ||
      !tenantId.trim() ||
      this.db.getTenantId() !== tenantId
    )
      throw new ReceivingContractError('FORBIDDEN');
    if (this.db.isInTransaction())
      throw new ReceivingContractError('INTERNAL_ERROR');
    const namespace = {
      tenantId,
      actorId,
      operation: spec.operation,
      target: spec.target,
      idempotencyKey,
    };
    const requestHash = hashReceivingBody(spec.input);
    const gate = createHash('sha256')
      .update(
        JSON.stringify([
          'procurement-receiving-command-v1',
          tenantId,
          actorId,
          spec.operation,
          spec.target,
          idempotencyKey,
        ]),
      )
      .digest()
      .readBigInt64BE(0);
    return this.db.runInTransaction(async () => {
      // SAFETY: own runInTransaction supplies the ambient Prisma transaction.
      const tx = this.db.getClient() as unknown as Tx;
      const tenants = await tx.$queryRaw<
        { id: string; isActive: boolean }[]
      >(Prisma.sql`
        SELECT t."id", t."isActive" FROM "tenants" t
        WHERE t."id" = ${tenantId} FOR SHARE OF t`);
      if (tenants[0]?.id !== tenantId || tenants[0].isActive !== true)
        throw new ReceivingContractError('FORBIDDEN');
      const actor = await requireReceivingAuthority(
        tx,
        { tenantId, actorId },
        spec.grants,
      );
      const gates = await tx.$queryRaw<{ acquired: boolean }[]>(Prisma.sql`
        SELECT pg_try_advisory_xact_lock(${gate}::bigint) AS acquired`);
      if (gates[0]?.acquired !== true)
        throw new ReceivingContractError('IDEMPOTENCY_KEY_IN_FLIGHT');
      const stored = await tx.procurementReceivingCommand.findFirst({
        where: namespace,
      });
      if (stored) {
        if (stored.requestHash !== requestHash)
          throw new ReceivingContractError('IDEMPOTENCY_KEY_REUSED');
        return {
          statusCode: stored.statusCode as 200 | 201,
          // SAFETY: only this service writes these records, as full wire bodies.
          body: structuredClone(stored.responseBody) as unknown as T,
        };
      }
      const { body, resourceId } = await work({
        tx,
        tenantId,
        actorId,
        actorName: actor.displayName,
        now: new Date(),
      });
      await tx.procurementReceivingCommand.create({
        data: {
          ...namespace,
          resourceId,
          requestHash,
          statusCode: spec.statusCode,
          responseBody: json(body),
        },
      });
      return { statusCode: spec.statusCode, body };
    }, Prisma.TransactionIsolationLevel.ReadCommitted);
  }

  // ---------------------------------------------------------------------------
  // Create a receipt (doc 69 §3.1)
  // ---------------------------------------------------------------------------

  private async receive(
    ctx: CommandContext,
    input: ReceiptInput,
  ): Promise<{ body: GoodsReceipt; resourceId: string }> {
    const { tx, tenantId } = ctx;

    // 1. Order row first (receipt rows precede the stock locks).
    let order: ProcurementPurchaseOrder | null = null;
    let orderLines: ProcurementPurchaseOrderLine[] = [];
    if (input.orderId !== null) {
      order = await this.lockOrder(tx, tenantId, input.orderId);
      if (!RECEIVABLE.has(order.status))
        throw new ReceivingContractError('ORDER_NOT_RECEIVABLE');
      if (order.supplierId !== input.supplierId)
        throw new ReceivingContractError('ORDER_SUPPLIER_MISMATCH');
      orderLines = await tx.procurementPurchaseOrderLine.findMany({
        where: { tenantId, orderId: order.id },
        orderBy: { position: 'asc' },
      });
    }

    // 2. Settings row (folio sequence and policies).
    const settings = await lockSettings(tx, tenantId);

    // 3. Supplier: always required (owner L2); archived only through its order.
    const suppliers = await tx.$queryRaw<
      {
        id: string;
        displayName: string;
        status: 'ACTIVE' | 'ARCHIVED';
        version: number;
      }[]
    >(Prisma.sql`
      SELECT s."id", s."displayName", s."status", s."version"
      FROM "procurement_suppliers" s
      WHERE s."tenantId" = ${tenantId} AND s."id" = ${input.supplierId}
      FOR SHARE OF s`);
    const supplier = suppliers[0];
    if (!supplier) throw new ReceivingContractError('NOT_FOUND');
    if (order === null && supplier.status === 'ARCHIVED')
      throw new ReceivingContractError('SUPPLIER_ARCHIVED');

    // 4. Order-line references (no stock locks needed yet).
    const orderLineById = new Map(orderLines.map((l) => [l.lineId, l]));
    for (const line of input.lines) {
      if (line.orderLineId === null) continue;
      const orderLine = orderLineById.get(line.orderLineId);
      if (!orderLine) throw new ReceivingContractError('ORDER_LINE_NOT_FOUND');
      if (
        orderLine.productId !== line.productId ||
        orderLine.variantId !== line.variantId
      )
        throw new ReceivingContractError('RECEIPT_LINE_PRODUCT_MISMATCH');
    }

    // 5. Stock locks in journal order, then read the locked state.
    const productIds = [...new Set(input.lines.map((l) => l.productId))].sort();
    await this.writer.lockStock(productIds);
    const variantIds = [
      ...new Set(
        input.lines.flatMap((l) => (l.variantId ? [l.variantId] : [])),
      ),
    ];
    const [products, variants, lots] = await Promise.all([
      tx.product.findMany({
        where: { tenantId, id: { in: productIds } },
        select: {
          id: true,
          name: true,
          type: true,
          unit: true,
          useStock: true,
          useLotsAndExpirations: true,
          hasVariants: true,
          quantity: true,
          ivaRate: true,
          iepsRate: true,
          purchaseNetCostCents: true,
          quantityScale: true,
        },
      }),
      tx.variant.findMany({
        where: { tenantId, id: { in: variantIds } },
        select: {
          id: true,
          productId: true,
          name: true,
          quantity: true,
          purchaseNetCostCents: true,
        },
      }),
      tx.lot.findMany({
        where: { tenantId, productId: { in: productIds } },
        select: {
          id: true,
          productId: true,
          lotNumber: true,
          quantity: true,
          expirationDate: true,
        },
      }),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));
    const variantById = new Map(variants.map((v) => [v.id, v]));
    const lotByKey = new Map(
      lots.map((lot) => [`${lot.productId}\n${lot.lotNumber}`, lot]),
    );

    // 6. Validate and plan every line before writing anything.
    interface PlannedLot {
      position: number;
      key: string;
      existingId: string | null;
      lotNumber: string;
      expirationDate: string;
      manufactureDate: string | null;
      quantity: number;
    }
    interface PlannedLine {
      id: string;
      position: number;
      input: ReceiptInput['lines'][number];
      /** bulk-selling / T3 (S7): 1000 = `quantity` / lots in grams. */
      quantityScale: number;
      /** Base units received (grams / millilitres on a bulk line). */
      quantity: number;
      /** The received quantity in the order's unit (kg / l on bulk). */
      orderQuantity: string;
      product: (typeof products)[number];
      variant: (typeof variants)[number] | null;
      stockApplied: boolean;
      lots: PlannedLot[];
      unitCostNetCents: number;
      subtotalCents: number;
      taxCents: number;
      policy: CostPolicy;
      previousCostNetCents: number;
      newCostNetCents: number;
      overReceiptQuantity: number;
    }
    interface CostBucket {
      kind: 'PRODUCT' | 'VARIANT';
      id: string;
      product: (typeof products)[number];
      cost: number;
      onHand: number;
      dirty: boolean;
    }
    const costBuckets = new Map<string, CostBucket>();
    const plannedLotKeys = new Map<string, PlannedLot>();
    const planned: PlannedLine[] = [];
    let subtotal = BigInt(0);
    let tax = BigInt(0);
    const stockTotals = new Map<string, number>();
    const bump = (key: string, base: number, delta: number) => {
      const next = (stockTotals.get(key) ?? base) + delta;
      if (next > MAX_RECEIPT_INT) throw new ReceivingContractError('MALFORMED');
      stockTotals.set(key, next);
    };

    input.lines.forEach((line, position) => {
      const product = productById.get(line.productId);
      if (!product) throw new ReceivingContractError('NOT_FOUND');
      let variant: (typeof variants)[number] | null = null;
      if (line.variantId !== null) {
        variant = variantById.get(line.variantId) ?? null;
        if (!variant || variant.productId !== product.id)
          throw new ReceivingContractError('NOT_FOUND');
      } else if (product.hasVariants) {
        throw new ReceivingContractError('RECEIPT_VARIANT_REQUIRED');
      }
      const stockApplied = product.type === 'PRODUCT' && product.useStock;
      const lotsEnabled =
        stockApplied &&
        product.useLotsAndExpirations &&
        !product.hasVariants &&
        variant === null;
      // bulk-selling / T3 (S7): a bulk product receives kg / l (≤ 3
      // decimals, parsed by the contract) stored as grams / millilitres;
      // every other product still takes whole units only.
      const quantityScale = product.quantityScale === 1000 ? 1000 : 1;
      const toBase = (value: number) => baseQuantity(value, quantityScale);
      const lineQuantity = toBase(line.quantity);
      const lotQuantities = (line.lots ?? []).map((lot) =>
        toBase(lot.quantity),
      );
      if (lotsEnabled) {
        if (line.lots === null)
          throw new ReceivingContractError('LOTS_REQUIRED');
        const sum = lotQuantities.reduce((total, lot) => total + lot, 0);
        if (sum !== lineQuantity)
          throw new ReceivingContractError('LOTS_QUANTITY_MISMATCH');
      } else if (line.lots !== null) {
        throw new ReceivingContractError('LOTS_NOT_ENABLED');
      }

      // Over-receipt against the pending quantity of the order line (S4).
      let overReceiptQuantity = 0;
      const orderQuantity = toDisplay(lineQuantity, quantityScale);
      if (line.orderLineId !== null) {
        const orderLine = orderLineById.get(line.orderLineId)!;
        const ordered = orderLine.orderedQuantity ?? '0';
        if (quantityScale === 1 && !isWhole(ordered))
          throw new ReceivingContractError(
            'RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED',
          );
        const done = addDecimals(
          orderLine.receivedQuantity,
          orderLine.closedQuantity,
        );
        const pending = subtractDecimalsFloor(ordered, done);
        const quantity = orderQuantity;
        if (compareDecimals(quantity, pending) > 0) {
          overReceiptQuantity = baseQuantity(
            Number(subtractDecimalsFloor(quantity, pending)),
            quantityScale,
          );
          if (settings.overReceiptPolicy === 'BLOCK')
            throw new ReceivingContractError('OVER_RECEIPT_BLOCKED');
          if (
            settings.overReceiptPolicy === 'ALLOW_WITH_NOTE' &&
            line.overReceiptNote === null
          )
            throw new ReceivingContractError('OVER_RECEIPT_NOTE_REQUIRED');
          // Tolerance is on the ORDERED quantity: everything received on the
          // line (all ACTIVE receipts) ≤ ordered × (1 + pct / 100).
          if (
            settings.overReceiptPolicy === 'ALLOW_WITH_TOLERANCE' &&
            compareDecimals(
              multiplyDecimals(
                addDecimals(orderLine.receivedQuantity, quantity),
                '100',
              ),
              multiplyDecimals(
                ordered,
                String(100 + settings.overReceiptTolerancePercent),
              ),
            ) > 0
          )
            throw new ReceivingContractError('OVER_RECEIPT_TOLERANCE_EXCEEDED');
        }
      }

      // Lots: an existing lot number adds to that lot; its expiry must match.
      const plannedLots: PlannedLot[] = (line.lots ?? []).map(
        (lot, lotPosition) => {
          const lotQuantity = lotQuantities[lotPosition];
          const key = `${product.id}\n${lot.lotNumber}`;
          const existing = lotByKey.get(key);
          if (
            existing &&
            isoDay(existing.expirationDate) !== lot.expirationDate
          )
            throw new ReceivingContractError('LOT_EXPIRATION_MISMATCH');
          const earlier = plannedLotKeys.get(key);
          if (earlier && earlier.expirationDate !== lot.expirationDate)
            throw new ReceivingContractError('LOT_EXPIRATION_MISMATCH');
          const entry: PlannedLot = {
            position: lotPosition,
            key,
            existingId: existing?.id ?? null,
            lotNumber: lot.lotNumber,
            expirationDate: lot.expirationDate,
            manufactureDate: lot.manufactureDate,
            quantity: lotQuantity,
          };
          if (!earlier) plannedLotKeys.set(key, entry);
          bump(`L:${key}`, existing?.quantity ?? 0, lotQuantity);
          return entry;
        },
      );
      if (stockApplied) {
        if (variant) bump(`V:${variant.id}`, variant.quantity, lineQuantity);
        else bump(`P:${product.id}`, product.quantity, lineQuantity);
      }

      // Cost (doc 69 §4): net per unit (per kg / l on a bulk line, the
      // line amount on the kg quantity), then the bucket policy with on-hand
      // and received both in base units.
      const tenths = taxTenths(
        IvaRate.fromPersistence(product.ivaRate).percentage,
        IepsRate.fromPersistence(product.iepsRate).percentage,
      );
      const amounts = receiptLineAmounts(
        line.unitCost.amount,
        line.unitCost.taxBasis,
        tenths,
        orderQuantity,
      );
      const unitCostNetCents = checkedInt(amounts.unitCostNetCents);
      const subtotalCents = checkedInt(amounts.subtotalCents);
      const taxCents = checkedInt(amounts.taxCents);
      subtotal += amounts.subtotalCents;
      tax += amounts.taxCents;
      const policy =
        line.costPolicy ?? input.costPolicy ?? settings.defaultCostPolicy;
      const bucketKey = variant ? `V:${variant.id}` : `P:${product.id}`;
      let bucket = costBuckets.get(bucketKey);
      if (!bucket) {
        bucket = {
          kind: variant ? 'VARIANT' : 'PRODUCT',
          id: variant ? variant.id : product.id,
          product,
          cost: variant
            ? (variant.purchaseNetCostCents ?? product.purchaseNetCostCents)
            : product.purchaseNetCostCents,
          onHand: !stockApplied
            ? 0
            : variant
              ? variant.quantity
              : product.quantity,
          dirty: false,
        };
        costBuckets.set(bucketKey, bucket);
      }
      const previousCostNetCents = bucket.cost;
      const newCostNetCents = checkedInt(
        nextNetCost(
          policy,
          previousCostNetCents,
          bucket.onHand,
          lineQuantity,
          unitCostNetCents,
        ),
      );
      bucket.cost = newCostNetCents;
      if (stockApplied) bucket.onHand += lineQuantity;
      if (policy !== 'KEEP') bucket.dirty = true;

      planned.push({
        id: randomUUID(),
        position,
        input: line,
        quantityScale,
        quantity: lineQuantity,
        orderQuantity,
        product,
        variant,
        stockApplied,
        lots: plannedLots,
        unitCostNetCents,
        subtotalCents,
        taxCents,
        policy,
        previousCostNetCents,
        newCostNetCents,
        overReceiptQuantity,
      });
    });
    const subtotalCents = checkedInt(subtotal);
    const taxCents = checkedInt(tax);
    const totalCents = checkedInt(subtotal + tax);
    if (settings.nextFolioNumber >= MAX_RECEIPT_INT)
      throw new ReceivingContractError('MALFORMED');

    // 7. Writes. Lots first (created empty, like products.addLot), then the
    // receipt, the journal entry, costs and the order.
    const createdLotIds = new Map<string, string>();
    for (const lot of plannedLotKeys.values()) {
      if (lot.existingId !== null) continue;
      const created = await tx.lot.create({
        data: {
          tenantId,
          productId: lot.key.split('\n')[0],
          lotNumber: lot.lotNumber,
          quantity: 0,
          expirationDate: utcDay(lot.expirationDate),
          manufactureDate: lot.manufactureDate
            ? utcDay(lot.manufactureDate)
            : null,
        },
        select: { id: true },
      });
      createdLotIds.set(lot.key, created.id);
    }
    const lotIdOf = (lot: PlannedLot) =>
      lot.existingId ?? createdLotIds.get(lot.key)!;

    const receiptId = randomUUID();
    const folio = `${settings.folioPrefix}${settings.nextFolioNumber}`;
    await createReceiptRow(tx, {
      data: {
        id: receiptId,
        tenantId,
        folio,
        folioPrefix: settings.folioPrefix,
        folioNumber: settings.nextFolioNumber,
        orderId: order?.id ?? null,
        supplierId: supplier.id,
        supplierDisplaySnapshot: {
          id: supplier.id,
          displayName: supplier.displayName,
        },
        supplierInvoiceNumber: input.supplierInvoiceNumber,
        receivedAt: input.receivedAt ? new Date(input.receivedAt) : ctx.now,
        note: input.note,
        costPolicy: input.costPolicy,
        paymentStatus: input.payment.status,
        paymentDueDate: input.payment.dueDate
          ? utcDay(input.payment.dueDate)
          : null,
        subtotalCents,
        taxCents,
        totalCents,
        createdByActorId: ctx.actorId,
        createdByDisplayName: ctx.actorName,
      },
    });
    await tx.procurementGoodsReceiptLine.createMany({
      data: planned.map((line) => ({
        id: line.id,
        tenantId,
        receiptId,
        position: line.position,
        orderLineId: line.input.orderLineId,
        outsideOrder: line.input.orderLineId === null,
        productId: line.product.id,
        variantId: line.variant?.id ?? null,
        productName: line.product.name,
        variantName: line.variant?.name ?? null,
        unitSnapshot: line.product.unit,
        quantity: line.quantity,
        quantityScale: line.quantityScale,
        unitCostAmount: line.input.unitCost.amount,
        unitCostTaxBasis: line.input.unitCost.taxBasis,
        unitCostNetCents: line.unitCostNetCents,
        costPolicyApplied: line.policy,
        previousCostNetCents: line.previousCostNetCents,
        newCostNetCents: line.newCostNetCents,
        subtotalCents: line.subtotalCents,
        taxCents: line.taxCents,
        overReceiptQuantity: line.overReceiptQuantity,
        overReceiptNote: line.input.overReceiptNote,
        stockApplied: line.stockApplied,
      })),
    });
    const lotRows = planned.flatMap((line) =>
      line.lots.map((lot) => ({
        tenantId,
        receiptLineId: line.id,
        position: lot.position,
        lotId: lotIdOf(lot),
        lotNumber: lot.lotNumber,
        expirationDate: utcDay(lot.expirationDate),
        manufactureDate: lot.manufactureDate
          ? utcDay(lot.manufactureDate)
          : null,
        quantity: lot.quantity,
        lotCreated:
          lot.existingId === null && plannedLotKeys.get(lot.key) === lot,
      })),
    );
    if (lotRows.length)
      await tx.procurementGoodsReceiptLot.createMany({ data: lotRows });
    await tx.procurementReceivingSettings.update({
      where: { tenantId },
      data: { nextFolioNumber: settings.nextFolioNumber + 1 },
    });

    const changes: StockChange[] = planned.flatMap((line): StockChange[] => {
      if (!line.stockApplied) return [];
      if (line.variant)
        return [
          {
            bucket: {
              kind: 'VARIANT',
              productId: line.product.id,
              variantId: line.variant.id,
            },
            delta: line.quantity,
          },
        ];
      if (line.lots.length)
        return line.lots.map((lot) => ({
          bucket: {
            kind: 'LOT',
            productId: line.product.id,
            lotId: lotIdOf(lot),
          },
          delta: lot.quantity,
        }));
      return [
        {
          bucket: { kind: 'PRODUCT_UNTRACKED', productId: line.product.id },
          delta: line.quantity,
        },
      ];
    });
    let movements: AppliedStockMovement[] = [];
    if (changes.length) {
      movements = await this.writer.apply(
        changes,
        {
          type: 'PURCHASE_RECEIPT',
          groupType: 'PURCHASE_RECEIPT',
          groupId: receiptId,
          actor: { id: ctx.actorId, displayName: ctx.actorName },
          note: folio,
        },
        ctx.now,
      );
      await this.crossing.record(movements);
    }

    for (const bucket of costBuckets.values()) {
      if (!bucket.dirty) continue;
      if (bucket.kind === 'VARIANT') {
        await tx.variant.updateMany({
          where: { tenantId, id: bucket.id },
          data: { purchaseNetCostCents: bucket.cost },
        });
      } else {
        // NET/GROSS mode is kept; the gross value is derived from the net.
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

    if (order) {
      const received = new Map<string, string>();
      for (const line of planned)
        if (line.input.orderLineId !== null)
          received.set(line.input.orderLineId, line.orderQuantity);
      const nextLines = orderLines.map((line) => {
        const quantity = received.get(line.lineId);
        return quantity === undefined
          ? line
          : {
              ...line,
              receivedQuantity: addDecimals(line.receivedQuantity, quantity),
            };
      });
      for (const line of nextLines) {
        if (!received.has(line.lineId)) continue;
        await tx.procurementPurchaseOrderLine.updateMany({
          where: { tenantId, orderId: order.id, lineId: line.lineId },
          data: { receivedQuantity: line.receivedQuantity },
        });
      }
      const allDone = nextLines.every(
        (line) =>
          compareDecimals(
            addDecimals(line.receivedQuantity, line.closedQuantity),
            line.orderedQuantity ?? '0',
          ) >= 0,
      );
      await this.advanceOrder(ctx, order, nextLines, supplier.version, {
        operation: 'RECEIVE',
        data: { status: allDone ? 'RECEIVED' : 'PARTIALLY_RECEIVED' },
      });
    }

    const row = await tx.procurementGoodsReceipt.findFirstOrThrow({
      where: { tenantId, id: receiptId },
      include: RECEIPT_INCLUDE,
    });
    return { body: buildGoodsReceipt(row), resourceId: receiptId };
  }

  // ---------------------------------------------------------------------------
  // Reverse a receipt (doc 69 §3.2, S8)
  // ---------------------------------------------------------------------------

  /**
   * Removes everything the receipt put in, bucket by bucket, as
   * PURCHASE_RECEIPT_REVERSAL rows (group PURCHASE_RECEIPT, groupId = receipt
   * id). Never leaves stock negative: "available" is the bucket's journaled
   * `quantity`, which already excludes units held for backorders
   * (BACKORDER_RESERVE takes them out), so reserved units count as consumed.
   * A bucket that vanished (product, variant or lot deleted) or a product that
   * stopped tracking stock has 0 available. Any shortage → 409
   * RECEIPT_STOCK_CONSUMED listing all of them, before the first write.
   *
   * Costs are not reverted. Lots stay (even at 0). The order subtracts what
   * the receipt received and recomputes its status; a CLOSED order stays
   * CLOSED and the quantity that would become pending is closed too.
   */
  private async reverse(
    ctx: CommandContext,
    id: string,
    input: ReverseReceiptInput,
  ): Promise<{ body: ReversedGoodsReceipt; resourceId: string }> {
    const { tx, tenantId } = ctx;

    // 1. Order row first (orderId is immutable, so an unlocked read finds it).
    const head = await tx.procurementGoodsReceipt.findFirst({
      where: { tenantId, id },
      select: { orderId: true },
    });
    if (!head) throw new ReceivingContractError('NOT_FOUND');
    const order =
      head.orderId === null
        ? null
        : await this.lockOrder(tx, tenantId, head.orderId);

    // 2. Receipt row.
    const locked = await tx.$queryRaw<
      { id: string; status: 'ACTIVE' | 'REVERSED'; version: number }[]
    >(Prisma.sql`
      SELECT r."id", r."status", r."version" FROM "procurement_goods_receipts" r
      WHERE r."tenantId" = ${tenantId} AND r."id" = ${id} FOR UPDATE OF r`);
    if (!locked[0]) throw new ReceivingContractError('NOT_FOUND');
    if (locked[0].status === 'REVERSED')
      throw new ReceivingContractError('RECEIPT_ALREADY_REVERSED');
    if (
      locked[0].version !== input.expectedVersion ||
      locked[0].version >= MAX_RECEIPT_INT
    )
      throw new ReceivingContractError('VERSION_CONFLICT');
    const receipt = await tx.procurementGoodsReceipt.findFirstOrThrow({
      where: { tenantId, id },
      include: RECEIPT_INCLUDE,
    });
    const lines = [...receipt.lines].sort((a, b) => a.position - b.position);

    // 3. The buckets to empty, in receipt order (line, then lot position).
    interface Removal {
      bucket: StockChange['bucket'];
      key: string;
      required: number;
      /** bulk-selling / T3: the receipt line's scale (its movements'). */
      scale: number;
      /** Unit of `scale` (line snapshot, then the current product's). */
      unit: string;
    }
    const removals = new Map<string, Removal>();
    let scale = 1;
    let unit = '';
    const remove = (bucket: StockChange['bucket'], quantity: number) => {
      const key =
        bucket.kind === 'VARIANT'
          ? `V:${bucket.variantId}`
          : bucket.kind === 'LOT'
            ? `L:${bucket.lotId}`
            : `P:${bucket.productId}`;
      const entry = removals.get(key);
      if (entry) entry.required += quantity;
      else removals.set(key, { bucket, key, required: quantity, scale, unit });
    };
    for (const line of lines) {
      if (!line.stockApplied) continue;
      scale = line.quantityScale;
      unit = line.unitSnapshot;
      if (line.variantId !== null)
        remove(
          {
            kind: 'VARIANT',
            productId: line.productId,
            variantId: line.variantId,
          },
          line.quantity,
        );
      else if (line.lots.length)
        for (const lot of [...line.lots].sort(
          (a, b) => a.position - b.position,
        ))
          remove(
            { kind: 'LOT', productId: line.productId, lotId: lot.lotId },
            lot.quantity,
          );
      else
        remove(
          { kind: 'PRODUCT_UNTRACKED', productId: line.productId },
          line.quantity,
        );
    }

    // 4. Stock locks (journal order), then availability under them.
    const productIds = [
      ...new Set([...removals.values()].map((r) => r.bucket.productId)),
    ].sort();
    if (productIds.length) {
      await this.writer.lockStock(productIds);
      const [products, variants, lots] = await Promise.all([
        tx.product.findMany({
          where: { tenantId, id: { in: productIds } },
          select: {
            id: true,
            quantity: true,
            useStock: true,
            hasVariants: true,
            quantityScale: true,
            unit: true,
          },
        }),
        tx.variant.findMany({
          where: { tenantId, productId: { in: productIds } },
          select: { id: true, productId: true, quantity: true },
        }),
        tx.lot.findMany({
          where: { tenantId, productId: { in: productIds } },
          select: { id: true, productId: true, quantity: true },
        }),
      ]);
      const productById = new Map(products.map((p) => [p.id, p]));
      // bulk-selling / T3 (S7): a product converted since the receipt gives
      // back the received quantity in its CURRENT scale (2 units → 2000 g);
      // grams that are not whole units cannot go back → 409, nothing changes.
      for (const removal of removals.values()) {
        const current = productById.get(removal.bucket.productId);
        if (!current) continue;
        removal.unit = current.unit;
        if (current.quantityScale === removal.scale) continue;
        const rescaled =
          current.quantityScale > removal.scale
            ? removal.required * (current.quantityScale / removal.scale)
            : removal.required / (removal.scale / current.quantityScale);
        if (!Number.isSafeInteger(rescaled) || rescaled > MAX_RECEIPT_INT)
          throw new ReceivingContractError('RECEIPT_SCALE_MISMATCH');
        removal.required = rescaled;
        removal.scale = current.quantityScale;
      }
      const available = (bucket: StockChange['bucket']): number => {
        const product = productById.get(bucket.productId);
        if (!product || !product.useStock) return 0;
        const own = lots.filter((lot) => lot.productId === product.id);
        if (bucket.kind === 'VARIANT') {
          const variant = variants.find(
            (v) => v.id === bucket.variantId && v.productId === product.id,
          );
          return Math.max(variant?.quantity ?? 0, 0);
        }
        if (product.hasVariants) return 0;
        if (bucket.kind === 'LOT')
          return Math.max(
            own.find((lot) => lot.id === bucket.lotId)?.quantity ?? 0,
            0,
          );
        return Math.max(
          product.quantity - own.reduce((sum, lot) => sum + lot.quantity, 0),
          0,
        );
      };
      const shortages: ReceivingErrorDetails['shortages'] = [];
      for (const removal of removals.values()) {
        const free = available(removal.bucket);
        if (free < removal.required)
          shortages.push(shortageOf(removal, removal.required, free));
      }
      if (shortages.length)
        throw new ReceivingContractError('RECEIPT_STOCK_CONSUMED', {
          shortages,
        });
    }

    // 5. The order: subtract what this receipt received, recompute status.
    let orderPlan: {
      order: ProcurementPurchaseOrder;
      lines: ProcurementPurchaseOrderLine[];
      changed: Set<string>;
      status: ProcurementPurchaseOrder['status'];
    } | null = null;
    if (order) {
      const orderLines = await tx.procurementPurchaseOrderLine.findMany({
        where: { tenantId, orderId: order.id },
        orderBy: { position: 'asc' },
      });
      const returned = new Map<string, string>();
      for (const line of lines)
        if (line.orderLineId !== null)
          returned.set(
            line.orderLineId,
            addDecimals(
              returned.get(line.orderLineId) ?? '0',
              toDisplay(line.quantity, line.quantityScale),
            ),
          );
      const closed = order.status === 'CLOSED';
      const changed = new Set<string>();
      const nextLines = orderLines.map((line) => {
        const quantity = returned.get(line.lineId);
        if (quantity === undefined) return line;
        changed.add(line.lineId);
        const receivedQuantity = subtractDecimalsFloor(
          line.receivedQuantity,
          quantity,
        );
        if (!closed) return { ...line, receivedQuantity };
        // CLOSED stays CLOSED: what would be pending again is closed too.
        const reopened = subtractDecimalsFloor(
          line.orderedQuantity ?? '0',
          addDecimals(receivedQuantity, line.closedQuantity),
        );
        return reopened === '0'
          ? { ...line, receivedQuantity }
          : {
              ...line,
              receivedQuantity,
              closedQuantity: addDecimals(line.closedQuantity, reopened),
              lineCloseReason: line.lineCloseReason ?? order.closeReason,
            };
      });
      let status = order.status;
      if (!closed) {
        const others = await tx.procurementGoodsReceipt.count({
          where: {
            tenantId,
            orderId: order.id,
            status: 'ACTIVE',
            id: { not: id },
          },
        });
        const allDone = nextLines.every(
          (line) =>
            compareDecimals(
              addDecimals(line.receivedQuantity, line.closedQuantity),
              line.orderedQuantity ?? '0',
            ) >= 0,
        );
        status =
          others === 0
            ? 'CONFIRMED'
            : allDone
              ? 'RECEIVED'
              : 'PARTIALLY_RECEIVED';
      }
      orderPlan = { order, lines: nextLines, changed, status };
    }

    // 6. Writes: stock, receipt, order.
    const changes: StockChange[] = [...removals.values()].map((removal) => ({
      bucket: removal.bucket,
      delta: -removal.required,
    }));
    if (changes.length) {
      let movements: AppliedStockMovement[];
      try {
        movements = await this.writer.apply(
          changes,
          {
            type: 'PURCHASE_RECEIPT_REVERSAL',
            groupType: 'PURCHASE_RECEIPT',
            groupId: id,
            actor: { id: ctx.actorId, displayName: ctx.actorName },
            note: receipt.folio,
          },
          ctx.now,
        );
      } catch (error) {
        // Safety net (e.g. a product total below its lots): same contract.
        if (!(error instanceof InsufficientStockError)) throw error;
        throw new ReceivingContractError('RECEIPT_STOCK_CONSUMED', {
          shortages: [shortageFromError(error, [...removals.values()])],
        });
      }
      await this.crossing.record(movements);
    }

    const updated = await tx.procurementGoodsReceipt.updateMany({
      where: { tenantId, id, version: input.expectedVersion, status: 'ACTIVE' },
      data: {
        status: 'REVERSED',
        // Doc 69 §3.2: an OWED payment is voided (no longer supplier debt;
        // the amount stays as totalCents). PAID stays PAID → refundDue.
        ...(receipt.paymentStatus === 'OWED'
          ? { paymentStatus: 'VOID' as const, paymentDueDate: null }
          : {}),
        reversedAt: ctx.now,
        reversedByDisplayName: ctx.actorName,
        reverseReason: input.reason,
        version: { increment: 1 },
      },
    });
    if (updated.count !== 1)
      throw new ReceivingContractError('VERSION_CONFLICT');

    if (orderPlan) {
      for (const line of orderPlan.lines) {
        if (!orderPlan.changed.has(line.lineId)) continue;
        await tx.procurementPurchaseOrderLine.updateMany({
          where: { tenantId, orderId: orderPlan.order.id, lineId: line.lineId },
          data: {
            receivedQuantity: line.receivedQuantity,
            closedQuantity: line.closedQuantity,
            lineCloseReason: line.lineCloseReason,
          },
        });
      }
      const suppliers =
        orderPlan.order.supplierId === null
          ? []
          : await tx.$queryRaw<{ version: number }[]>(Prisma.sql`
            SELECT s."version" FROM "procurement_suppliers" s
            WHERE s."tenantId" = ${tenantId}
              AND s."id" = ${orderPlan.order.supplierId}`);
      await this.advanceOrder(
        ctx,
        orderPlan.order,
        orderPlan.lines,
        suppliers[0]?.version ?? null,
        {
          operation: 'RECEIPT_REVERSAL',
          data:
            orderPlan.status === orderPlan.order.status
              ? {}
              : { status: orderPlan.status },
        },
      );
    }

    const row = await tx.procurementGoodsReceipt.findFirstOrThrow({
      where: { tenantId, id },
      include: RECEIPT_INCLUDE,
    });
    return {
      body: { ...buildGoodsReceipt(row), costReverted: false },
      resourceId: id,
    };
  }

  // ---------------------------------------------------------------------------
  // Payment status (doc 69 §3.3)
  // ---------------------------------------------------------------------------

  private async pay(
    ctx: CommandContext,
    id: string,
    input: PaymentInput,
  ): Promise<{ body: GoodsReceipt; resourceId: string }> {
    const { tx, tenantId } = ctx;
    const rows = await tx.$queryRaw<
      { id: string; status: 'ACTIVE' | 'REVERSED'; version: number }[]
    >(
      Prisma.sql`
        SELECT r."id", r."status", r."version" FROM "procurement_goods_receipts" r
        WHERE r."tenantId" = ${tenantId} AND r."id" = ${id} FOR UPDATE OF r`,
    );
    if (!rows[0]) throw new ReceivingContractError('NOT_FOUND');
    // The payment of a reversed receipt is frozen (VOID or PAID + refundDue);
    // like the reversal, this wins over a stale version.
    if (rows[0].status === 'REVERSED')
      throw new ReceivingContractError('RECEIPT_ALREADY_REVERSED');
    if (
      rows[0].version !== input.expectedVersion ||
      rows[0].version >= MAX_RECEIPT_INT
    )
      throw new ReceivingContractError('VERSION_CONFLICT');
    await tx.procurementGoodsReceipt.updateMany({
      where: { tenantId, id, version: input.expectedVersion },
      data: {
        paymentStatus: input.status,
        // Omitted (undefined) keeps the current due date; null clears it.
        ...(input.dueDate === undefined
          ? {}
          : {
              paymentDueDate: input.dueDate ? utcDay(input.dueDate) : null,
            }),
        version: { increment: 1 },
      },
    });
    const row = await tx.procurementGoodsReceipt.findFirstOrThrow({
      where: { tenantId, id },
      include: RECEIPT_INCLUDE,
    });
    return { body: buildGoodsReceipt(row), resourceId: id };
  }

  // ---------------------------------------------------------------------------
  // Close short (doc 69 §2, S5)
  // ---------------------------------------------------------------------------

  private async close(
    ctx: CommandContext,
    orderId: string,
    input: CloseOrderInput,
  ): Promise<{ body: PurchaseOrder; resourceId: string }> {
    const { tx, tenantId } = ctx;
    const order = await this.lockOrder(tx, tenantId, orderId);
    if (
      order.version !== input.expectedVersion ||
      order.version >= MAX_RECEIPT_INT
    )
      throw new ReceivingContractError('VERSION_CONFLICT');
    if (!CLOSABLE.has(order.status))
      throw new ReceivingContractError('ORDER_STATE_CONFLICT');
    const lines = await tx.procurementPurchaseOrderLine.findMany({
      where: { tenantId, orderId },
      orderBy: { position: 'asc' },
    });
    const known = new Set(lines.map((line) => line.lineId));
    if (input.lineIds?.some((lineId) => !known.has(lineId)))
      throw new ReceivingContractError('ORDER_LINE_NOT_FOUND');
    const targets = new Set(input.lineIds ?? known);
    const pendingOf = (line: ProcurementPurchaseOrderLine) =>
      subtractDecimalsFloor(
        line.orderedQuantity ?? '0',
        addDecimals(line.receivedQuantity, line.closedQuantity),
      );
    const nextLines = lines.map((line) => {
      const pending = pendingOf(line);
      if (!targets.has(line.lineId) || pending === '0') return line;
      return {
        ...line,
        closedQuantity: addDecimals(line.closedQuantity, pending),
        lineCloseReason: input.reason,
      };
    });
    for (const [index, line] of nextLines.entries()) {
      if (line === lines[index]) continue;
      await tx.procurementPurchaseOrderLine.updateMany({
        where: { tenantId, orderId, lineId: line.lineId },
        data: {
          closedQuantity: line.closedQuantity,
          lineCloseReason: line.lineCloseReason,
        },
      });
    }
    const closesOrder =
      input.lineIds === null ||
      nextLines.every((line) => pendingOf(line) === '0');
    const suppliers =
      order.supplierId === null
        ? []
        : await tx.$queryRaw<{ version: number }[]>(Prisma.sql`
          SELECT s."version" FROM "procurement_suppliers" s
          WHERE s."tenantId" = ${tenantId} AND s."id" = ${order.supplierId}`);
    const body = await this.advanceOrder(
      ctx,
      order,
      nextLines,
      suppliers[0]?.version ?? null,
      {
        operation: 'CLOSE',
        data: closesOrder
          ? {
              status: 'CLOSED',
              closedAt: ctx.now,
              closedByDisplayName: ctx.actorName,
              closeReason: input.reason,
            }
          : {},
      },
    );
    return { body, resourceId: orderId };
  }

  // ---------------------------------------------------------------------------
  // Settings (doc 69 §3.4)
  // ---------------------------------------------------------------------------

  private async saveSettings(
    ctx: CommandContext,
    input: ReceivingSettingsInput,
  ): Promise<{ body: ReceivingSettings; resourceId: string }> {
    const { tx, tenantId } = ctx;
    const current = await lockSettings(tx, tenantId);
    if (
      current.version !== input.expectedVersion ||
      current.version >= MAX_RECEIPT_INT
    )
      throw new ReceivingContractError('VERSION_CONFLICT');
    // The sequence prefix + n (n >= nextFolioNumber) may never re-issue an
    // existing folio string, whatever prefix issued it (gr_folio_key is on
    // the composed folio; legacy prefixes may end in a digit). The prefix is
    // [A-Za-z0-9-] only, so it is safe inside LIKE.
    const start = input.folioPrefix.length + 1;
    const clash = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT r."id" FROM "procurement_goods_receipts" r
      WHERE r."tenantId" = ${tenantId}
        AND r."folio" LIKE ${`${input.folioPrefix}%`}
        AND substring(r."folio" FROM ${start}::int) ~ '^[1-9][0-9]*$'
        AND substring(r."folio" FROM ${start}::int)::numeric
          >= ${input.nextFolioNumber}
      LIMIT 1`);
    if (clash.length) throw new ReceivingContractError('FOLIO_NUMBER_IN_USE');
    const row = await tx.procurementReceivingSettings.update({
      where: { tenantId },
      data: {
        folioPrefix: input.folioPrefix,
        nextFolioNumber: input.nextFolioNumber,
        overReceiptPolicy: input.overReceiptPolicy,
        overReceiptTolerancePercent: input.overReceiptTolerancePercent,
        defaultCostPolicy: input.defaultCostPolicy,
        version: { increment: 1 },
      },
    });
    return { body: buildReceivingSettings(row), resourceId: tenantId };
  }

  // ---------------------------------------------------------------------------
  // Shared order helpers
  // ---------------------------------------------------------------------------

  private async lockOrder(
    tx: Tx,
    tenantId: string,
    orderId: string,
  ): Promise<ProcurementPurchaseOrder> {
    const rows = await tx.$queryRaw<ProcurementPurchaseOrder[]>(Prisma.sql`
      SELECT o.* FROM "procurement_purchase_orders" o
      WHERE o."tenantId" = ${tenantId} AND o."id" = ${orderId}
      FOR UPDATE OF o`);
    if (!rows[0]) throw new ReceivingContractError('NOT_FOUND');
    return rows[0];
  }

  /**
   * Bumps the order version under its lock, writes the RECEIVE/CLOSE/
   * RECEIPT_REVERSAL audit
   * (every version keeps a matching audit, which PO commands rely on) and
   * returns the order wire object built from the stored lines.
   */
  private async advanceOrder(
    ctx: CommandContext,
    order: ProcurementPurchaseOrder,
    lines: ProcurementPurchaseOrderLine[],
    supplierVersion: number | null,
    change: {
      operation: 'RECEIVE' | 'CLOSE' | 'RECEIPT_REVERSAL';
      data: Prisma.ProcurementPurchaseOrderUpdateManyMutationInput;
    },
  ): Promise<PurchaseOrder> {
    const { tx, tenantId } = ctx;
    if (order.version >= MAX_RECEIPT_INT)
      throw new ReceivingContractError('VERSION_CONFLICT');
    const changed = await tx.procurementPurchaseOrder.updateMany({
      where: { tenantId, id: order.id, version: order.version },
      data: { ...change.data, version: { increment: 1 } },
    });
    if (changed.count !== 1)
      throw new ReceivingContractError('VERSION_CONFLICT');
    const row = await tx.procurementPurchaseOrder.findFirstOrThrow({
      where: { tenantId, id: order.id },
    });
    const before = await tx.procurementPurchaseOrderAudit.findFirstOrThrow({
      where: { tenantId, orderId: order.id, orderVersion: order.version },
    });
    const lineProducts = await readLiveLineProducts(
      tx,
      tenantId,
      lines.map((line) => line.productId),
    );
    const body = buildPurchaseOrder(
      row,
      supplierVersion,
      { lines },
      lineProducts,
    );
    await tx.procurementPurchaseOrderAudit.create({
      data: {
        tenantId,
        orderId: order.id,
        actorId: ctx.actorId,
        operation: change.operation,
        orderVersion: row.version,
        // SAFETY: the matching audit's afterSnapshot is the saved wire object.
        beforeSnapshot: before.afterSnapshot as Prisma.InputJsonObject,
        afterSnapshot: json(body),
      },
    });
    return body;
  }
}

/**
 * Inserts the receipt header. A stored setting can still point at a folio
 * another prefix already issued (legacy prefix ending in a digit): the
 * gr_folio_key violation is a 409 FOLIO_NUMBER_IN_USE, not a 500 (T3 M1).
 */
async function createReceiptRow(
  tx: Tx,
  args: { data: Prisma.ProcurementGoodsReceiptUncheckedCreateInput },
): Promise<void> {
  try {
    await tx.procurementGoodsReceipt.create({ ...args, select: { id: true } });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    )
      throw new ReceivingContractError('FOLIO_NUMBER_IN_USE');
    throw error;
  }
}

/**
 * Creates the sucursal row with its defaults if missing, then locks it.
 * Receipts take the folio under this lock; PUT applies its CAS under it.
 */
async function lockSettings(
  tx: Tx,
  tenantId: string,
): Promise<ProcurementReceivingSettings> {
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "procurement_receiving_settings" ("tenantId", "updatedAt")
    VALUES (${tenantId}, CURRENT_TIMESTAMP)
    ON CONFLICT ("tenantId") DO NOTHING`);
  const rows = await tx.$queryRaw<ProcurementReceivingSettings[]>(Prisma.sql`
    SELECT s.* FROM "procurement_receiving_settings" s
    WHERE s."tenantId" = ${tenantId} FOR UPDATE OF s`);
  if (!rows[0]) throw new ReceivingContractError('INTERNAL_ERROR');
  return rows[0];
}

type Shortage = ReceivingErrorDetails['shortages'][number];

interface ShortageSource {
  bucket: StockChange['bucket'];
  /** Base-unit scale of the quantities and its unit (display fields). */
  scale: number;
  unit: string;
}

function shortageOf(
  { bucket, scale, unit }: ShortageSource,
  required: number,
  available: number,
): Shortage {
  return {
    productId: bucket.productId,
    variantId: bucket.kind === 'VARIANT' ? bucket.variantId : null,
    lotId: bucket.kind === 'LOT' ? bucket.lotId : null,
    required,
    available,
    ...shortageDisplayFields(unit, scale, required, available),
  };
}

/** Maps a journal refusal back to the receipt bucket it hit. */
function shortageFromError(
  error: InsufficientStockError,
  removals: ReadonlyArray<ShortageSource & { required: number }>,
): Shortage {
  const match = removals.find(({ bucket }) =>
    bucket.kind === 'VARIANT'
      ? bucket.variantId === error.bucketId
      : bucket.kind === 'LOT'
        ? bucket.lotId === error.bucketId
        : bucket.productId === error.bucketId,
  );
  if (match && error.bucketKind !== 'PRODUCT')
    return shortageOf(match, error.requested, Math.max(error.available, 0));
  const productId = match?.bucket.productId ?? error.bucketId;
  // A product-total refusal: the scale of any removal of that product.
  const sibling =
    match ?? removals.find(({ bucket }) => bucket.productId === productId);
  const available = Math.max(error.available, 0);
  return {
    productId,
    variantId: null,
    lotId: null,
    required: error.requested,
    available,
    ...shortageDisplayFields(
      sibling?.unit ?? '',
      sibling?.scale ?? 1,
      error.requested,
      available,
    ),
  };
}
