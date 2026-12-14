/**
 * linked-products / T10 (S9, S13) — link existing products, pair variants,
 * unlink (doc 75 §6.2-§6.4):
 *
 *   POST   /product-links                  read:Product in the session branch;
 *                                          each involved branch is authorized
 *                                          by ProductLinker (update:Product)
 *   PUT    /products/:id/linked/variants   update:Product in the session
 *                                          branch + every branch named
 *   DELETE /products/:id/link              update:Product in the session
 *                                          branch only
 *
 * Writes answer `Cache-Control: no-store`. POST answers 200 with per-group
 * results (like `POST /product-links/copies`), even when nothing is linked.
 * The person and the session branch come only from the JWT. The product
 * routes have three / two path segments after `products/` that
 * ProductsController does not use.
 */
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import type { LinkedVariantView, LinkOutcome } from './link.types';
import { LinkedVariantPairing } from './linked-variant-pairing';
import {
  CreateProductLinksDto,
  PairLinkedVariantsDto,
} from './product-link.dto';
import { ProductLinker } from './product-linker';
import { ProductUnlinker } from './product-unlinker';

const sessionOf = (user: AuthenticatedUser): string => {
  // TenantContextGuard already refuses a token without a tenant.
  if (!user.tenantId) throw new ForbiddenException('Tenant context required');
  return user.tenantId;
};

@Controller('product-links')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ProductLinkController {
  constructor(private readonly linker: ProductLinker) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Product'])
  link(
    @Body() dto: CreateProductLinksDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<LinkOutcome> {
    return this.linker.link(user.userId, sessionOf(user), {
      dryRun: dto.dryRun,
      groups: dto.groups.map((g) => ({
        members: g.members.map((m) => ({
          tenantId: m.tenantId,
          productId: m.productId,
        })),
      })),
    });
  }
}

@Controller('products')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class LinkedVariantsController {
  constructor(
    private readonly pairing: LinkedVariantPairing,
    private readonly unlinker: ProductUnlinker,
  ) {}

  @Put(':id/linked/variants')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'Product'])
  pair(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PairLinkedVariantsDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ variants: LinkedVariantView[] }> {
    return this.pairing.pair(
      user.userId,
      sessionOf(user),
      id,
      dto.links.map((l) => ({
        variantId: l.variantId,
        tenantId: l.tenantId,
        targetVariantId: l.targetVariantId,
      })),
    );
  }

  @Delete(':id/link')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'Product'])
  async unlink(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.unlinker.unlink(user.userId, sessionOf(user), id);
  }
}
