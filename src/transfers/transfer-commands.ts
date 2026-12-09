import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type BranchTransferSettings } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import type {
  AppActions,
  AppSubjects,
} from '../auth/authorization/domain/permission';
import {
  allocateFefo,
  businessToday,
  isLotExpired,
} from '../inventory/domain/fefo-allocator';
import { InsufficientStockError } from '../inventory/domain/stock-journal.errors';
import type {
  AppliedStockMovement,
  StockChange,
} from '../inventory/domain/stock-journal.types';
import { StockJournalWriter } from '../inventory/infrastructure/stock-journal.writer';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { LowStockCrossing } from '../stock-alerts/infrastructure/low-stock-crossing.service';
import { requireTransferAuthority } from './transfer-authority';
import {
  hashTransferBody,
  MAX_TRANSFER_INT,
  parseTransferCancelInput,
  parseTransferDraftInput,
  parseTransferDraftUpdateInput,
  parseTransferId,
  parseTransferIdempotencyKey,
  parseTransferReceiveInput,
  parseTransferResolveInput,
  parseTransferSettingsInput,
  parseTransferVersionInput,
  TransferContractError,
  type Transfer,
  type TransferCancelInput,
  type TransferReceiveInput,
  type TransferResolveInput,
  type TransferDraftInput,
  type TransferDraftUpdateInput,
  type TransferScaleMismatchDetails,
  type TransferShortageDetails,
  type TransferLineInput,
  type TransferSettings,
  type TransferSettingsInput,
  type TransferVersionInput,
} from './transfer-contract';
import {
  buildTransferSettings,
  type TransferLineSnapshot,
} from './transfer-response';
import {
  asSource,
  findTransfer,
  lockTransfer,
  sourceFolioInUse,
  type LockedTransfer,
  type TransferLineData,
} from './transfer-scope';
import { TransferReceiver } from './transfer-receive';
import { presentTransfers } from './transfer-view';
import { baseQuantity, lineUnits } from './transfer-bulk';
import { rescaleDelta } from '../inventory/domain/sale-reversal';
import { shortageDisplayFields } from '../products/domain/bulk-quantity';

type Tx = Prisma.TransactionClient;
type Operation = Prisma.BranchTransferCommandCreateInput['operation'];
type Shortage = TransferShortageDetails['shortages'][number];
type ScaleMismatch = TransferScaleMismatchDetails['mismatches'][number];

export interface TransferCommandResult<T> {
  statusCode: 200 | 201 | 204;
  body: T;
}

interface CommandContext {
  tx: Tx;
  tenantId: string;
  actorId: string;
  actorName: string;
  now: Date;
}

const isoDay = (value: Date): string => value.toISOString().slice(0, 10);

function json(value: object): Prisma.InputJsonObject {
  // SAFETY: only server-built JSON wire objects cross this boundary.
  return value as unknown as Prisma.InputJsonObject;
}

/**
 * Branch transfer commands (doc 71 §3). CLS principal only; HTTP owns the raw
 * header checks and no-store. Every command runs in ONE owned ReadCommitted
 * transaction in the ACTIVE tenant only (S1: no cross-tenant transaction):
 * tenant SHARE → authority (grant edges FOR SHARE) → advisory idempotency
 * gate → stored-response replay → business locks.
 *
 * Business lock order: transfer row FOR UPDATE (transfer-scope.ts) →
 * transfer settings row FOR UPDATE (folio) → destination tenant FOR SHARE →
 * products FOR UPDATE (id asc) → lots → variants (`StockJournalWriter.
 * lockStock`) → backorder rows (the allocator, inside `apply`). T2's receive
 * takes the same transfer row first, so send / cancel / receive serialize:
 * transfer row (DESTINATION) → destination settings → copies → destination
 * stock (transfer-receive.ts).
 */
@Injectable()
export class TransferCommands {
  private readonly logger = new Logger(TransferCommands.name);
  private readonly businessTimezone: string;

  constructor(
    private readonly db: TenantPrismaService,
    private readonly cls: ClsService<TenantClsStore>,
    private readonly writer: StockJournalWriter,
    private readonly crossing: LowStockCrossing,
    private readonly receiver: TransferReceiver,
    config: ConfigService,
  ) {
    this.businessTimezone = config.get<string>(
      'PROMOTIONS_BUSINESS_TIMEZONE',
      'America/Mexico_City',
    );
  }

  createDraft(
    rawKey: unknown,
    body: unknown,
  ): Promise<TransferCommandResult<Transfer>> {
    return this.sanitized(() => {
      const input = parseTransferDraftInput(body);
      return this.execute(
        {
          operation: 'CREATE_DRAFT',
          target: 'collection',
          rawKey,
          input,
          statusCode: 201,
          grants: [['create', 'BranchTransfer']],
        },
        (ctx) => this.create(ctx, input),
      );
    });
  }

  updateDraft(
    rawId: unknown,
    rawKey: unknown,
    body: unknown,
  ): Promise<TransferCommandResult<Transfer>> {
    return this.sanitized(() => {
      const id = parseTransferId(rawId);
      const input = parseTransferDraftUpdateInput(body);
      return this.execute(
        {
          operation: 'UPDATE_DRAFT',
          target: id,
          rawKey,
          input,
          statusCode: 200,
          grants: [['create', 'BranchTransfer']],
        },
        (ctx) => this.replace(ctx, id, input),
      );
    });
  }

  deleteDraft(
    rawId: unknown,
    rawKey: unknown,
    body: unknown,
  ): Promise<TransferCommandResult<{ id: string; deleted: true }>> {
    return this.sanitized(() => {
      const id = parseTransferId(rawId);
      const input = parseTransferVersionInput(body);
      return this.execute(
        {
          operation: 'DELETE_DRAFT',
          target: id,
          rawKey,
          input,
          statusCode: 204,
          grants: [['create', 'BranchTransfer']],
        },
        (ctx) => this.remove(ctx, id, input),
      );
    });
  }

  send(
    rawId: unknown,
    rawKey: unknown,
    body: unknown,
  ): Promise<TransferCommandResult<Transfer>> {
    return this.sanitized(() => {
      const id = parseTransferId(rawId);
      const input = parseTransferVersionInput(body);
      return this.execute(
        {
          operation: 'SEND',
          target: id,
          rawKey,
          input,
          statusCode: 200,
          grants: [['send', 'BranchTransfer']],
        },
        (ctx) => this.dispatch(ctx, id, input),
      );
    });
  }

  cancel(
    rawId: unknown,
    rawKey: unknown,
    body: unknown,
  ): Promise<TransferCommandResult<Transfer>> {
    return this.sanitized(() => {
      const id = parseTransferId(rawId);
      const input = parseTransferCancelInput(body);
      return this.execute(
        {
          operation: 'CANCEL',
          target: id,
          rawKey,
          input,
          statusCode: 200,
          grants: [['cancel', 'BranchTransfer']],
        },
        (ctx) => this.recall(ctx, id, input),
      );
    });
  }

  /** T2 — doc 71 §10.2, DESTINATION only. */
  receive(
    rawId: unknown,
    rawKey: unknown,
    body: unknown,
  ): Promise<TransferCommandResult<Transfer>> {
    return this.sanitized(() => {
      const id = parseTransferId(rawId);
      const input = parseTransferReceiveInput(body);
      return this.execute(
        {
          operation: 'RECEIVE',
          target: id,
          rawKey,
          input,
          statusCode: 200,
          grants: [['receive', 'BranchTransfer']],
        },
        (ctx) => this.acceptReceipt(ctx, id, input),
      );
    });
  }

  /** T2 — doc 71 §10.3, SOURCE only. */
  resolveShortage(
    rawId: unknown,
    rawKey: unknown,
    body: unknown,
  ): Promise<TransferCommandResult<Transfer>> {
    return this.sanitized(() => {
      const id = parseTransferId(rawId);
      const input = parseTransferResolveInput(body);
      return this.execute(
        {
          operation: 'RESOLVE_SHORTAGE',
          target: id,
          rawKey,
          input,
          statusCode: 200,
          grants: [['resolve', 'BranchTransfer']],
        },
        (ctx) => this.settleShortage(ctx, id, input),
      );
    });
  }

  updateSettings(
    rawKey: unknown,
    body: unknown,
  ): Promise<TransferCommandResult<TransferSettings>> {
    return this.sanitized(() => {
      const input = parseTransferSettingsInput(body);
      return this.execute(
        {
          operation: 'UPDATE_SETTINGS',
          target: 'collection',
          rawKey,
          input,
          statusCode: 200,
          grants: [['update', 'BranchTransferSettings']],
        },
        (ctx) => this.saveSettings(ctx, input),
      );
    });
  }

  private async sanitized<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof TransferContractError) throw error;
      this.logger.error(
        `Transfer command failed: ${
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error)
        }`,
      );
      throw new TransferContractError('INTERNAL_ERROR');
    }
  }

  private async execute<T extends object>(
    spec: {
      operation: Operation;
      target: string;
      rawKey: unknown;
      input: unknown;
      statusCode: 200 | 201 | 204;
      grants: ReadonlyArray<[AppActions, AppSubjects]>;
    },
    work: (ctx: CommandContext) => Promise<{ body: T; resourceId: string }>,
  ): Promise<TransferCommandResult<T>> {
    const idempotencyKey = parseTransferIdempotencyKey([
      'Idempotency-Key',
      spec.rawKey,
    ]);
    const actorId = this.cls.get('userId');
    if (typeof actorId !== 'string' || !actorId.trim())
      throw new TransferContractError('UNAUTHORIZED');
    const tenantId = this.cls.get('tenantId');
    if (
      typeof tenantId !== 'string' ||
      !tenantId.trim() ||
      this.db.getTenantId() !== tenantId
    )
      throw new TransferContractError('FORBIDDEN');
    if (this.db.isInTransaction())
      throw new TransferContractError('INTERNAL_ERROR');
    const namespace = {
      tenantId,
      actorId,
      operation: spec.operation,
      target: spec.target,
      idempotencyKey,
    };
    const requestHash = hashTransferBody(spec.input);
    const gate = createHash('sha256')
      .update(
        JSON.stringify([
          'branch-transfer-command-v1',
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
        throw new TransferContractError('FORBIDDEN');
      const actor = await requireTransferAuthority(
        tx,
        { tenantId, actorId },
        spec.grants,
      );
      const gates = await tx.$queryRaw<{ acquired: boolean }[]>(Prisma.sql`
        SELECT pg_try_advisory_xact_lock(${gate}::bigint) AS acquired`);
      if (gates[0]?.acquired !== true)
        throw new TransferContractError('IDEMPOTENCY_KEY_IN_FLIGHT');
      const stored = await tx.branchTransferCommand.findFirst({
        where: namespace,
      });
      if (stored) {
        if (stored.requestHash !== requestHash)
          throw new TransferContractError('IDEMPOTENCY_KEY_REUSED');
        return {
          statusCode: stored.statusCode as 200 | 201 | 204,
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
      await tx.branchTransferCommand.create({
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
  // Drafts (doc 71 §3.1)
  // ---------------------------------------------------------------------------

  private async create(
    ctx: CommandContext,
    input: TransferDraftInput,
  ): Promise<{ body: Transfer; resourceId: string }> {
    const { tx, tenantId } = ctx;
    const settings = await lockSettings(tx, tenantId);
    await requireDestination(tx, tenantId, input.destTenantId);
    const lines = await this.validateLines(tx, tenantId, input.lines);
    if (settings.nextFolioNumber >= MAX_TRANSFER_INT)
      throw new TransferContractError('MALFORMED');
    const id = randomUUID();
    await asSource.create(
      tx,
      tenantId,
      {
        id,
        destTenantId: input.destTenantId,
        folio: `${settings.folioPrefix}${settings.nextFolioNumber}`,
        folioPrefix: settings.folioPrefix,
        folioNumber: settings.nextFolioNumber,
        notes: input.notes,
        createdByActorId: ctx.actorId,
        createdByDisplayName: ctx.actorName,
      },
      lines,
    );
    await tx.branchTransferSettings.update({
      where: { tenantId },
      data: { nextFolioNumber: settings.nextFolioNumber + 1 },
    });
    return { body: await this.present(ctx, id), resourceId: id };
  }

  private async replace(
    ctx: CommandContext,
    id: string,
    input: TransferDraftUpdateInput,
  ): Promise<{ body: Transfer; resourceId: string }> {
    const { tx, tenantId } = ctx;
    const row = await lockTransfer(tx, tenantId, id, 'SOURCE');
    requireDraft(row, input.expectedVersion);
    await requireDestination(tx, tenantId, input.destTenantId);
    const lines = await this.validateLines(tx, tenantId, input.lines);
    await asSource.replaceLines(tx, tenantId, row, lines);
    await asSource.update(tx, tenantId, row, {
      destTenantId: input.destTenantId,
      notes: input.notes,
    });
    return { body: await this.present(ctx, id), resourceId: id };
  }

  private async remove(
    ctx: CommandContext,
    id: string,
    input: TransferVersionInput,
  ): Promise<{ body: { id: string; deleted: true }; resourceId: string }> {
    const { tx, tenantId } = ctx;
    const row = await lockTransfer(tx, tenantId, id, 'SOURCE');
    requireDraft(row, input.expectedVersion);
    await asSource.delete(tx, tenantId, row);
    return { body: { id, deleted: true }, resourceId: id };
  }

  /**
   * Draft-time line rules (re-checked at send): the product / variant exist
   * in the source, track stock, a product with variants names one, explicit
   * lots only on lot-tracked products without variants and belong to it.
   */
  private async validateLines(
    tx: Tx,
    tenantId: string,
    input: readonly TransferLineInput[],
  ): Promise<TransferLineData[]> {
    const productIds = [...new Set(input.map((line) => line.productId))];
    const variantIds = input.flatMap((line) =>
      line.variantId ? [line.variantId] : [],
    );
    const lotIds = input.flatMap((line) =>
      (line.lots ?? []).map((lot) => lot.lotId),
    );
    const [products, variants, lots] = await Promise.all([
      tx.product.findMany({
        where: { tenantId, id: { in: productIds } },
        select: {
          id: true,
          name: true,
          sku: true,
          unit: true,
          type: true,
          useStock: true,
          useLotsAndExpirations: true,
          hasVariants: true,
          quantityScale: true,
        },
      }),
      tx.variant.findMany({
        where: { tenantId, id: { in: variantIds } },
        select: { id: true, productId: true, name: true, sku: true },
      }),
      tx.lot.findMany({
        where: { tenantId, id: { in: lotIds } },
        select: { id: true, productId: true },
      }),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));
    const variantById = new Map(variants.map((v) => [v.id, v]));
    const lotById = new Map(lots.map((l) => [l.id, l]));
    return input.map((line, position) => {
      const product = productById.get(line.productId);
      if (!product) throw new TransferContractError('NOT_FOUND');
      if (product.type !== 'PRODUCT' || !product.useStock)
        throw new TransferContractError('TRANSFER_PRODUCT_NOT_STOCKED');
      let variant: (typeof variants)[number] | null = null;
      if (line.variantId !== null) {
        variant = variantById.get(line.variantId) ?? null;
        if (!variant || variant.productId !== product.id)
          throw new TransferContractError('NOT_FOUND');
      } else if (product.hasVariants) {
        throw new TransferContractError('TRANSFER_VARIANT_REQUIRED');
      }
      if (line.lots !== null) {
        if (
          !product.useLotsAndExpirations ||
          product.hasVariants ||
          variant !== null
        )
          throw new TransferContractError('LOTS_NOT_ENABLED');
        for (const lot of line.lots)
          if (lotById.get(lot.lotId)?.productId !== product.id)
            throw new TransferContractError('NOT_FOUND');
      }
      // bulk-selling / T3 (S7): a bulk line takes kg / l, stored in grams /
      // millilitres with the product scale as its snapshot.
      const quantityScale = product.quantityScale === 1000 ? 1000 : 1;
      return {
        id: randomUUID(),
        position,
        sourceProductId: product.id,
        sourceVariantId: variant?.id ?? null,
        productName: product.name,
        variantName: variant?.name ?? null,
        sku: variant ? (variant.sku ?? product.sku) : product.sku,
        unitSnapshot: product.unit,
        quantity: baseQuantity(line.quantity, quantityScale),
        quantityScale,
        requestedLots: line.lots
          ? line.lots.map((lot) => ({
              lotId: lot.lotId,
              quantity: baseQuantity(lot.quantity, quantityScale),
            }))
          : null,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Send (doc 71 §3.2, S2)
  // ---------------------------------------------------------------------------

  /**
   * Takes the stock out of the SOURCE only (TRANSFER_OUT, group TRANSFER,
   * groupId = transfer id). Only available stock: the journaled `quantity`
   * already excludes units reserved for deferred sales and backorders, and
   * expired lots never leave (FEFO skips them; an explicit expired lot is
   * 409 TRANSFER_LOT_EXPIRED). Every short line → one 409
   * TRANSFER_INSUFFICIENT_STOCK listing all of them, before the first write.
   * Then the line snapshot (product data + lots sent) is frozen.
   */
  private async dispatch(
    ctx: CommandContext,
    id: string,
    input: TransferVersionInput,
  ): Promise<{ body: Transfer; resourceId: string }> {
    const { tx, tenantId } = ctx;
    const row = await lockTransfer(tx, tenantId, id, 'SOURCE');
    requireDraft(row, input.expectedVersion);
    await requireDestination(tx, tenantId, row.destTenantId);
    const stored = await findTransfer(tx, tenantId, id);
    if (!stored) throw new TransferContractError('NOT_FOUND');
    const lines = stored.lines;

    const productIds = [
      ...new Set(lines.map((line) => line.sourceProductId)),
    ].sort();
    await this.writer.lockStock(productIds);
    const products = await tx.product.findMany({
      where: { tenantId, id: { in: productIds } },
      include: {
        axes: { orderBy: { position: 'asc' } },
        variants: {
          orderBy: { createdAt: 'asc' },
          include: {
            optionValues: { include: { axis: true } },
            variantPrices: { include: { tierPrices: true } },
          },
        },
        priceLists: { include: { tierPrices: true } },
        images: { orderBy: { sortOrder: 'asc' } },
        lots: true,
        bulkPresentations: {
          where: { archivedAt: null },
          orderBy: { position: 'asc' },
        },
      },
    });
    const productById = new Map(products.map((p) => [p.id, p]));
    const today = businessToday(ctx.now, this.businessTimezone);

    const changes: StockChange[] = [];
    const shortages: Shortage[] = [];
    const mismatches: ScaleMismatch[] = [];
    for (const line of lines) {
      const product = productById.get(line.sourceProductId);
      if (!product) throw new TransferContractError('NOT_FOUND');
      if (product.type !== 'PRODUCT' || !product.useStock)
        throw new TransferContractError('TRANSFER_PRODUCT_NOT_STOCKED');
      // bulk-selling / T3: the draft quantity is in the scale it was written
      // in (a conversion is blocked while a draft holds the product). Every
      // such line is named in one 409 (bulk-procurement-read-gaps).
      if (product.quantityScale !== line.quantityScale) {
        mismatches.push({
          lineId: line.id,
          productId: product.id,
          variantId: line.sourceVariantId,
          destinationProductId: null,
          quantityScale: line.quantityScale,
          productQuantityScale: product.quantityScale,
        });
        continue;
      }
      const short = (
        lotId: string | null,
        required: number,
        available: number,
      ) =>
        shortages.push(
          lineShortage(line, product.id, lotId, required, available),
        );
      if (line.sourceVariantId !== null) {
        const variant = product.variants.find(
          (v) => v.id === line.sourceVariantId,
        );
        if (!variant) throw new TransferContractError('NOT_FOUND');
        if (variant.quantity < line.quantity)
          short(null, line.quantity, variant.quantity);
        else
          changes.push({
            bucket: {
              kind: 'VARIANT',
              productId: product.id,
              variantId: variant.id,
            },
            delta: -line.quantity,
          });
        continue;
      }
      if (product.hasVariants)
        throw new TransferContractError('TRANSFER_VARIANT_REQUIRED');
      // SAFETY: written by validateLines as [{ lotId, quantity }] or null.
      const requested = line.requestedLots as unknown as Array<{
        lotId: string;
        quantity: number;
      }> | null;
      if (requested) {
        if (!product.useLotsAndExpirations)
          throw new TransferContractError('LOTS_NOT_ENABLED');
        for (const wanted of requested) {
          const lot = product.lots.find((l) => l.id === wanted.lotId);
          if (!lot) throw new TransferContractError('NOT_FOUND');
          if (isLotExpired(lot.expirationDate, today))
            throw new TransferContractError('TRANSFER_LOT_EXPIRED');
          if (lot.quantity < wanted.quantity)
            short(lot.id, wanted.quantity, lot.quantity);
          else
            changes.push({
              bucket: { kind: 'LOT', productId: product.id, lotId: lot.id },
              delta: -wanted.quantity,
            });
        }
        continue;
      }
      const untracked =
        product.quantity - product.lots.reduce((s, l) => s + l.quantity, 0);
      try {
        for (const allocation of allocateFefo({
          productId: product.id,
          quantity: line.quantity,
          untrackedAvailable: Math.max(untracked, 0),
          lots: product.lots,
          today,
        }))
          changes.push({
            bucket: allocation.lotId
              ? { kind: 'LOT', productId: product.id, lotId: allocation.lotId }
              : { kind: 'PRODUCT_UNTRACKED', productId: product.id },
            delta: -allocation.quantity,
          });
      } catch (error) {
        if (!(error instanceof InsufficientStockError)) throw error;
        short(null, line.quantity, error.available);
      }
    }
    if (mismatches.length)
      throw new TransferContractError('TRANSFER_SCALE_MISMATCH', {
        mismatches,
      });
    if (shortages.length)
      throw new TransferContractError('TRANSFER_INSUFFICIENT_STOCK', {
        shortages,
      });

    let movements: AppliedStockMovement[];
    try {
      movements = await this.writer.apply(
        changes,
        {
          type: 'TRANSFER_OUT',
          groupType: 'TRANSFER',
          groupId: id,
          actor: { id: ctx.actorId, displayName: ctx.actorName },
          note: row.folio,
        },
        ctx.now,
      );
    } catch (error) {
      // Safety net (e.g. a product total below its lots): same contract.
      if (!(error instanceof InsufficientStockError)) throw error;
      const line =
        lines.find(
          (l) =>
            l.sourceProductId === error.bucketId ||
            l.sourceVariantId === error.bucketId,
        ) ??
        lines.find((l) =>
          productById
            .get(l.sourceProductId)
            ?.lots.some((lot) => lot.id === error.bucketId),
        );
      const hit = line ?? lines[0];
      throw new TransferContractError('TRANSFER_INSUFFICIENT_STOCK', {
        shortages: [
          {
            ...lineShortage(
              hit,
              line?.sourceProductId ?? error.bucketId,
              error.bucketKind === 'LOT' ? error.bucketId : null,
              error.requested,
              error.available,
            ),
            variantId: line?.sourceVariantId ?? null,
          },
        ],
      });
    }
    await this.crossing.record(movements);

    // Freeze each line: what left (lots / untracked) and the product data
    // T2 needs to match or copy it in the destination.
    for (const line of lines) {
      const product = productById.get(line.sourceProductId)!;
      const own = movements.filter(
        (m) =>
          m.type === 'TRANSFER_OUT' &&
          m.productId === line.sourceProductId &&
          m.variantId === line.sourceVariantId,
      );
      const variants = product.variants.map((v) => ({
        id: v.id,
        name: v.name,
        sku: v.sku,
        barcode: v.barcode,
        purchaseNetCostCents: v.purchaseNetCostCents,
        values: product.axes.flatMap((axis) => {
          const value = v.optionValues.find((o) => o.axisId === axis.id);
          return value ? [{ axis: axis.name, value: value.value }] : [];
        }),
        prices: v.variantPrices.map((price) => ({
          globalPriceListId:
            product.priceLists.find((list) => list.id === price.priceListId)
              ?.globalPriceListId ?? price.priceListId,
          priceCents: price.priceCents,
          tiers: price.tierPrices
            .map((tier) => ({
              minQuantity: tier.minQuantity,
              priceCents: tier.priceCents,
            }))
            .sort((a, b) => a.minQuantity - b.minQuantity),
        })),
      }));
      const variant =
        variants.find((v) => v.id === line.sourceVariantId) ?? null;
      const snapshot: TransferLineSnapshot = {
        product: {
          id: product.id,
          name: product.name,
          description: product.description,
          type: product.type,
          sku: product.sku,
          barcode: product.barcode,
          unit: product.unit,
          satKey: product.satKey,
          categoryId: product.categoryId,
          brandId: product.brandId,
          chargeProductTaxes: product.chargeProductTaxes,
          ivaRate: product.ivaRate,
          iepsRate: product.iepsRate,
          purchaseCostMode: product.purchaseCostMode,
          purchaseNetCostCents: product.purchaseNetCostCents,
          purchaseGrossCostCents: product.purchaseGrossCostCents,
          useStock: product.useStock,
          useLotsAndExpirations: product.useLotsAndExpirations,
          hasVariants: product.hasVariants,
          minQuantity: product.minQuantity,
          soldInBulk: product.soldInBulk,
          quantityScale: product.quantityScale,
          presentations: product.bulkPresentations.map((pr) => ({
            variantId: pr.variantId,
            name: pr.name,
            baseQuantity: pr.baseQuantity,
            fixedPriceCents: pr.fixedPriceCents,
            sku: pr.sku,
            barcode: pr.barcode,
            position: pr.position,
          })),
          visibility: {
            sellInPos: product.sellInPos,
            includeInOnlineCatalog: product.includeInOnlineCatalog,
            requiresPrescription: product.requiresPrescription,
            hidePriceInOnlineCatalog: product.hidePriceInOnlineCatalog,
          },
          axes: product.axes.map((axis) => ({
            name: axis.name,
            position: axis.position,
          })),
          variants,
          priceLists: product.priceLists.map((list) => ({
            globalPriceListId: list.globalPriceListId,
            priceCents: list.priceCents,
            tiers: list.tierPrices
              .map((tier) => ({
                minQuantity: tier.minQuantity,
                priceCents: tier.priceCents,
              }))
              .sort((a, b) => a.minQuantity - b.minQuantity),
          })),
          images: product.images.map((image) => ({
            url: image.url,
            isMain: image.isMain,
            sortOrder: image.sortOrder,
            variantId: image.variantId,
          })),
        },
        variant,
        netCostCents: variant
          ? (variant.purchaseNetCostCents ?? product.purchaseNetCostCents)
          : product.purchaseNetCostCents,
        lots: own
          .filter((m) => m.bucketKind === 'LOT' && m.lotId !== null)
          .map((m) => {
            const lot = product.lots.find((l) => l.id === m.lotId)!;
            return {
              lotId: lot.id,
              lotNumber: lot.lotNumber,
              expirationDate: isoDay(lot.expirationDate),
              manufactureDate: lot.manufactureDate
                ? isoDay(lot.manufactureDate)
                : null,
              quantity: -m.delta,
            };
          }),
        untrackedQuantity: own
          .filter((m) => m.bucketKind !== 'LOT')
          .reduce((sum, m) => sum - m.delta, 0),
      };
      await asSource.freezeLine(tx, tenantId, row, {
        id: line.id,
        productName: product.name,
        variantName: variant?.name ?? null,
        sku: variant ? (variant.sku ?? product.sku) : product.sku,
        snapshot: json(snapshot),
      });
    }

    await asSource.update(tx, tenantId, row, {
      status: 'SENT',
      sentAt: ctx.now,
      sentByActorId: ctx.actorId,
      sentByDisplayName: ctx.actorName,
    });
    // T2 (S10): the destination holders of receive:BranchTransfer are told.
    const source = await tx.tenant.findFirst({
      where: { id: tenantId },
      select: { name: true },
    });
    await this.receiver.noticeSent(
      tx,
      row,
      source?.name ?? '',
      lines.reduce(
        (sum, line) => sum + lineUnits(line.quantity, line.quantityScale),
        0,
      ),
    );
    return { body: await this.present(ctx, id), resourceId: id };
  }

  // ---------------------------------------------------------------------------
  // Receive / resolve (doc 71 §10, T2)
  // ---------------------------------------------------------------------------

  /**
   * DESTINATION only, from SENT, once: transfer row lock → destination
   * settings lock (copy / cost policies) → transfer-receive.ts.
   */
  private async acceptReceipt(
    ctx: CommandContext,
    id: string,
    input: TransferReceiveInput,
  ): Promise<{ body: Transfer; resourceId: string }> {
    const { tx, tenantId } = ctx;
    const row = await lockTransfer(tx, tenantId, id, 'DESTINATION');
    if (row.status !== 'SENT')
      throw new TransferContractError('TRANSFER_STATE_CONFLICT');
    if (
      row.version !== input.expectedVersion ||
      row.version >= MAX_TRANSFER_INT
    )
      throw new TransferContractError('VERSION_CONFLICT');
    const settings = await lockSettings(tx, tenantId);
    await this.receiver.receive(ctx, id, input, settings, row);
    return { body: await this.present(ctx, id), resourceId: id };
  }

  private async settleShortage(
    ctx: CommandContext,
    id: string,
    input: TransferResolveInput,
  ): Promise<{ body: Transfer; resourceId: string }> {
    await this.receiver.resolve(ctx, id, input);
    return { body: await this.present(ctx, id), resourceId: id };
  }

  // ---------------------------------------------------------------------------
  // Cancel / recall (doc 71 §3.3, S2)
  // ---------------------------------------------------------------------------

  /**
   * Source only. DRAFT → CANCELLED (no stock). SENT → CANCELLED returning
   * exactly what TRANSFER_OUT took, bucket by bucket (lots included), as
   * TRANSFER_OUT_REVERSAL rows; a lot deleted meanwhile returns to the
   * untracked portion, a vanished product / variant is skipped. Never after
   * RECEIVED / RECEIVED_WITH_DIFFERENCES.
   */
  private async recall(
    ctx: CommandContext,
    id: string,
    input: TransferCancelInput,
  ): Promise<{ body: Transfer; resourceId: string }> {
    const { tx, tenantId } = ctx;
    const row = await lockTransfer(tx, tenantId, id, 'SOURCE');
    if (row.status === 'RECEIVED' || row.status === 'RECEIVED_WITH_DIFFERENCES')
      throw new TransferContractError('TRANSFER_ALREADY_RECEIVED');
    if (row.status !== 'DRAFT' && row.status !== 'SENT')
      throw new TransferContractError('TRANSFER_STATE_CONFLICT');
    if (
      row.version !== input.expectedVersion ||
      row.version >= MAX_TRANSFER_INT
    )
      throw new TransferContractError('VERSION_CONFLICT');
    if (row.status === 'SENT') {
      if (input.reason === null)
        throw new TransferContractError('TRANSFER_CANCEL_REASON_REQUIRED');
      await this.returnSentStock(ctx, row);
    }
    await asSource.update(tx, tenantId, row, {
      status: 'CANCELLED',
      cancelledAt: ctx.now,
      cancelledByActorId: ctx.actorId,
      cancelledByDisplayName: ctx.actorName,
      cancelReason: input.reason,
    });
    return { body: await this.present(ctx, id), resourceId: id };
  }

  private async returnSentStock(
    ctx: CommandContext,
    row: LockedTransfer,
  ): Promise<void> {
    const { tx, tenantId } = ctx;
    const rows = await tx.stockMovement.findMany({
      where: {
        tenantId,
        groupType: 'TRANSFER',
        groupId: row.id,
        type: { in: ['TRANSFER_OUT', 'TRANSFER_OUT_REVERSAL'] },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    // bulk-selling / T3 (S7): each movement carries its own scale; the
    // pending quantity is summed per scale and rescaled to the product's
    // current one below (a conversion is blocked while SENT, so they match).
    const net = new Map<
      string,
      { bucket: StockChange['bucket']; out: number; scale: number }
    >();
    for (const m of rows) {
      const key = `${m.bucketKind}:${m.productId}:${m.variantId ?? ''}:${m.lotId ?? ''}:${m.quantityScale}`;
      const bucket: StockChange['bucket'] =
        m.bucketKind === 'VARIANT'
          ? { kind: 'VARIANT', productId: m.productId, variantId: m.variantId! }
          : m.bucketKind === 'LOT'
            ? { kind: 'LOT', productId: m.productId, lotId: m.lotId! }
            : { kind: 'PRODUCT_UNTRACKED', productId: m.productId };
      const entry = net.get(key) ?? { bucket, out: 0, scale: m.quantityScale };
      entry.out -= m.delta;
      net.set(key, entry);
    }
    const pending = [...net.values()].filter((entry) => entry.out > 0);
    if (!pending.length) return;
    const productIds = [
      ...new Set(pending.map((entry) => entry.bucket.productId)),
    ].sort();
    await this.writer.lockStock(productIds);
    const [products, variants, lots] = await Promise.all([
      tx.product.findMany({
        where: { tenantId, id: { in: productIds } },
        select: { id: true, hasVariants: true, quantityScale: true },
      }),
      tx.variant.findMany({
        where: { tenantId, productId: { in: productIds } },
        select: { id: true },
      }),
      tx.lot.findMany({
        where: { tenantId, productId: { in: productIds } },
        select: { id: true },
      }),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));
    const variantIds = new Set(variants.map((v) => v.id));
    const lotIds = new Set(lots.map((l) => l.id));
    const changes: StockChange[] = [];
    for (const { bucket, out: sent, scale } of pending) {
      const product = productById.get(bucket.productId);
      if (!product) continue;
      const out = rescaleDelta(sent, scale, product.quantityScale);
      if (out <= 0) continue;
      if (bucket.kind === 'VARIANT') {
        if (variantIds.has(bucket.variantId))
          changes.push({ bucket, delta: out });
        continue;
      }
      if (bucket.kind === 'LOT' && lotIds.has(bucket.lotId)) {
        changes.push({ bucket, delta: out });
        continue;
      }
      if (product.hasVariants) continue;
      changes.push({
        bucket: { kind: 'PRODUCT_UNTRACKED', productId: product.id },
        delta: out,
        skipIfNotStocked: true,
      });
    }
    if (!changes.length) return;
    const movements = await this.writer.apply(
      changes,
      {
        type: 'TRANSFER_OUT_REVERSAL',
        groupType: 'TRANSFER',
        groupId: row.id,
        actor: { id: ctx.actorId, displayName: ctx.actorName },
        note: row.folio,
      },
      ctx.now,
    );
    await this.crossing.record(movements);
  }

  // ---------------------------------------------------------------------------
  // Settings (doc 71 §6)
  // ---------------------------------------------------------------------------

  private async saveSettings(
    ctx: CommandContext,
    input: TransferSettingsInput,
  ): Promise<{ body: TransferSettings; resourceId: string }> {
    const { tx, tenantId } = ctx;
    const current = await lockSettings(tx, tenantId);
    if (
      current.version !== input.expectedVersion ||
      current.version >= MAX_TRANSFER_INT
    )
      throw new TransferContractError('VERSION_CONFLICT');
    // prefix + n (n >= nextFolioNumber) may never re-issue an existing folio
    // of this source, whatever prefix issued it (bt_folio_key).
    if (
      await sourceFolioInUse(
        tx,
        tenantId,
        input.folioPrefix,
        input.nextFolioNumber,
      )
    )
      throw new TransferContractError('FOLIO_NUMBER_IN_USE');
    const row = await tx.branchTransferSettings.update({
      where: { tenantId },
      data: {
        folioPrefix: input.folioPrefix,
        nextFolioNumber: input.nextFolioNumber,
        staleDays: input.staleDays,
        copyPolicy: input.copyPolicy,
        copyPrices: input.copyPrices,
        costPolicy: input.costPolicy,
        version: { increment: 1 },
      },
    });
    return { body: buildTransferSettings(row), resourceId: tenantId };
  }

  private async present(ctx: CommandContext, id: string): Promise<Transfer> {
    const row = await findTransfer(ctx.tx, ctx.tenantId, id);
    if (!row) throw new TransferContractError('INTERNAL_ERROR');
    const [body] = await presentTransfers(
      ctx.tx,
      ctx.tenantId,
      [row],
      ctx.now,
      this.businessTimezone,
    );
    return body;
  }
}

function requireDraft(row: LockedTransfer, expectedVersion: number): void {
  if (row.status !== 'DRAFT')
    throw new TransferContractError('TRANSFER_STATE_CONFLICT');
  if (row.version !== expectedVersion || row.version >= MAX_TRANSFER_INT)
    throw new TransferContractError('VERSION_CONFLICT');
}

/**
 * S9: another ACTIVE sucursal of the install (never the active one). Locked
 * FOR SHARE so it cannot be deactivated while the draft / send commits.
 */
async function requireDestination(
  tx: Tx,
  tenantId: string,
  destTenantId: string,
): Promise<void> {
  if (destTenantId === tenantId)
    throw new TransferContractError('TRANSFER_DESTINATION_INVALID');
  const rows = await tx.$queryRaw<{ id: string; isActive: boolean }[]>(
    Prisma.sql`
      SELECT t."id", t."isActive" FROM "tenants" t
      WHERE t."id" = ${destTenantId} FOR SHARE OF t`,
  );
  if (rows[0]?.isActive !== true)
    throw new TransferContractError('TRANSFER_DESTINATION_INVALID');
}

/**
 * Creates the sucursal row with its defaults if missing, then locks it.
 * Drafts take the folio under this lock; PUT applies its CAS under it.
 */
async function lockSettings(
  tx: Tx,
  tenantId: string,
): Promise<BranchTransferSettings> {
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "branch_transfer_settings" ("tenantId", "updatedAt")
    VALUES (${tenantId}, CURRENT_TIMESTAMP)
    ON CONFLICT ("tenantId") DO NOTHING`);
  const rows = await tx.$queryRaw<BranchTransferSettings[]>(Prisma.sql`
    SELECT s.* FROM "branch_transfer_settings" s
    WHERE s."tenantId" = ${tenantId} FOR UPDATE OF s`);
  if (!rows[0]) throw new TransferContractError('INTERNAL_ERROR');
  return rows[0];
}

/**
 * One `TRANSFER_INSUFFICIENT_STOCK` entry in the line's scale: base units
 * plus their kg / l display (bulk-procurement-read-gaps).
 */
function lineShortage(
  line: {
    id: string;
    sourceVariantId: string | null;
    unitSnapshot: string;
    quantityScale: number;
  },
  productId: string,
  lotId: string | null,
  required: number,
  available: number,
): Shortage {
  const free = Math.max(available, 0);
  return {
    lineId: line.id,
    productId,
    variantId: line.sourceVariantId,
    lotId,
    required,
    available: free,
    ...shortageDisplayFields(
      line.unitSnapshot,
      line.quantityScale,
      required,
      free,
    ),
  };
}
