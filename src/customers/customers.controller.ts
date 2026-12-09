import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  ParseUUIDPipe,
  Query,
  HttpCode,
  HttpStatus,
  ForbiddenException,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AppAbility } from '../auth/authorization/domain/permission';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import {
  CustomersService,
  hasCreditOverride,
  type CustomerReadOptions,
} from './customers.service';

type RequestWithAbility = Request & { ability?: AppAbility };

/**
 * customer-credit / T1 (S3) — the `credit` block carries debt, so it is
 * returned only to callers who may read sales or customer credit (the same
 * rule as the listing metrics, plus `read:CustomerCredit`).
 */
export function creditReadOptions(
  req: RequestWithAbility,
): CustomerReadOptions {
  const ability = req.ability;
  return {
    withCredit:
      ability?.can('read', 'Sale') === true ||
      ability?.can('read', 'CustomerCredit') === true,
  };
}

/**
 * customer-credit / T1 (S2, S9) — sending any credit key (null included)
 * without `update:CustomerCredit` is a 403; nothing is written.
 */
function assertCreditEditAllowed(dto: object, req: RequestWithAbility): void {
  if (!hasCreditOverride(dto)) return;
  if (req.ability?.can('update', 'CustomerCredit') === true) return;
  throw new ForbiddenException({
    statusCode: HttpStatus.FORBIDDEN,
    error: 'CUSTOMER_CREDIT_FORBIDDEN',
    message: 'update:CustomerCredit is required to change customer credit',
  });
}
import { CreateCustomerDto } from './dto/create-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { CreateAddressDto, UpdateAddressDto } from './dto/address.dto';

@Controller('customers')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class CustomersController {
  constructor(private readonly customersService: CustomersService) {}

  // ==================== Customer CRUD ====================

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['create', 'Customer'])
  create(@Body() dto: CreateCustomerDto, @Req() req: RequestWithAbility) {
    assertCreditEditAllowed(dto, req);
    return this.customersService.create(dto, creditReadOptions(req));
  }

  @Get()
  @RequirePermissions(['read', 'Customer'])
  findAll(@Query('search') search?: string) {
    return this.customersService.findAll(search);
  }

  @Get(':id')
  @RequirePermissions(['read', 'Customer'])
  findOne(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: RequestWithAbility,
  ) {
    return this.customersService.findOne(id, creditReadOptions(req));
  }

  @Patch(':id')
  @RequirePermissions(['update', 'Customer'])
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCustomerDto,
    @Req() req: RequestWithAbility,
  ) {
    assertCreditEditAllowed(dto, req);
    return this.customersService.update(id, dto, creditReadOptions(req));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['delete', 'Customer'])
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.customersService.remove(id);
  }

  /**
   * audit-fixes D14 — «Archivar» instead of deleting (always allowed, also
   * with open debt). Same permission as editing the customer (`update`),
   * like the pet archive/restore routes. 200 with the detail.
   */
  @Post(':id/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Customer'])
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.customersService.archive(id, user.userId);
  }

  @Post(':id/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Customer'])
  restore(@Param('id', ParseUUIDPipe) id: string) {
    return this.customersService.restore(id);
  }

  // ==================== Addresses ====================

  @Post(':id/addresses')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['update', 'Customer'])
  addAddress(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateAddressDto,
  ) {
    return this.customersService.addAddress(id, dto);
  }

  @Get(':id/addresses')
  @RequirePermissions(['read', 'Customer'])
  getAddresses(@Param('id', ParseUUIDPipe) id: string) {
    return this.customersService.getAddresses(id);
  }

  @Patch(':id/addresses/:addressId')
  @RequirePermissions(['update', 'Customer'])
  updateAddress(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('addressId', ParseUUIDPipe) addressId: string,
    @Body() dto: UpdateAddressDto,
  ) {
    return this.customersService.updateAddress(id, addressId, dto);
  }

  @Delete(':id/addresses/:addressId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['update', 'Customer'])
  removeAddress(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('addressId', ParseUUIDPipe) addressId: string,
  ) {
    return this.customersService.removeAddress(id, addressId);
  }
}
