/**
 * linked-customers / T5 (doc 76 §5.2, §5.4) — bodies and query of the pair
 * decisions. Shapes only (400 from the global pipe); meaning in
 * CustomerDecisions.
 */
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const MAX_ID = 100;

export class DecisionOtherDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID)
  tenantId!: string;

  /** Visible id (READ / EDIT access); else `matchToken`. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID)
  customerId?: string;

  /** From `POST /customers/duplicate-check` (opaque, valid 1 h). */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  matchToken?: string;
}

export class CreateDecisionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID)
  customerId!: string;

  @ValidateNested()
  @Type(() => DecisionOtherDto)
  other!: DecisionOtherDto;

  @IsIn(['SAME', 'DISTINCT', 'LATER'])
  answer!: 'SAME' | 'DISTINCT' | 'LATER';
}

export class ResolveDecisionDto {
  @IsIn(['SAME', 'DISTINCT'])
  answer!: 'SAME' | 'DISTINCT';
}

export class ListDecisionsQueryDto {
  @IsOptional()
  @IsIn(['PENDING', 'DISTINCT'])
  status?: 'PENDING' | 'DISTINCT';

  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}
