/**
 * barcode-assignment / T1 (S2–S4) — assign / remove the barcode of a simple
 * product or of a variant, and the quick-load queue of lines without one.
 *
 * Errors use the `{ statusCode, code, message, … }` envelope:
 *   400 BARCODE_INVALID (+ reason)       — see barcode-format.ts
 *   404 PRODUCT_NOT_FOUND / VARIANT_NOT_FOUND — also another tenant's rows
 *   409 BARCODE_IN_USE (+ owner)         — another product / variant of the
 *                                          tenant holds the code (or its
 *                                          UPC-A ↔ EAN-13 twin)
 *   422 PRODUCT_HAS_VARIANTS / PRODUCT_HAS_NO_VARIANTS /
 *       SERVICE_CANNOT_HAVE_BARCODE      — wrong target (SERVICE: on both
 *                                          routes, when assigning a code)
 *
 * `{barcode: null}` on a SERVICE (or a variant under one) is allowed on both
 * routes, whatever its hasVariants flag: it only removes a leftover code
 * written before the SERVICE rules (removal only; assigning stays 422).
 *
 * Race safety: the owner check runs under the code's advisory lock (product
 * vs variant included), the same shared claimBarcode the product form takes;
 * a unique-index violation raised by the write (any other writer won) maps
 * to the same 409. No cache sits between this write and `GET /search` (it reads
 * PostgreSQL), so the exact search finds the code once this returns.
 *
 * Idempotent by value (PATCH sets the code; repeating it changes nothing),
 * so no Idempotency-Key is required (the products module uses none).
 */
import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  parseBarcode,
  type BarcodeFormat,
  type BarcodeRejection,
} from './barcode-format';
import {
  ProductBarcodeRepository,
  type BarcodeOwner,
  type BarcodeQueueQuery,
  type BarcodeQueueRow,
} from './product-barcode.repository';

export interface BarcodeAssignmentResult {
  productId: string;
  variantId: string | null;
  name: string;
  variantName: string | null;
  sku: string | null;
  barcode: string | null;
  format: BarcodeFormat | null;
}

export interface BarcodeQueuePage {
  items: BarcodeQueueRow[];
  total: number;
  page: number;
  limit: number;
}

const REJECTION_MESSAGES: Readonly<Record<BarcodeRejection, string>> = {
  EMPTY: 'Invalid barcode: empty (send null to remove it)',
  TOO_LONG: 'Invalid barcode: at most 48 characters',
  CONTROL_CHARACTER: 'Invalid barcode: control characters are not allowed',
  NON_ASCII: 'Invalid barcode: only printable ASCII characters are allowed',
  CHECKSUM: 'Invalid barcode: wrong GS1 check digit',
};

const IN_USE_MESSAGE =
  'This barcode is already assigned to another product or variant';

type Exclude = { productId?: string; variantId?: string };

@Injectable()
export class ProductBarcodeService {
  constructor(private readonly repo: ProductBarcodeRepository) {}

  async assignProductBarcode(
    productId: string,
    raw: string | null,
  ): Promise<BarcodeAssignmentResult> {
    const parsed = this.parse(raw);
    const exclude: Exclude = { productId };
    return this.write(parsed, exclude, async () => {
      const product = await this.repo.lockProduct(productId);
      if (!product) throw productNotFound();
      if (product.type === 'SERVICE') {
        if (parsed) throw serviceCannotHaveBarcode();
      } else if (product.hasVariants) {
        throw unprocessable(
          'PRODUCT_HAS_VARIANTS',
          'This product has variants: assign the barcode to each variant (PATCH /products/:id/variants/:variantId/barcode)',
        );
      }
      await this.claim(parsed, exclude);
      await this.repo.setProductBarcode(productId, parsed?.value ?? null);
      return {
        productId,
        variantId: null,
        name: product.name,
        variantName: null,
        sku: product.sku,
        barcode: parsed?.value ?? null,
        format: parsed?.format ?? null,
      };
    });
  }

  async assignVariantBarcode(
    productId: string,
    variantId: string,
    raw: string | null,
  ): Promise<BarcodeAssignmentResult> {
    const parsed = this.parse(raw);
    const exclude: Exclude = { variantId };
    return this.write(parsed, exclude, async () => {
      const product = await this.repo.lockProduct(productId);
      if (!product) throw productNotFound();
      const variant = await this.repo.findVariant(productId, variantId);
      if (!variant) {
        throw new NotFoundException({
          statusCode: HttpStatus.NOT_FOUND,
          code: 'VARIANT_NOT_FOUND',
          message: 'Variant not found',
        });
      }
      if (product.type === 'SERVICE') {
        if (parsed) throw serviceCannotHaveBarcode();
      } else if (!product.hasVariants) {
        throw unprocessable(
          'PRODUCT_HAS_NO_VARIANTS',
          'This product has no variants: assign the barcode to the product (PATCH /products/:id/barcode)',
        );
      }
      await this.claim(parsed, exclude);
      await this.repo.setVariantBarcode(variantId, parsed?.value ?? null);
      return {
        productId,
        variantId,
        name: product.name,
        variantName: variant.name,
        sku: variant.sku,
        barcode: parsed?.value ?? null,
        format: parsed?.format ?? null,
      };
    });
  }

  async listQueue(query: {
    search?: string;
    categoryId?: string;
    page?: number;
    limit?: number;
  }): Promise<BarcodeQueuePage> {
    const params: BarcodeQueueQuery = {
      search: query.search,
      categoryId: query.categoryId,
      page: query.page ?? 1,
      limit: query.limit ?? 50,
    };
    const { items, total } = await this.repo.listQueue(params);
    return { items, total, page: params.page, limit: params.limit };
  }

  /** null = remove; otherwise the normalized code or 400. */
  private parse(
    raw: string | null,
  ): { value: string; format: BarcodeFormat } | null {
    if (raw === null) return null;
    const parsed = parseBarcode(raw);
    if (!parsed.ok) {
      throw new BadRequestException({
        statusCode: HttpStatus.BAD_REQUEST,
        code: 'BARCODE_INVALID',
        reason: parsed.reason,
        message: REJECTION_MESSAGES[parsed.reason],
      });
    }
    return { value: parsed.value, format: parsed.format };
  }

  /** Under the code's advisory lock: 409 when somebody else holds it. */
  private async claim(
    parsed: { value: string } | null,
    exclude: Exclude,
  ): Promise<void> {
    if (!parsed) return;
    const owner = await this.repo.claimCode(parsed.value, exclude);
    if (owner) throw inUse(owner);
  }

  /** One transaction; a unique-index violation → the same 409. */
  private async write<T>(
    parsed: { value: string } | null,
    exclude: Exclude,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await this.repo.runInTransaction(work);
    } catch (err) {
      if (
        parsed &&
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw inUse(await this.repo.findOwner(parsed.value, exclude));
      }
      throw err;
    }
  }
}

function productNotFound(): NotFoundException {
  return new NotFoundException({
    statusCode: HttpStatus.NOT_FOUND,
    code: 'PRODUCT_NOT_FOUND',
    message: 'Product not found',
  });
}

function serviceCannotHaveBarcode(): UnprocessableEntityException {
  return unprocessable(
    'SERVICE_CANNOT_HAVE_BARCODE',
    'SERVICE products cannot have a barcode',
  );
}

function unprocessable(
  code: string,
  message: string,
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
    code,
    message,
  });
}

function inUse(owner: BarcodeOwner | null): ConflictException {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: 'BARCODE_IN_USE',
    message: IN_USE_MESSAGE,
    owner,
  });
}
