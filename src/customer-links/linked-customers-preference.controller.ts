/**
 * linked-customers / T1 (doc 76 §6):
 *
 *   GET /me/preferences/linked-customers  → {applyMode}  (default "ASK")
 *   PUT /me/preferences/linked-customers  {applyMode: "ASK"|"ALL_EXCEPT_OWN"|"ALL"|"NEVER"}
 *
 * Same guards as `/me/preferences/linked-products`: `JwtAuthGuard →
 * TenantContextGuard → ActiveUserGuard`. The person comes from the JWT; the
 * value is per person, not per branch. Any other body → 400 (global pipe),
 * and the stored value stays unchanged.
 */
import { Body, Controller, Get, Header, Put, UseGuards } from '@nestjs/common';
import { IsIn } from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ActiveUserGuard } from '../auth/guards/active-user.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import {
  APPLY_MODES,
  type ApplyMode,
} from '../product-links/linked-products-preference';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { LinkedCustomersPreference } from './linked-customers-preference';

export class PutLinkedCustomersPreferenceDto {
  @IsIn(APPLY_MODES)
  applyMode!: ApplyMode;
}

@Controller('me/preferences/linked-customers')
@UseGuards(JwtAuthGuard, TenantContextGuard, ActiveUserGuard)
export class LinkedCustomersPreferenceController {
  constructor(private readonly preference: LinkedCustomersPreference) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  get(@CurrentUser() user: AuthenticatedUser) {
    return this.preference.get(user.userId);
  }

  @Put()
  @Header('Cache-Control', 'no-store')
  put(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: PutLinkedCustomersPreferenceDto,
  ) {
    return this.preference.set(user.userId, body.applyMode);
  }
}
