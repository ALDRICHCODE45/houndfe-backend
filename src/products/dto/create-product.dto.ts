import {
  IsString,
  IsNumber,
  IsOptional,
  IsBoolean,
  IsEnum,
  IsArray,
  ArrayUnique,
  ArrayMaxSize,
  IsUUID,
  ValidateIf,
  IsInt,
  IsUrl,
  IsDateString,
  Min,
  MaxLength,
  MinLength,
  Validate,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { CatalogStockPresentation } from '@prisma/client';
import {
  coerceCatalogCustomQuantity,
  OnlineStockCustomQuantityConstraint,
  OnlineStockCustomQtyRequiredConstraint,
} from './catalog-stock-custom-quantity.validator';
import { VariantOptionValueDto } from './variant.dto';
import { AlsoCreateInTargetDto } from './also-create-in.dto';

class PurchaseCostDto {
  @IsEnum(['NET', 'GROSS'])
  mode: 'NET' | 'GROSS';

  @IsNumber()
  @Min(0)
  valueCents: number;
}

// ── Inline sub-resource DTOs for atomic product creation ──

export class CreateVariantInlineDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  option?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  value?: string;

  /** multi-axis-variants (S2) — one value per product axis (see CreateVariantDto). */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VariantOptionValueDto)
  options?: VariantOptionValueDto[];

  @IsOptional()
  @IsString()
  sku?: string;

  @IsOptional()
  @IsString()
  barcode?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  quantity?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  minQuantity?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  purchaseNetCostCents?: number | null;
}

/**
 * multi-axis-variants / T1 (S1) — one product axis; its position is its
 * index in `axes`. Uniqueness (case/accent-insensitive) and the 20-axis cap
 * are service rules with their own error codes.
 */
export class CreateProductAxisInlineDto {
  @IsString()
  @MaxLength(50)
  name: string;
}

export class CreateLotInlineDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  lotNumber: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  quantity?: number;

  @IsOptional()
  @IsDateString()
  manufactureDate?: string;

  @IsDateString()
  expirationDate: string;
}

export class InlineTierPriceDto {
  @IsInt()
  @Min(0)
  minQuantity: number;

  @IsNumber()
  @Min(0)
  priceCents: number;
}

export class CreatePriceListInlineDto {
  @IsString()
  priceListId: string;

  @IsNumber()
  @Min(0)
  priceCents: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => InlineTierPriceDto)
  tierPrices?: InlineTierPriceDto[];
}

export class CreateImageInlineDto {
  @IsString()
  @IsUrl()
  url: string;

  @IsOptional()
  @IsBoolean()
  isMain?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  sortOrder?: number;
}

/**
 * Inline ServiceDetail DTO — optional sub-resource for SERVICE products.
 *
 * `capacity` represents the maximum number of bookings/pets/attendees the
 * service can host at once. `notes` is a free-form string the merchant
 * uses to record the service schedule, inclusions, etc. Both fields are
 * nullable at the DB layer (the table keeps a 1:1 row even for the
 * `Paseo de perros` MVP, which stores nothing in either column). The DTO
 * accepts absent or null to match.
 */
export class ServiceDetailDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  capacity?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

/**
 * Case-normalizing uniqueness key for `supportedCatalogPriceListIds`.
 * PostgreSQL UUID identity treats textual case variants of the same UUID
 * as the same value, so string elements are lowercased before the
 * `@ArrayUnique` comparison. Non-string elements pass through untouched:
 * decorator execution order is not guaranteed, so this must never throw —
 * `@IsUUID` owns element typing.
 */
export function catalogPriceListIdUniquenessKey(value: unknown): unknown {
  return typeof value === 'string' ? value.toLowerCase() : value;
}

export class CreateProductDto {
  @IsString()
  @MaxLength(100)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  location?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsEnum(['PRODUCT', 'SERVICE'])
  type?: 'PRODUCT' | 'SERVICE';

  @IsOptional()
  @IsString()
  sku?: string;

  @IsOptional()
  @IsString()
  barcode?: string;

  @IsOptional()
  @IsEnum([
    'UNIDAD',
    'CAJA',
    'BOLSA',
    'METRO',
    'CENTIMETRO',
    'KILOGRAMO',
    'GRAMO',
    'LITRO',
    'HORA',
    'SESION',
    'DIA',
    'CONSULTA',
    'CURSO',
    'PAQUETE',
  ])
  unit?: string;

  @IsOptional()
  @IsString()
  satKey?: string;

  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsOptional()
  @IsString()
  brandId?: string;

  @IsOptional()
  @IsBoolean()
  sellInPos?: boolean;

  @IsOptional()
  @IsBoolean()
  includeInOnlineCatalog?: boolean;

  /**
   * Online-catalog price display (design.md §6): hides sell prices on
   * the public catalog even when the product is included.
   */
  @IsOptional()
  @IsBoolean()
  hidePriceInOnlineCatalog?: boolean;
  /**
   * Online-catalog price-list allowlist (design.md §6.1). Omitted or
   * `[]` means all tenant-public price lists. Optionality is
   * undefined-only on purpose (`ValidateIf`, not `@IsOptional`): an
   * explicit `null` must be validated — and rejected — rather than
   * silently skipped by the null-tolerant optional check, so create and
   * PATCH share the identical contract. Elements must be UUID v4 strings
   * that are unique case-insensitively (two textual case variants of the
   * same UUID are one duplicate value); tenant binding of a non-empty
   * array is service-level validation owned by a later work unit, not
   * the DTO.
   */
  @ValidateIf(
    (o: { supportedCatalogPriceListIds?: unknown }) =>
      o.supportedCatalogPriceListIds !== undefined,
  )
  @IsArray()
  @ArrayUnique(catalogPriceListIdUniquenessKey)
  @IsUUID('4', { each: true })
  supportedCatalogPriceListIds?: string[];

  /**
   * Online-catalog stock presentation (design.md §6). Explicit `null`
   * is valid (clears the override); omission on PATCH keeps the stored
   * value. Cross-field rules with the custom quantity live in
   * `catalog-stock-custom-quantity.validator.ts`; the service
   * re-validates the omitted-mode case against merged state on PATCH.
   */
  @IsOptional()
  @IsEnum(CatalogStockPresentation)
  @Validate(OnlineStockCustomQtyRequiredConstraint)
  onlineStockPresentation?: CatalogStockPresentation | null;

  /**
   * Custom display quantity — integer >= 0, only meaningful with
   * `CUSTOM_QUANTITY`. No `@IsOptional` on purpose: the cross-field
   * constraint owns null/omitted handling (the mode-side guard
   * re-checks the PATCH skipped-null case).
   */
  @Transform(coerceCatalogCustomQuantity)
  @Validate(OnlineStockCustomQuantityConstraint)
  onlineStockPresentationCustomQty?: number | null;

  @IsOptional()
  @IsBoolean()
  requiresPrescription?: boolean;

  @IsOptional()
  @IsBoolean()
  chargeProductTaxes?: boolean;

  @IsOptional()
  @IsEnum(['IVA_16', 'IVA_8', 'IVA_0', 'IVA_EXENTO'])
  ivaRate?: string;

  @IsOptional()
  @IsEnum([
    'NO_APLICA',
    'IEPS_160',
    'IEPS_53',
    'IEPS_50',
    'IEPS_30_4',
    'IEPS_30',
    'IEPS_26_5',
    'IEPS_25',
    'IEPS_9',
    'IEPS_8',
    'IEPS_7',
    'IEPS_6',
    'IEPS_3',
    'IEPS_0',
  ])
  iepsRate?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => PurchaseCostDto)
  purchaseCost?: PurchaseCostDto;

  @IsOptional()
  @IsBoolean()
  useStock?: boolean;

  @IsOptional()
  @IsBoolean()
  useLotsAndExpirations?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  quantity?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  minQuantity?: number;

  @IsOptional()
  @IsBoolean()
  hasVariants?: boolean;

  // Selling price — redirected to PUBLICO (default) price list. Not a product column.
  @IsOptional()
  @IsNumber()
  @Min(0)
  priceCents?: number;

  // ── Inline sub-resources (optional, atomic creation) ──

  /**
   * multi-axis-variants (S1) — ordered axes (e.g. Tamaño, Color). Requires
   * `hasVariants`; every inline variant then carries one value per axis.
   * Create-only: axis editing is a separate contract (S5).
   */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateProductAxisInlineDto)
  axes?: CreateProductAxisInlineDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateVariantInlineDto)
  variants?: CreateVariantInlineDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateLotInlineDto)
  lots?: CreateLotInlineDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreatePriceListInlineDto)
  priceLists?: CreatePriceListInlineDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateImageInlineDto)
  images?: CreateImageInlineDto[];

  /**
   * ServiceDetail payload — only meaningful when `type === 'SERVICE'`.
   * The product's `type` is what actually persists the row at the DB
   * layer; this DTO only validates the optional fields. The service
   * layer (`ProductsService.create`) will upsert a `service_details`
   * row in the same transaction, ignoring the field for PRODUCTs.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => ServiceDetailDto)
  serviceDetail?: ServiceDetailDto;

  /**
   * linked-products / T3 (doc 75 §4.1) — also create this product in other
   * branches. Create-only: `ProductsController` strips it, creates the source
   * as usual and then copies it per branch (`linkedCopies` in the response).
   * Omitted from UpdateProductDto.
   *
   * Undefined-only on purpose (`ValidateIf`, not `@IsOptional`): `null` must
   * reach `@IsArray` and answer 400, never slip through to the copy.
   */
  @ValidateIf((o: CreateProductDto) => o.alsoCreateIn !== undefined)
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => AlsoCreateInTargetDto)
  alsoCreateIn?: AlsoCreateInTargetDto[];
}
