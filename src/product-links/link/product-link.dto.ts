/**
 * linked-products / T10 (doc 75 §6.2, §6.3) — bodies of `POST /product-links`
 * and `PUT /products/:id/linked/variants`. The shape is validated here (400
 * from the global pipe); the 200-group limit is checked by ProductLinker
 * (400 INVALID_ARGUMENT), and the meaning (branches, products, variants) by
 * the services.
 */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const MAX_ID = 100;
/** Generous: a group has at most one product per branch. */
const MAX_MEMBERS = 100;
const MAX_PAIRS = 200;

export class LinkMemberDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID)
  tenantId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID)
  productId!: string;
}

export class LinkGroupDto {
  @IsArray()
  @ArrayMaxSize(MAX_MEMBERS)
  @ValidateNested({ each: true })
  @Type(() => LinkMemberDto)
  members!: LinkMemberDto[];
}

export class CreateProductLinksDto {
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LinkGroupDto)
  groups!: LinkGroupDto[];
}

export class VariantPairDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID)
  variantId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID)
  tenantId!: string;

  /** null = unpair; must be sent explicitly. */
  @ValidateIf((o: VariantPairDto) => o.targetVariantId !== null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID)
  targetVariantId!: string | null;
}

export class PairLinkedVariantsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_PAIRS)
  @ValidateNested({ each: true })
  @Type(() => VariantPairDto)
  links!: VariantPairDto[];
}
