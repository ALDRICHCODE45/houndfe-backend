/**
 * linked-customers / T8 (doc 76 §6) — bodies of POST
 * /customers/:id/linked/preview | apply. The shape is validated here (400
 * from the global pipe); the meaning of the keys and targets (LINKED_* 400s)
 * is checked by the services, before anything is read in a target or
 * written.
 */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

const MAX_KEYS = 200;
const MAX_TARGETS = 50;

export class LinkedCustomerPreviewDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_KEYS)
  @IsString({ each: true })
  changes!: string[];
}

export class LinkedCustomerApplyTargetDto {
  @IsString()
  @IsNotEmpty()
  tenantId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  token?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_KEYS)
  @IsString({ each: true })
  excludeChanges?: string[];
}

export class LinkedCustomerApplyDto extends LinkedCustomerPreviewDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_TARGETS)
  @ValidateNested({ each: true })
  @Type(() => LinkedCustomerApplyTargetDto)
  targets!: LinkedCustomerApplyTargetDto[];
}
