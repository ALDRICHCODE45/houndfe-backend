import { IsString, MaxLength, ValidateIf } from 'class-validator';

export class CreatePriceListDto {
  @IsString()
  @MaxLength(50)
  name: string;

  /**
   * audit-fixes D33 — «Nombre para clientes» shown in the store / chatbot
   * instead of the internal `name`. Optional, nullable; blank clears it.
   */
  @ValidateIf((_object, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(60)
  customerFacingName?: string | null;
}
