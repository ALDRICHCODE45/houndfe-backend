import {
  IsString,
  IsOptional,
  IsEmail,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  CREDIT_DAYS_MAX,
  CREDIT_DAYS_MIN,
  CREDIT_LIMIT_CENTS_MAX,
} from '../credit/customer-credit';
import { Type } from 'class-transformer';
import { MEXICAN_STATES } from '../domain/constants';
import { FISCAL_REGIMES } from '../domain/constants';
import { CreateAddressDto } from './address.dto';

export class CreateCustomerDto {
  // ── Basic info ──

  @IsString()
  @MaxLength(100)
  firstName: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  lastName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  phoneCountryCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  globalPriceListId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comments?: string;

  // ── Billing data (all optional) ──

  @IsOptional()
  @IsString()
  @MaxLength(200)
  businessName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  fiscalZipCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(13)
  rfc?: string;

  @IsOptional()
  @IsIn([...FISCAL_REGIMES])
  fiscalRegime?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  billingStreet?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  billingExteriorNumber?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  billingInteriorNumber?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  billingZipCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  billingNeighborhood?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  billingMunicipality?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  billingCity?: string;

  @IsOptional()
  @IsIn([...MEXICAN_STATES])
  billingState?: string;

  // ── Credit override (customer-credit / T1, S2) ──
  // null = follow the branch (TenantPosSettings); absent = unchanged. Sending
  // any of the four keys (null included) needs `update:CustomerCredit`
  // (403 otherwise, checked by the controller).

  @IsOptional()
  @IsBoolean()
  creditEnabled?: boolean | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(CREDIT_LIMIT_CENTS_MAX)
  creditLimitCents?: number | null;

  @IsOptional()
  @IsInt()
  @Min(CREDIT_DAYS_MIN)
  @Max(CREDIT_DAYS_MAX)
  creditDays?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  creditNote?: string | null;

  // ── Inline addresses (optional, atomic creation) ──

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateAddressDto)
  addresses?: CreateAddressDto[];
}
