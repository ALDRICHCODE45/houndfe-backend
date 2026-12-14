/**
 * linked-customers / T5 (doc 76 §5.5) — body of `POST /customer-links`.
 * The shape is validated here (400 from the global pipe); the 200-group
 * limit by CustomerLinker (400 INVALID_ARGUMENT), the meaning (branches,
 * customers) by the linker.
 */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

const MAX_ID = 100;
/** Generous: a group has at most one customer per branch. */
const MAX_MEMBERS = 100;

export class CustomerLinkMemberDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID)
  tenantId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID)
  customerId!: string;
}

export class CustomerLinkGroupDto {
  @IsArray()
  @ArrayMaxSize(MAX_MEMBERS)
  @ValidateNested({ each: true })
  @Type(() => CustomerLinkMemberDto)
  members!: CustomerLinkMemberDto[];
}

export class CreateCustomerLinksDto {
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CustomerLinkGroupDto)
  groups!: CustomerLinkGroupDto[];
}
