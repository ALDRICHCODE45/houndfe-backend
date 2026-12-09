/**
 * bulk-selling / T1 (S5) — «armar presentaciones»: CRUD of the presentations
 * of a bulk product under /products/:id/presentations.
 *
 * Rules:
 *   - only bulk products (422 PRODUCT_NOT_BULK); a variant product needs a
 *     `variantId` of that product (422 PRESENTATION_VARIANT_REQUIRED, 404
 *     VARIANT_NOT_FOUND), a product without variants takes none (422
 *     PRESENTATION_VARIANT_NOT_ALLOWED);
 *   - quantity: exactly one of `baseQuantity` (base units) / `baseQuantityKg`
 *     (decimal text) on create (400 PRESENTATION_QUANTITY_REQUIRED /
 *     PRESENTATION_QUANTITY_AMBIGUOUS); > 0;
 *   - SKU (trimmed, upper-cased, empty = null) is unique across products,
 *     variants and presentations (409 SKU_IN_USE), archived rows included;
 *   - barcode: the strict format of the barcode routes (400 BARCODE_INVALID)
 *     and unique across products, variants and presentations including the
 *     UPC-A ↔ EAN-13 twin (409 BARCODE_IN_USE + `owner`), under the shared
 *     claimBarcode advisory lock; the per-tenant unique index is the backstop;
 *   - DELETE archives (`archivedAt`); PATCH `{archived:false}` restores.
 *
 * Lock order of a write: catalog lifecycle (shared) → product FOR UPDATE →
 * barcode advisory lock (the barcode-ownership.ts order).
 */
import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lockCatalogLifecycle } from '../../catalog-editorial/infrastructure/prisma-catalog-lifecycle-gate';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { parseBarcode } from '../barcode/barcode-format';
import {
  claimBarcode,
  findBarcodeOwner,
  type BarcodeOwner,
} from '../barcode/barcode-ownership';
import { BulkQuantityError, parseKg } from '../domain/bulk-quantity';
import {
  PRODUCT_REPOSITORY,
  type IProductRepository,
} from '../domain/product.repository';
import {
  badRequest,
  conflict,
  presentationNotFound,
  productNotFound,
  unprocessable,
  variantNotFound,
} from './bulk-http-errors';
import {
  loadPresentationViews,
  type PresentationArchivedFilter,
  type PresentationView,
} from './bulk-presentation-reads';
import type {
  CreatePresentationDto,
  UpdatePresentationDto,
} from './dto/bulk.dto';

interface LockedProduct {
  id: string;
  type: string;
  hasVariants: boolean;
  soldInBulk: boolean;
}

@Injectable()
export class BulkPresentationsService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    @Inject(PRODUCT_REPOSITORY)
    private readonly productRepo: IProductRepository,
  ) {}

  async list(
    productId: string,
    archived: PresentationArchivedFilter = 'exclude',
  ): Promise<PresentationView[]> {
    const tenantId = this.tenantPrisma.getTenantId();
    const exists = await this.tenantPrisma.getClient().product.findFirst({
      where: { id: productId, tenantId },
      select: { id: true },
    });
    if (!exists) throw productNotFound();
    return loadPresentationViews(this.tenantPrisma, productId, { archived });
  }

  async create(
    productId: string,
    dto: CreatePresentationDto,
  ): Promise<PresentationView> {
    const baseQuantity = this.baseQuantity(dto, true) as number;
    const sku = normalizeSku(dto.sku);
    const barcode = parseCode(dto.barcode);
    const id = await this.write(barcode, {}, async () => {
      const db = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();
      const product = await this.lockProduct(productId);
      assertBulk(product);
      const variantId = await this.resolveVariant(
        product,
        dto.variantId ?? null,
      );
      await this.assertCodesFree(sku, barcode, {});
      const position =
        dto.position ??
        ((
          await db.bulkPresentation.aggregate({
            where: { tenantId, productId },
            _max: { position: true },
          })
        )._max.position ?? -1) + 1;
      const created = await db.bulkPresentation.create({
        data: {
          tenantId,
          productId,
          variantId,
          name: dto.name,
          baseQuantity,
          fixedPriceCents: dto.fixedPriceCents ?? null,
          sku,
          barcode,
          position,
        },
        select: { id: true },
      });
      return created.id;
    });
    return this.view(productId, id);
  }

  async update(
    productId: string,
    presentationId: string,
    dto: UpdatePresentationDto,
  ): Promise<PresentationView> {
    const baseQuantity = this.baseQuantity(dto, false);
    const sku = dto.sku === undefined ? undefined : normalizeSku(dto.sku);
    const barcode =
      dto.barcode === undefined ? undefined : parseCode(dto.barcode);
    const exclude = { presentationId };
    await this.write(barcode ?? null, exclude, async () => {
      const db = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();
      const product = await this.lockProduct(productId);
      const current = await db.bulkPresentation.findFirst({
        where: { id: presentationId, productId, tenantId },
        select: { id: true },
      });
      if (!current) throw presentationNotFound();
      // Restoring (or editing) needs the product to still be bulk.
      if (dto.archived !== true) assertBulk(product);
      await this.assertCodesFree(sku ?? null, barcode ?? null, exclude);
      await db.bulkPresentation.update({
        where: { id: presentationId, tenantId },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(baseQuantity !== undefined ? { baseQuantity } : {}),
          ...(dto.fixedPriceCents !== undefined
            ? { fixedPriceCents: dto.fixedPriceCents }
            : {}),
          ...(sku !== undefined ? { sku } : {}),
          ...(barcode !== undefined ? { barcode } : {}),
          ...(dto.position !== undefined ? { position: dto.position } : {}),
          ...(dto.archived === true ? { archivedAt: new Date() } : {}),
          ...(dto.archived === false ? { archivedAt: null } : {}),
        },
      });
      return presentationId;
    });
    return this.view(productId, presentationId);
  }

  /** Idempotent: an archived presentation keeps its first `archivedAt`. */
  async archive(
    productId: string,
    presentationId: string,
  ): Promise<PresentationView> {
    await this.tenantPrisma.runInTransaction(async () => {
      const db = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();
      await this.lockProduct(productId);
      const current = await db.bulkPresentation.findFirst({
        where: { id: presentationId, productId, tenantId },
        select: { archivedAt: true },
      });
      if (!current) throw presentationNotFound();
      if (current.archivedAt) return;
      await db.bulkPresentation.update({
        where: { id: presentationId, tenantId },
        data: { archivedAt: new Date() },
      });
    });
    return this.view(productId, presentationId);
  }

  private async view(
    productId: string,
    presentationId: string,
  ): Promise<PresentationView> {
    const [view] = await loadPresentationViews(this.tenantPrisma, productId, {
      archived: 'include',
      ids: [presentationId],
    });
    if (!view) throw presentationNotFound();
    return view;
  }

  /** Base units from `baseQuantity` or `baseQuantityKg` (exactly one on create). */
  private baseQuantity(
    dto: { baseQuantity?: number; baseQuantityKg?: string },
    required: boolean,
  ): number | undefined {
    const hasBase = dto.baseQuantity !== undefined;
    const hasKg = dto.baseQuantityKg !== undefined;
    if (hasBase && hasKg) {
      throw badRequest(
        'PRESENTATION_QUANTITY_AMBIGUOUS',
        'Send either baseQuantity or baseQuantityKg, not both',
      );
    }
    if (!hasBase && !hasKg) {
      if (!required) return undefined;
      throw badRequest(
        'PRESENTATION_QUANTITY_REQUIRED',
        'baseQuantity (grams / millilitres) or baseQuantityKg is required',
      );
    }
    if (hasBase) return dto.baseQuantity;
    let parsed: number;
    try {
      parsed = parseKg(dto.baseQuantityKg as string);
    } catch (error) {
      if (error instanceof BulkQuantityError) {
        throw badRequest('PRESENTATION_QUANTITY_INVALID', error.message, {
          reason: error.code,
        });
      }
      throw error;
    }
    if (parsed <= 0) {
      throw badRequest(
        'PRESENTATION_QUANTITY_INVALID',
        'The presentation quantity must be greater than 0',
      );
    }
    return parsed;
  }

  private async lockProduct(productId: string): Promise<LockedProduct> {
    const db = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    await lockCatalogLifecycle(db, 'shared');
    const rows = await db.$queryRaw<LockedProduct[]>(Prisma.sql`
      SELECT "id", "type"::text AS "type", "hasVariants", "soldInBulk"
        FROM "products"
       WHERE "tenantId" = ${tenantId} AND "id" = ${productId}
       FOR UPDATE`);
    if (!rows[0]) throw productNotFound();
    return rows[0];
  }

  private async resolveVariant(
    product: LockedProduct,
    variantId: string | null,
  ): Promise<string | null> {
    if (!product.hasVariants) {
      if (variantId) {
        throw unprocessable(
          'PRESENTATION_VARIANT_NOT_ALLOWED',
          'This product has no variants: send variantId null',
        );
      }
      return null;
    }
    if (!variantId) {
      throw unprocessable(
        'PRESENTATION_VARIANT_REQUIRED',
        'This product has variants: send the variantId the presentation draws from',
      );
    }
    const variant = await this.tenantPrisma.getClient().variant.findFirst({
      where: {
        id: variantId,
        productId: product.id,
        tenantId: this.tenantPrisma.getTenantId(),
      },
      select: { id: true },
    });
    if (!variant) throw variantNotFound();
    return variant.id;
  }

  private async assertCodesFree(
    sku: string | null,
    barcode: string | null,
    exclude: { presentationId?: string },
  ): Promise<void> {
    if (sku && (await this.productRepo.isSkuTaken(sku, exclude))) {
      throw conflict('SKU_IN_USE', `SKU "${sku}" already exists`, { sku });
    }
    if (barcode) {
      const owner = await claimBarcode(this.tenantPrisma, barcode, exclude);
      if (owner) throw barcodeInUse(owner);
    }
  }

  /** One transaction; a barcode unique-index violation → the same 409. */
  private async write<T>(
    barcode: string | null,
    exclude: { presentationId?: string },
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await this.tenantPrisma.runInTransaction(work);
    } catch (error) {
      if (
        barcode &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw barcodeInUse(
          await findBarcodeOwner(this.tenantPrisma, barcode, exclude),
        );
      }
      throw error;
    }
  }
}

function assertBulk(product: LockedProduct): void {
  if (product.type === 'SERVICE' || !product.soldInBulk) {
    throw unprocessable(
      'PRODUCT_NOT_BULK',
      'Presentations are only available for products sold in bulk (POST /products/:id/bulk)',
    );
  }
}

function normalizeSku(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed.toUpperCase();
}

function parseCode(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const parsed = parseBarcode(raw);
  if (!parsed.ok) {
    throw badRequest('BARCODE_INVALID', `Invalid barcode (${parsed.reason})`, {
      reason: parsed.reason,
    });
  }
  return parsed.value;
}

function barcodeInUse(owner: BarcodeOwner | null) {
  return conflict(
    'BARCODE_IN_USE',
    'This barcode is already assigned to another product, variant or presentation',
    { owner },
  );
}
