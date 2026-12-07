/**
 * barcode-assignment / T1 (S2, S4) — body of
 * PATCH /products/:id/barcode and PATCH /products/:id/variants/:variantId/barcode.
 *
 * `barcode` is REQUIRED: a string assigns it (format rule in
 * ../barcode-format.ts), `null` removes it. The global pipe forbids any other
 * key (400), so this route can never touch another product field.
 */
import { IsString, ValidateIf } from 'class-validator';

export class AssignBarcodeDto {
  @ValidateIf((_, value) => value !== null)
  @IsString()
  barcode!: string | null;
}
