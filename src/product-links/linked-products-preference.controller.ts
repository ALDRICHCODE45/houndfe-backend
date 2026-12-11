/**
 * linked-products / T1 (S8, doc 75 §7):
 *
 *   GET /me/preferences/linked-products  → {applyMode}  (default "ASK")
 *   PUT /me/preferences/linked-products  {applyMode: "ASK"|"ALL_EXCEPT_OWN"|"ALL"|"NEVER"}
 *
 * Same guards as `/me/notification-preferences`: `JwtAuthGuard →
 * TenantContextGuard → ActiveUserGuard`. The person comes from the JWT; the
 * value is per person, not per branch. Any other body → 400 (global pipe).
 */
import { Body, Controller, Get, Header, Put, UseGuards } from '@nestjs/common';
import { IsIn } from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ActiveUserGuard } from '../auth/guards/active-user.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import {
  APPLY_MODES,
  type ApplyMode,
  LinkedProductsPreference,
} from './linked-products-preference';

export class PutLinkedProductsPreferenceDto {
  @IsIn(APPLY_MODES)
  applyMode!: ApplyMode;
}

@Controller('me/preferences/linked-products')
@UseGuards(JwtAuthGuard, TenantContextGuard, ActiveUserGuard)
export class LinkedProductsPreferenceController {
  constructor(private readonly preference: LinkedProductsPreference) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  get(@CurrentUser() user: AuthenticatedUser) {
    return this.preference.get(user.userId);
  }

  @Put()
  @Header('Cache-Control', 'no-store')
  put(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: PutLinkedProductsPreferenceDto,
  ) {
    return this.preference.set(user.userId, body.applyMode);
  }
}
