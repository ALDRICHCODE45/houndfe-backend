/**
 * ProductsController - HTTP Adapter (Driver Port).
 *
 * Translates HTTP requests to service calls.
 * Handles: Product CRUD + subresources (variants, lots, price lists, images).
 */
import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  Query,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  Optional,
  ForbiddenException,
  UseGuards,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { ProductsService } from './products.service';
import { ProductLinkCopies } from '../product-links/copies/product-link-copies.service';
import { ProductCostVisibilityInterceptor } from './product-cost-visibility';
import { CreateProductDto } from './dto/create-product.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { ListProductsQueryDto } from './dto/list-products-query.dto';
import { CreateVariantDto, UpdateVariantDto } from './dto/variant.dto';
import { CreateLotDto, UpdateLotDto } from './dto/lot.dto';
import { UpdatePriceListDto } from './dto/price-list.dto';
import { CreateImageDto } from './dto/image.dto';
import {
  AddProductAxisDto,
  RenameProductAxisDto,
  ReorderProductAxesDto,
} from './dto/product-axis.dto';
import {
  BulkUpsertVariantPricesDto,
  UpsertVariantPriceDto,
} from './dto/variant-price.dto';

@Controller('products')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
// audit-fixes D3 — cost and margins only with read:ProductCost.
@UseInterceptors(ProductCostVisibilityInterceptor)
export class ProductsController {
  constructor(
    private readonly productsService: ProductsService,
    // linked-products / T3 — always provided by ProductsModule; optional only
    // so controller-level specs that never send `alsoCreateIn` need no stub.
    @Optional() private readonly linkedCopies?: ProductLinkCopies,
  ) {}

  // ==================== Product CRUD ====================

  /**
   * linked-products / T3 (doc 75 §4.1) — without `alsoCreateIn` this is the
   * usual create, untouched. With it: the LINKED_* 400s are checked first
   * (nothing is created when they fire), the source is created as usual (its
   * own transaction, committed first), then each target branch gets its copy
   * (`ref.index` = position in the body `variants`) and the response adds
   * `linkedCopies` ({ groupId, results }). A target never fails the request.
   */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['create', 'Product'])
  async create(
    @Body() dto: CreateProductDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    const { alsoCreateIn } = dto;
    if (alsoCreateIn === undefined) return this.productsService.create(dto);

    // TenantContextGuard already refuses a token without a tenant.
    if (!user?.tenantId)
      throw new ForbiddenException('Tenant context required');
    if (!this.linkedCopies) {
      throw new Error('alsoCreateIn: ProductLinkCopies is not wired');
    }
    this.linkedCopies.assertTargets(user.tenantId, alsoCreateIn);
    delete dto.alsoCreateIn;
    const product = (await this.productsService.create(dto)) as {
      id: string;
    };
    if (!alsoCreateIn.length) {
      return { ...product, linkedCopies: { groupId: null, results: [] } };
    }
    const outcome = await this.linkedCopies.copy({
      actorId: user.userId,
      sourceTenantId: user.tenantId,
      sourceProductId: product.id,
      targets: alsoCreateIn,
      bodyVariants: dto.variants,
    });
    return {
      ...product,
      linkedCopies: outcome ?? { groupId: null, results: [] },
    };
  }

  @Get()
  @RequirePermissions(['read', 'Product'])
  findAll(@Query() query: ListProductsQueryDto) {
    return this.productsService.findAll(query);
  }

  @Get(':id')
  @RequirePermissions(['read', 'Product'])
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.productsService.findOne(id);
  }

  @Patch(':id')
  @RequirePermissions(['update', 'Product'])
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.productsService.update(id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['delete', 'Product'])
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.productsService.remove(id);
  }

  /**
   * audit-fixes PRODUCTOS-08 — «Archivar» instead of deleting (always
   * allowed, also with sales). Hidden from the POS catalog, the online store
   * and the default list; history untouched. Gated by `update:Product`
   * (reversible edit of the product, like the customer archive routes), not
   * `delete:Product`. 200 with the detail; idempotent.
   */
  @Post(':id/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Product'])
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.productsService.archive(id, user.userId);
  }

  @Post(':id/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Product'])
  restore(@Param('id', ParseUUIDPipe) id: string) {
    return this.productsService.restore(id);
  }

  // ==================== Axes (multi-axis-variants T2, S5) ====================
  // Editing the product's axes is a product edit (`update:Product`, like
  // PATCH /products/:id and the variant writes); removing an axis keeps every
  // variant, only its value on that axis goes. Each answers the product detail.

  @Post(':id/axes')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['update', 'Product'])
  addAxis(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddProductAxisDto,
  ) {
    return this.productsService.addAxis(id, dto);
  }

  @Put(':id/axes/order')
  @RequirePermissions(['update', 'Product'])
  reorderAxes(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReorderProductAxesDto,
  ) {
    return this.productsService.reorderAxes(id, dto);
  }

  @Patch(':id/axes/:axisId')
  @RequirePermissions(['update', 'Product'])
  renameAxis(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('axisId', ParseUUIDPipe) axisId: string,
    @Body() dto: RenameProductAxisDto,
  ) {
    return this.productsService.renameAxis(id, axisId, dto);
  }

  @Delete(':id/axes/:axisId')
  @RequirePermissions(['update', 'Product'])
  removeAxis(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('axisId', ParseUUIDPipe) axisId: string,
  ) {
    return this.productsService.removeAxis(id, axisId);
  }

  // ==================== Variants ====================

  @Post(':id/variants')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['update', 'Product'])
  addVariant(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateVariantDto,
  ) {
    return this.productsService.addVariant(id, dto);
  }

  @Get(':id/variants')
  @RequirePermissions(['read', 'Product'])
  getVariants(@Param('id', ParseUUIDPipe) id: string) {
    return this.productsService.getVariants(id);
  }

  @Patch(':id/variants/:variantId')
  @RequirePermissions(['update', 'Product'])
  updateVariant(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('variantId', ParseUUIDPipe) variantId: string,
    @Body() dto: UpdateVariantDto,
  ) {
    return this.productsService.updateVariant(id, variantId, dto);
  }

  @Delete(':id/variants/:variantId')
  @HttpCode(HttpStatus.NO_CONTENT)
  // R1 correction — removing a variant permanently deletes variant data.
  @RequirePermissions(['delete', 'Product'])
  removeVariant(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('variantId', ParseUUIDPipe) variantId: string,
  ) {
    return this.productsService.removeVariant(id, variantId);
  }

  @Get(':productId/variants/:variantId/prices')
  @RequirePermissions(['read', 'Product'])
  getVariantPrices(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Param('variantId', ParseUUIDPipe) variantId: string,
  ) {
    return this.productsService.getVariantPrices(productId, variantId);
  }

  @Put(':productId/variants/:variantId/prices/:priceListId')
  @RequirePermissions(['update', 'Product'])
  upsertVariantPrice(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Param('variantId', ParseUUIDPipe) variantId: string,
    @Param('priceListId', ParseUUIDPipe) priceListId: string,
    @Body() dto: UpsertVariantPriceDto,
  ) {
    return this.productsService.upsertVariantPrice(
      productId,
      variantId,
      priceListId,
      dto,
    );
  }

  @Delete(':productId/variants/:variantId/prices/:priceListId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['update', 'Product'])
  removeVariantPrice(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Param('variantId', ParseUUIDPipe) variantId: string,
    @Param('priceListId', ParseUUIDPipe) priceListId: string,
  ) {
    return this.productsService.removeVariantPrice(
      productId,
      variantId,
      priceListId,
    );
  }

  @Put(':productId/variants/:variantId/prices')
  @RequirePermissions(['update', 'Product'])
  bulkUpsertVariantPrices(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Param('variantId', ParseUUIDPipe) variantId: string,
    @Body() dto: BulkUpsertVariantPricesDto,
  ) {
    return this.productsService.bulkUpsertVariantPrices(
      productId,
      variantId,
      dto,
    );
  }

  // ==================== Lots ====================

  @Post(':id/lots')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['update', 'Product'])
  addLot(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateLotDto) {
    return this.productsService.addLot(id, dto);
  }

  @Get(':id/lots')
  @RequirePermissions(['read', 'Product'])
  getLots(@Param('id', ParseUUIDPipe) id: string) {
    return this.productsService.getLots(id);
  }

  @Patch(':id/lots/:lotId')
  @RequirePermissions(['update', 'Product'])
  updateLot(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lotId', ParseUUIDPipe) lotId: string,
    @Body() dto: UpdateLotDto,
  ) {
    return this.productsService.updateLot(id, lotId, dto);
  }

  @Delete(':id/lots/:lotId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['update', 'Product'])
  removeLot(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lotId', ParseUUIDPipe) lotId: string,
  ) {
    return this.productsService.removeLot(id, lotId);
  }

  // ==================== Price Lists ====================

  @Get(':id/price-lists')
  @RequirePermissions(['read', 'Product'])
  getPriceLists(@Param('id', ParseUUIDPipe) id: string) {
    return this.productsService.getPriceLists(id);
  }

  @Patch(':id/price-lists/:priceListId')
  @RequirePermissions(['update', 'Product'])
  updatePriceList(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('priceListId', ParseUUIDPipe) priceListId: string,
    @Body() dto: UpdatePriceListDto,
  ) {
    return this.productsService.updatePriceList(id, priceListId, dto);
  }

  // ==================== Images ====================

  /**
   * POST /products/:id/images - Upload product image (multipart)
   * Spec: R6 (S15, S16) - Upload product image via file storage
   */
  @Post(':id/images/upload')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['update', 'Product'])
  @UseInterceptors(FileInterceptor('file'))
  async uploadProductImage(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.productsService.uploadProductImage(id, file, user.userId);
  }

  /**
   * POST /products/:id/variants/:variantId/images - Upload variant image (multipart)
   * Spec: R7 (S18, S19) - Upload variant image via file storage
   */
  @Post(':id/variants/:variantId/images/upload')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['update', 'Product'])
  @UseInterceptors(FileInterceptor('file'))
  async uploadVariantImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('variantId', ParseUUIDPipe) variantId: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.productsService.uploadVariantImage(
      id,
      variantId,
      file,
      user.userId,
    );
  }

  @Post(':id/images')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['update', 'Product'])
  addImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateImageDto,
  ) {
    return this.productsService.addImage(id, dto);
  }

  @Get(':id/images')
  @RequirePermissions(['read', 'Product'])
  getImages(@Param('id', ParseUUIDPipe) id: string) {
    return this.productsService.getImages(id);
  }

  @Patch(':id/images/:imageId/main')
  @RequirePermissions(['update', 'Product'])
  setMainImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
  ) {
    return this.productsService.setMainImage(id, imageId);
  }

  @Delete(':id/images/:imageId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['update', 'Product'])
  removeImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
  ) {
    return this.productsService.removeImage(id, imageId);
  }
}
