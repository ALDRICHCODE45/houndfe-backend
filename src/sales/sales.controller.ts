/**
 * SalesController - HTTP Adapter (Driver Port) for POS Sales.
 *
 * Translates HTTP requests to service calls.
 * Handles: draft creation, item management (add, update quantity, clear), draft deletion.
 */
import {
  BadRequestException,
  Controller,
  Post,
  Patch,
  Put,
  Delete,
  Get,
  Body,
  Param,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  UseFilters,
  UseGuards,
  Headers,
  Req,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { SalesService } from './sales.service';
import { StockReservedForBackorderFilter } from './stock-reserved-for-backorder.filter';
import { CustomerPetErrorFilter } from './customer-pet-error.filter';
import { SetItemPetDto } from './dto/set-item-pet.dto';
import { AddItemDto } from './dto/add-item.dto';
import { UpdateItemQuantityDto } from './dto/update-item-quantity.dto';
import { OverrideItemPriceDto } from './dto/override-item-price.dto';
import { ApplyItemDiscountDto } from './dto/apply-item-discount.dto';
import { ChargeSaleDto } from './dto/charge-sale.dto';
import { GiftItemDto } from './dto/gift-item.dto';
import { AssignCustomerDto } from './dto/assign-customer.dto';
import { SetShippingAddressDto } from './dto/set-shipping-address.dto';
import { ApplyManualPromotionDto } from './dto/apply-manual-promotion.dto';
import { RemoveManualPromotionDto } from './dto/remove-manual-promotion.dto';
import { RemoveAppliedPromotionDto } from './dto/remove-applied-promotion.dto';
import { RestoreExcludedPromotionDto } from './dto/restore-excluded-promotion.dto';
import { SetPriceListDto } from './dto/set-price-list.dto';

@Controller('sales/drafts')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
// customer-pets / T3 — PET_NOT_FOUND / PET_CUSTOMER_MISMATCH / PET_ARCHIVED.
@UseFilters(CustomerPetErrorFilter)
export class SalesController {
  constructor(private readonly salesService: SalesService) {}

  /**
   * POST /sales/drafts — Open a new draft sale
   */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['create', 'Sale'])
  openDraft(@CurrentUser() user: AuthenticatedUser) {
    return this.salesService.openDraft(user.userId);
  }

  /**
   * GET /sales/drafts — Get all drafts for the authenticated user
   */
  @Get()
  @RequirePermissions(['read', 'Sale'])
  getUserDrafts(@CurrentUser() user: AuthenticatedUser) {
    return this.salesService.getUserDrafts(user.userId);
  }

  /**
   * pos-orders-shipping / T3 — GET /sales/drafts/:id: one draft, same shape
   * as the `GET /sales/drafts` rows (incl. `merchandiseTotalCents` and the
   * `order` block) so the POS restores a draft after a reload. Owner only
   * (404 otherwise), unless the caller holds `update:ShippingCharge` (the
   * manager who may edit any order draft).
   */
  @Get(':id')
  @RequirePermissions(['read', 'Sale'])
  getDraft(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: { ability?: { can(action: string, subject: string): boolean } },
  ) {
    return this.salesService.getDraft(
      id,
      user.userId,
      req.ability?.can('update', 'ShippingCharge') ?? false,
    );
  }

  /**
   * POST /sales/drafts/:id/items — Add item to a draft
   */
  @Post(':id/items')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  addItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddItemDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.addItem(id, user.userId, dto);
  }

  /**
   * PATCH /sales/drafts/:id/items/:itemId — Update item quantity
   */
  @Patch(':id/items/:itemId')
  @RequirePermissions(['update', 'Sale'])
  updateItemQuantity(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: UpdateItemQuantityDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.updateItemQuantity(id, user.userId, itemId, dto);
  }

  /**
   * PUT /sales/drafts/:id/items/:itemId/pet — customer-pets / T3 (contract
   * §4.2). `{ petId: uuid }` assigns an ACTIVE pet of the sale's customer to the
   * line (snapshot copied now); `{ petId: null }` clears it.
   */
  @Put(':id/items/:itemId/pet')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  setItemPet(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: SetItemPetDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.setItemPet(id, user.userId, itemId, dto);
  }

  /**
   * DELETE /sales/drafts/:id/items — Clear all items from a draft
   */
  @Delete(':id/items')
  @RequirePermissions(['update', 'Sale'])
  clearItems(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.clearItems(id, user.userId);
  }

  @Delete(':id/items/:itemId')
  @RequirePermissions(['update', 'Sale'])
  removeItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.removeItem(id, user.userId, itemId);
  }

  /**
   * DELETE /sales/drafts/:id — Delete a draft sale
   *
   * audit-fixes VENTAS-02 — gated by `update:Sale` (the permission that
   * builds the draft), not `delete:Sale` (which also cancels CONFIRMED
   * sales). The service only deletes the caller's OWN draft (ownership +
   * `ensureDraft`), so a cashier can discard tabs without being able to
   * cancel sales.
   */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['update', 'Sale'])
  deleteDraft(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.deleteDraft(id, user.userId);
  }

  @Put(':id/customer')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  assignCustomer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignCustomerDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.assignCustomer(id, user.userId, dto);
  }

  @Delete(':id/customer')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['update', 'Sale'])
  clearCustomer(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.clearCustomer(id, user.userId);
  }

  @Put(':id/shipping-address')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  setShippingAddress(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetShippingAddressDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.setShippingAddress(id, user.userId, dto);
  }

  @Delete(':id/shipping-address')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['update', 'Sale'])
  clearShippingAddress(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.clearShippingAddress(id, user.userId);
  }

  /**
   * WU3 — `PUT /sales/drafts/:id/price-list` (POS Price List Tiers).
   *
   * Cashier-explicit sale-level price-list binding. Body
   * `{ globalPriceListId: string | null }`:
   *   - present (UUID) → binds the sale to that list; reprices all
   *     non-sticky, non-override lines tier-aware immediately.
   *   - null            → clears the binding on a draft with non-
   *     override lines (those revert to the default list); sticky /
   *     per-item-override lines keep their own prices verbatim.
   *
   * Auth/RBAC: identical to the other draft-mutation routes
   * (`@UseGuards` at the controller + `@RequirePermissions(['update',
   * 'Sale'])`). The service layer is the source of truth on
   * ownership + DRAFT status + unknown-list rejection (returns 400).
   *
   * Response: the full repriced sale DTO with `globalPriceListId`
   * surfaced — the FE contract (spec scenario: "Set list on loaded
   * draft").
   */
  @Put(':id/price-list')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  setSalePriceList(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetPriceListDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.setSalePriceList(id, user.userId, dto);
  }

  @Get(':id/items/:itemId/available-prices')
  @RequirePermissions(['update', 'Sale'])
  getAvailablePrices(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.getAvailablePrices(id, itemId, user.userId);
  }

  @Patch(':id/items/:itemId/price')
  @RequirePermissions(['update', 'Sale'])
  overrideItemPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: OverrideItemPriceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.overrideItemPrice(id, itemId, dto, user.userId);
  }

  @Patch(':id/items/:itemId/discount')
  @RequirePermissions(['update', 'Sale'])
  applyItemDiscount(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: ApplyItemDiscountDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.applyItemDiscount(id, itemId, dto, user.userId);
  }

  @Delete(':id/items/:itemId/discount')
  @RequirePermissions(['update', 'Sale'])
  removeItemDiscount(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.removeItemDiscount(id, itemId, user.userId);
  }

  /**
   * zero-price-lines / S4 — «Regalar»: the line costs $0.00 with a manager
   * approval (`approval` mandatory; the approver needs
   * `validate:PriceOverride`, checked by the approval port). The caller only
   * needs `update:Sale`, like every draft edit.
   */
  @Post(':id/items/:itemId/gift')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  giftItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: GiftItemDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.giftItem(id, itemId, dto, user.userId);
  }

  /** zero-price-lines / S4 — undo a gift (no PIN: the price goes up). */
  @Delete(':id/items/:itemId/gift')
  @RequirePermissions(['update', 'Sale'])
  removeGift(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.removeGift(id, itemId, user.userId);
  }

  @Patch(':id/discount')
  @RequirePermissions(['update', 'Sale'])
  applyGlobalDiscount(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApplyItemDiscountDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.applyGlobalDiscount(id, dto, user.userId);
  }

  @Delete(':id/discount')
  @RequirePermissions(['update', 'Sale'])
  removeGlobalDiscount(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.removeGlobalDiscount(id, user.userId);
  }

  // restock-backorder / T5b — 409 STOCK_RESERVED_FOR_BACKORDER {available, reserved}.
  @Post(':id/charge')
  @UseFilters(StockReservedForBackorderFilter)
  @RequirePermissions(['update', 'Sale'])
  chargeDraft(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChargeSaleDto,
    @Headers('idempotency-key') idempotencyKey: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (!idempotencyKey?.trim()) {
      throw new BadRequestException('IDEMPOTENCY_KEY_REQUIRED');
    }

    return this.salesService.chargeDraft(id, user.userId, dto, idempotencyKey);
  }

  // ============================================================================
  // Work Unit 6 — Manual apply/remove + veto routes (6.1, 6.2, 6.3, 6.4)
  //
  // All four routes mirror the existing draft-mutation route conventions:
  // `@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)` is on
  // the controller (line 39), `@ParseUUIDPipe` validates ids, and
  // `@RequirePermissions(['update', 'Sale'])` enforces the same RBAC action
  // as addItem / updateItemQuantity / removeItem / assignCustomer. The
  // service layer additionally enforces ownership + DRAFT status.
  // ============================================================================

  /**
   * 6.1 — `GET /sales/drafts/:id/applicable-promotions`
   *
   * Returns the MANUAL promotions the seller can opt-in to on the
   * current draft. Read-only — does NOT mutate the draft state.
   */
  @Get(':id/applicable-promotions')
  @RequirePermissions(['update', 'Sale'])
  listApplicablePromotions(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.listApplicablePromotions(id, user.userId);
  }

  /**
   * 6.2 — `POST /sales/drafts/:id/manual-promotions/:promotionId`
   *
   * Opts a MANUAL promotion in. Reactivation path: if the id was
   * previously vetoed it is removed from the veto set. Body is
   * intentionally empty (path params carry the inputs).
   */
  @Post(':id/manual-promotions/:promotionId')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  applyManualPromotion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('promotionId', ParseUUIDPipe) promotionId: string,
    @Body() _dto: ApplyManualPromotionDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.applyManualPromotion(id, user.userId, promotionId);
  }

  /**
   * 6.3 — `DELETE /sales/drafts/:id/manual-promotions/:promotionId`
   *
   * Removes a MANUAL opt-in. Idempotent.
   */
  @Delete(':id/manual-promotions/:promotionId')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  removeManualPromotion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('promotionId', ParseUUIDPipe) promotionId: string,
    @Body() _dto: RemoveManualPromotionDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.removeManualPromotion(
      id,
      user.userId,
      promotionId,
    );
  }

  /**
   * 6.4 — `DELETE /sales/drafts/:id/promotions/:promotionId`
   *
   * Opted-in MANUAL promotion → opt-out (`update:Sale`, empty body).
   * AUTO-applied promotion → veto: adds the id to the per-draft veto set;
   * subsequent recomputes exclude it. pos-manager-approval / T2 (S4): the
   * automatic case also needs `delete:SalePromotion` (checked in the
   * service from the caller's ability, so the manual opt-out keeps working
   * with `update:Sale` only) and a body `{ reason }`. The Promotion catalog
   * is NEVER mutated by this route (6.5 invariant).
   */
  @Delete(':id/promotions/:promotionId')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  removeAppliedPromotion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('promotionId', ParseUUIDPipe) promotionId: string,
    @Body() dto: RemoveAppliedPromotionDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: { ability?: { can(action: string, subject: string): boolean } },
  ) {
    return this.salesService.removeAppliedPromotion(
      id,
      user.userId,
      promotionId,
      {
        reason: dto?.reason,
        canExcludeAutomatic:
          req.ability?.can('delete', 'SalePromotion') ?? false,
      },
    );
  }

  /**
   * pos-manager-approval / T2 (S4) —
   * `POST /sales/drafts/:id/promotions/:promotionId/restore`
   *
   * Re-applies a removed promotion (drops the veto, audited). It is back
   * only if the engine still finds it eligible. Optional body `{ reason }`.
   */
  @Post(':id/promotions/:promotionId/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'], ['delete', 'SalePromotion'])
  restoreExcludedPromotion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('promotionId', ParseUUIDPipe) promotionId: string,
    @Body() dto: RestoreExcludedPromotionDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: { ability?: { can(action: string, subject: string): boolean } },
  ) {
    return this.salesService.restoreExcludedPromotion(
      id,
      user.userId,
      promotionId,
      {
        reason: dto?.reason,
        canExcludeAutomatic:
          req.ability?.can('delete', 'SalePromotion') ?? false,
      },
    );
  }
}
