/**
 * linked-customers / T5 (S3, S7) — duplicate check (doc 76 §5.1, §8):
 *
 *   POST /customers/duplicate-check   create:Customer OR update:Customer in
 *                                     the session branch
 *
 * One path segment after `customers/`, and CustomersController has no
 * `POST /customers/:id`, so the route never collides. Answers 200 with
 * `Cache-Control: no-store`; no side effects. The person and the session
 * branch come only from the JWT.
 */
import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { RequireAnyPermission } from '../../auth/authorization/decorators/require-any-permission.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { DuplicateCheckDto } from './duplicate-check.dto';
import { DuplicateCheck, type DuplicateMatch } from './duplicate-check.service';

@Controller('customers')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class DuplicateCheckController {
  constructor(private readonly duplicates: DuplicateCheck) {}

  @Post('duplicate-check')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequireAnyPermission(['create', 'Customer'], ['update', 'Customer'])
  check(
    @Body() dto: DuplicateCheckDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ matches: DuplicateMatch[] }> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.duplicates.check(user.userId, user.tenantId, {
      phoneCountryCode: dto.phoneCountryCode,
      phone: dto.phone,
      email: dto.email,
      customerId: dto.customerId,
    });
  }
}
