/**
 * bulk-selling / T1 (S2, S5) — HTTP routes of bulk («granel») products:
 *
 *   POST   /products/:id/bulk                          update:Product
 *   GET    /products/:id/presentations[?archived=]     read:Product
 *   POST   /products/:id/presentations                 update:Product
 *   PATCH  /products/:id/presentations/:presentationId update:Product
 *   DELETE /products/:id/presentations/:presentationId update:Product (archive)
 *
 * Contract: docs/frontend-handoff/73-granel.md. Errors use the
 * `{ statusCode, code, message, … }` envelope (bulk-http-errors.ts).
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { BulkPresentationsService } from './bulk-presentations.service';
import {
  ConvertBulkDto,
  CreatePresentationDto,
  ListPresentationsQueryDto,
  UpdatePresentationDto,
} from './dto/bulk.dto';
import { ProductBulkService } from './product-bulk.service';

@Controller('products')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ProductBulkController {
  constructor(
    private readonly bulk: ProductBulkService,
    private readonly presentations: BulkPresentationsService,
  ) {}

  /** 200 with the product detail (same shape as GET /products/:id). */
  @Post(':id/bulk')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Product'])
  convert(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ConvertBulkDto) {
    return this.bulk.convert(id, dto);
  }

  @Get(':id/presentations')
  @RequirePermissions(['read', 'Product'])
  list(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListPresentationsQueryDto,
  ) {
    return this.presentations.list(id, query.archived ?? 'exclude');
  }

  @Post(':id/presentations')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['update', 'Product'])
  create(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreatePresentationDto,
  ) {
    return this.presentations.create(id, dto);
  }

  @Patch(':id/presentations/:presentationId')
  @RequirePermissions(['update', 'Product'])
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('presentationId', ParseUUIDPipe) presentationId: string,
    @Body() dto: UpdatePresentationDto,
  ) {
    return this.presentations.update(id, presentationId, dto);
  }

  /** «Eliminar» archives: 200 with the archived presentation; idempotent. */
  @Delete(':id/presentations/:presentationId')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Product'])
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('presentationId', ParseUUIDPipe) presentationId: string,
  ) {
    return this.presentations.archive(id, presentationId);
  }
}
