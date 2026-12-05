import { IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';

export class UpdatePriceListDto {
  @IsOptional()
  @IsString()
  @MaxLength(50)
  name?: string;

  /**
   * audit-fixes D33 — «Nombre para clientes». Explicit `null` (or a blank
   * string) clears it; omission keeps it. Allowed on the default PUBLICO
   * list, whose internal `name` stays protected.
   */
  @ValidateIf((_object, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(60)
  customerFacingName?: string | null;
}
