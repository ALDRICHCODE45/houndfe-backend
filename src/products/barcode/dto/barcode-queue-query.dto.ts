/**
 * barcode-assignment / T1 (S3) — query of GET /products/barcode-queue.
 *
 * `search`: every word must match the product name, the variant name or the
 * line SKU (case-insensitive). `categoryId`: product category. `page` is
 * 1-based (default 1); `limit` defaults to 50, max 100. Unknown keys → 400.
 */
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, Max, Min } from 'class-validator';

export class BarcodeQueueQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
